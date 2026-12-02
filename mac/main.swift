// Slimdev — the menu-bar face of slimdev.
//
// A status item (device count + memory), a menu listing every device and its owner, and the
// dashboard in a WKWebView window: the system WebKit, so a fraction of a Chrome tab. Closing the
// window destroys the web view, which ends its WebContent process and every stream with it; a
// minimized or fully covered window tells the page to pause its streams.
//
// Build: swiftc -O mac/main.swift -o …/Slimdev.app/Contents/MacOS/Slimdev (install.sh does it).
import AppKit
import WebKit

let home = FileManager.default.homeDirectoryForCurrentUser
let environment = ProcessInfo.processInfo.environment
/// slimdev's state dir: SLIMDEV_HOME when set, as for the CLI.
let cacheDir = environment["SLIMDEV_HOME"].map { URL(fileURLWithPath: $0) } ?? home.appendingPathComponent(".cache/slimdev")
let dashFile = cacheDir.appendingPathComponent("dash.json")

/// The slimdev binary: the one the dashboard server recorded in dash.json, else the first on
/// PATH, in ~/.local/bin (install.sh) or Homebrew's bin.
func slimdevBin() -> String {
    var candidates: [String] = []
    if let b = readDashFile()?.bin { candidates.append(b) }
    candidates += (environment["PATH"] ?? "").split(separator: ":").map { "\($0)/slimdev" }
    candidates += [home.appendingPathComponent(".local/bin/slimdev").path, "/opt/homebrew/bin/slimdev", "/usr/local/bin/slimdev"]
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) } ?? home.appendingPathComponent(".local/bin/slimdev").path
}
/// SimSlim.app (github.com/mobai-app/simslim): clone, rename, erase, delete — what slimdev leaves out.
func simslimApp() -> URL? {
    ["/Applications/SimSlim.app", home.appendingPathComponent("Applications/SimSlim.app").path]
        .first { FileManager.default.fileExists(atPath: $0) }.map { URL(fileURLWithPath: $0) }
}

struct Dash: Decodable {
    let pid: Int32; let port: Int; let token: String?
    /// `ps -o lstart=` of the server (C locale) when it wrote the file; bin: its slimdev binary.
    let start: String?; let bin: String?
}

struct Owner: Decodable { let key: String; let label: String }
struct Claim: Decodable { let owner: Owner }
struct Device: Decodable {
    let id: String; let platform: String; let name: String; let profile: String
    let slim: Bool; let claim: Claim?; let memMb: Double?
    let busy: Bool?; let lastUsed: String?; let stopping: Bool?
}
struct Snapshot: Decodable { let me: Owner; let hostFreePct: Int?; let inactiveMin: Int?; let devices: [Device] }

let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()

/// Minutes since the last sign of use, when that is past the inactivity threshold.
func inactiveMinutes(_ d: Device, threshold: Int) -> Int? {
    guard d.busy != true, d.stopping != true, let s = d.lastUsed, let t = isoFormatter.date(from: s) else { return nil }
    let minutes = Int(Date().timeIntervalSince(t) / 60)
    return minutes > threshold ? minutes : nil
}

func duration(_ minutes: Int) -> String { minutes < 60 ? "\(minutes)m" : "\(minutes / 60)h\(minutes % 60)m" }

func readDashFile() -> Dash? {
    guard let data = try? Data(contentsOf: dashFile) else { return nil }
    return try? JSONDecoder().decode(Dash.self, from: data)
}

/// The start time of `pid` as `ps -o lstart=` prints it in the C locale (what the server recorded).
func processStart(_ pid: Int32) -> String? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/ps")
    p.arguments = ["-o", "lstart=", "-p", String(pid)]
    p.environment = ["LC_ALL": "C", "LANG": "C", "PATH": "/usr/bin:/bin"]
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return nil }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    let s = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    return p.terminationStatus == 0 && !s.isEmpty ? s : nil
}

/// dash.json, if its server is alive: the pid runs and started when recorded (after a crash or a
/// reboot the pid can belong to another process). A file without a start time (an older slimdev)
/// is checked by the API call instead: a failing call restarts the server through slimdev.
func readDash() -> Dash? {
    guard let d = readDashFile(), kill(d.pid, 0) == 0 else { return nil }
    if let start = d.start, processStart(d.pid) != start { return nil }
    return d
}

/// The dashboard page; it needs the token from dash.json.
func pageURL(_ d: Dash) -> URL? {
    guard let token = d.token?.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return nil }
    return URL(string: "http://127.0.0.1:\(d.port)/?k=\(token)")
}

func gb(_ mb: Double) -> String { String(format: "%.1f GB", mb / 1024) }

@MainActor
final class App: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate, WKUIDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    var snapshot: Snapshot?
    var window: NSWindow?
    var web: WKWebView?
    var timer: Timer?
    var serverStartedAt = Date.distantPast

    func applicationDidFinishLaunching(_ note: Notification) {
        if let b = item.button {
            b.image = NSImage(systemSymbolName: "iphone.gen3", accessibilityDescription: "slimdev")
            b.imagePosition = .imageLeading
        }
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(openURL(_:reply:)),
            forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
        ensureServer()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in Task { @MainActor in self.refresh() } }
    }

    /// `open slimdev://dashboard` — what `slimdev dash` runs.
    @objc func openURL(_ event: NSAppleEventDescriptor, reply: NSAppleEventDescriptor) {
        showDashboard()
    }

    // MARK: server

    /// The app acts for the human. When a Claude or Codex session started it (`open` passes the
    /// caller's environment on), it inherited CLAUDECODE / CLAUDE_PID, and every slimdev it ran was
    /// that agent: `down --force` was refused and Stop silently did nothing. Drop those variables.
    static let humanEnvironment: [String: String] = ProcessInfo.processInfo.environment
        .filter { !$0.key.hasPrefix("CLAUDE") && !$0.key.hasPrefix("CODEX") }

    /// Runs slimdev in the background; when it fails, says why instead of failing silently.
    func runSlimdev(_ args: [String], failure: String? = nil, done: (@MainActor () -> Void)? = nil) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: slimdevBin())
        p.arguments = args
        p.environment = App.humanEnvironment
        p.currentDirectoryURL = home
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        let err = Pipe()
        p.standardError = err
        do { try p.run() } catch {
            if let failure { report(failure, error.localizedDescription) }
            return
        }
        DispatchQueue.global(qos: .utility).async {
            let data = err.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            let status = p.terminationStatus
            let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            Task { @MainActor in
                if status != 0, let failure = failure {
                    let last = text.split(separator: "\n").suffix(4).joined(separator: "\n")
                    self.report(failure, last.isEmpty ? "slimdev exited with status \(status)." : last)
                }
                done?()
                self.refresh()
            }
        }
    }

    func report(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = detail
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    func ensureServer() { if readDash() == nil { startServer() } }

    /// `slimdev dash --no-open` checks dash.json itself and starts a server unless one answers.
    /// At most every 20 s, so a slow or failing server is not restarted in a loop.
    func startServer() {
        guard Date().timeIntervalSince(serverStartedAt) > 20 else { return }
        serverStartedAt = Date()
        runSlimdev(["dash", "--no-open"])
    }

    func refresh() {
        guard let d = readDash(), let token = d.token,
              let url = URL(string: "http://127.0.0.1:\(d.port)/api/devices") else {
            ensureServer(); render(); return
        }
        var req = URLRequest(url: url, timeoutInterval: 4)
        req.setValue(token, forHTTPHeaderField: "x-slimdev-token")
        // "bar": the status item's polls must not count as somebody watching the dashboard.
        req.setValue("bar", forHTTPHeaderField: "x-slimdev-client")
        URLSession.shared.dataTask(with: req) { data, response, _ in
            let ok = (response as? HTTPURLResponse)?.statusCode == 200
            let snap = ok ? data.flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) } : nil
            Task { @MainActor in
                self.snapshot = snap
                self.render()
                // No answer, or the token was refused: dash.json is stale. Let slimdev sort it out.
                if !ok { self.startServer() }
            }
        }.resume()
    }

    func render() {
        guard let b = item.button else { return }
        guard let s = snapshot else { b.title = ""; return }
        let mem = s.devices.compactMap(\.memMb).reduce(0, +)
        b.title = s.devices.isEmpty ? "" : " \(s.devices.count) · \(gb(mem))"
    }

    // MARK: menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        refresh()
        if let s = snapshot {
            let mem = s.devices.compactMap(\.memMb).reduce(0, +)
            let free = s.hostFreePct.map { " · host \($0)% free" } ?? ""
            menu.addItem(disabled("\(s.devices.count) device\(s.devices.count == 1 ? "" : "s") · \(gb(mem))\(free)"))
            menu.addItem(.separator())
            for d in s.devices.sorted(by: { ($0.platform, $0.name) < ($1.platform, $1.name) }) {
                let who = d.claim.map { $0.owner.key == s.me.key ? "You" : $0.owner.label } ?? "idle"
                let mem = d.memMb.map { "  " + gb($0) } ?? ""
                let inactive = inactiveMinutes(d, threshold: s.inactiveMin ?? 10)
                let flag = inactive.map { "  ·  inactive \(duration($0))" } ?? ""
                let row = NSMenuItem(title: "\(d.platform == "ios" ? "iOS" : "Android")  \(d.name)  —  \(who)\(mem)\(flag)",
                                     action: nil, keyEquivalent: "")
                if !d.slim { row.toolTip = "Not a slim device: full memory cost" }
                let symbol = inactive != nil ? "moon.zzz" : d.claim == nil ? "circle" : "circle.fill"
                row.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
                let sub = NSMenu()
                sub.addItem(action("Open Dashboard", #selector(openDashboardItem), ""))
                if d.stopping != true {
                    let stop = NSMenuItem(title: "Stop \(d.name)", action: #selector(stopDevice(_:)), keyEquivalent: "")
                    stop.target = self
                    stop.representedObject = d.id
                    sub.addItem(stop)
                }
                row.submenu = sub
                menu.addItem(row)
            }
            if s.devices.isEmpty { menu.addItem(disabled("No booted simulators or emulators")) }
        } else {
            menu.addItem(disabled("Starting the slimdev server…"))
        }
        menu.addItem(.separator())
        menu.addItem(action("Open Dashboard", #selector(openDashboardItem), "d"))
        menu.addItem(action("Boot iPhone", #selector(bootIOS), ""))
        menu.addItem(action("Boot Android", #selector(bootAndroid), ""))
        menu.addItem(action("Boot Android (WebView)", #selector(bootAndroidWebView), ""))
        if simslimApp() != nil {
            menu.addItem(.separator())
            let s = action("Open SimSlim", #selector(openSimSlim), "")
            s.toolTip = "Clone, rename, erase or delete simulators. SimSlim does not know about slimdev claims."
            menu.addItem(s)
        }
        menu.addItem(.separator())
        menu.addItem(action("Quit Slimdev", #selector(quit), "q"))
    }

    func disabled(_ title: String) -> NSMenuItem { let i = NSMenuItem(title: title, action: nil, keyEquivalent: ""); i.isEnabled = false; return i }
    func action(_ title: String, _ sel: Selector, _ key: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: sel, keyEquivalent: key); i.target = self; return i
    }

    @objc func openDashboardItem() { showDashboard() }
    @objc func bootIOS() { runSlimdev(["ios", "up"], failure: "Could not boot an iPhone") }
    @objc func bootAndroid() { runSlimdev(["android", "up"], failure: "Could not boot Android") }
    @objc func bootAndroidWebView() { runSlimdev(["android", "up", "--webview"], failure: "Could not boot Android (WebView)") }
    @objc func stopDevice(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String,
              let d = snapshot?.devices.first(where: { $0.id == id }) else { return }
        let alert = NSAlert()
        alert.messageText = "Stop \(d.name)?"
        if let c = d.claim, c.owner.key != snapshot?.me.key {
            alert.informativeText = "\(c.owner.label) holds it. That session loses the device."
        } else {
            alert.informativeText = d.memMb.map { "Frees about \(gb($0))." } ?? ""
        }
        alert.addButton(withTitle: "Stop")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        runSlimdev(["down", id, "--force"], failure: "Could not stop \(d.name)")
        refresh()
    }
    @objc func openSimSlim() { if let app = simslimApp() { NSWorkspace.shared.openApplication(at: app, configuration: .init()) } }
    @objc func quit() { NSApp.terminate(nil) }

    // MARK: dashboard window

    func showDashboard() {
        ensureServer()
        NSApp.setActivationPolicy(.regular) // a Dock icon and ⌘-Tab while the window is open
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 860),
                             styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            w.title = "slimdev"
            w.isReleasedWhenClosed = false
            w.delegate = self
            w.setFrameAutosaveName("SlimdevDashboard")
            if w.frame.origin == .zero { w.center() }
            window = w
            NotificationCenter.default.addObserver(self, selector: #selector(occlusionChanged),
                name: NSWindow.didChangeOcclusionStateNotification, object: w)
        }
        if web == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            let v = WKWebView(frame: .zero, configuration: config)
            v.uiDelegate = self
            web = v
            window?.contentView = v
            load(attempt: 0)
        }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// The server may still be starting when the window opens.
    func load(attempt: Int) {
        if let d = readDash(), let url = pageURL(d) {
            web?.load(URLRequest(url: url))
        } else if attempt < 40 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.load(attempt: attempt + 1) }
        }
    }

    func setActive(_ on: Bool) {
        web?.evaluateJavaScript("window.slimdevSetActive && window.slimdevSetActive(\(on))", completionHandler: nil)
    }

    @objc func occlusionChanged() { setActive(window?.occlusionState.contains(.visible) ?? false) }
    func windowDidMiniaturize(_ n: Notification) { setActive(false) }
    func windowDidDeminiaturize(_ n: Notification) { setActive(true) }

    /// Closing releases the web view: its WebContent process exits and every stream stops.
    func windowWillClose(_ n: Notification) {
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
        window?.contentView = nil
        NSApp.setActivationPolicy(.accessory)
    }

    // MARK: JavaScript dialogs
    //
    // Without a UI delegate WKWebView answers confirm() with false and drops alert() unseen, so the
    // dashboard's Take over and Stop buttons silently did nothing. Show them as sheets instead.

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        sheet(message, buttons: ["OK"]) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        sheet(message, buttons: ["OK", "Cancel"]) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func sheet(_ message: String, buttons: [String], done: @escaping (NSApplication.ModalResponse) -> Void) {
        let alert = NSAlert()
        // confirm() text is "headline\ndetail": the first line is the title, the rest the body.
        let lines = message.split(separator: "\n", maxSplits: 1).map(String.init)
        alert.messageText = lines.first ?? ""
        alert.informativeText = lines.count > 1 ? lines[1] : ""
        for b in buttons { alert.addButton(withTitle: b) }
        if let w = window { alert.beginSheetModal(for: w, completionHandler: done) } else { done(alert.runModal()) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showDashboard(); return false
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = App()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    if CommandLine.arguments.contains("--open-dashboard") {
        DispatchQueue.main.async { delegate.showDashboard() }
    }
    app.run()
}
