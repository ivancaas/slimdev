#!/usr/bin/env bun
// slimdev — low-memory iOS simulators and Android emulators, claimed per agent session, with a
// dashboard. Device ids go to stdout, one per line; everything else goes to stderr.
import { spawn } from "node:child_process";
import { existsSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ClaimConflict } from "./claims";
import * as cmd from "./commands";
import { currentOwner, pidStart } from "./owner";
import { dashRunning, dashUrl, DASH_FILE, readDash, removeDash, writeDash } from "./dashfile";
import { DEBLOAT } from "./slim";
import { installed as serveSimInstalled, SERVE_SIM } from "./servesim";
import { allAvds, avdFor, avdInfo, effectiveRamMb, type AvdInfo } from "./android";
import { readState } from "./state";
import { ADB, AVDMANAGER, CACHE_DIR, DEFAULTS_FILE, EMULATOR, LOG_DIR, SDKMANAGER, SETTINGS, SlimError, ago, appleSilicon, diskShortage, effectiveSettings, env, fileDefaults, freeDiskBytes, has, hostMemory, javaSetup, doctorVerdict, type CheckGroup as Group, log, run, selfCmd, setting, sleep, unknownDefaults } from "./util";

// Set by `bun run build` (--define); a run from source says "dev".
declare const SLIMDEV_SHA: string;
declare const SLIMDEV_VERSION: string;
const VERSION = `${typeof SLIMDEV_VERSION === "string" ? SLIMDEV_VERSION : "dev"} (${typeof SLIMDEV_SHA === "string" ? SLIMDEV_SHA : "unknown"})`;

const USAGE = `usage: slimdev <command> [options]

  ios up [--push] [--window] [--count N] [--new] [--wait-ready] [--ignore-memory]
                                           boot (or reuse) N slim simulators, claimed for you
  android up [--webview] [--window] [--count N] [--new] [--wait-ready] [--snapshot]
             [--low-cpu] [--no-lowram] [--no-tweaks] [--no-debloat] [--ignore-memory]
                                           boot (or reuse) N slim emulators, claimed for you
      --push     iOS: keep push, universal links, StoreKit
      --window   open the native window (Simulator.app / emulator) to watch and drag and drop:
                 .apk onto Android installs it, .app/.ipa onto iOS, .apns onto iOS pushes
      --webview  Android: google_apis image (Google WebView, Play services, a real picture)
                 instead of google_atd (AOSP WebView, draws no frames, ~1.6 GB lighter)
      --new      never reuse an idle booted device
      --wait-ready  return only once installs and launches work (iOS: simctl bootstatus;
                 Android: package and activity managers answer)
      --snapshot Android: boot from the golden snapshot (see android bake) in seconds
      --low-cpu  Android: -cores 2 -vsync-rate 30, ~1/3 less host CPU, choppier animation
      --no-lowram   Android: boot without -lowram (apps see a normal-RAM device)
      --no-tweaks   Android: skip the post-boot guest settings (animations 0, cached-process
                 cap, location and bluetooth off, screen stays on, memory trim)
      --no-debloat  Android --webview: keep every app enabled (by default up to ${Object.values(DEBLOAT).flat().length} apps no test
                 needs, such as Assistant, YouTube, Maps and printing, are disabled)
      --ignore-memory  boot even when host memory looks too short (only warns)
  android bake [--webview] [--no-debloat] [--wipe]
                                           cold-boot the slim AVD once, apply the guest settings and
                                           save the golden snapshot that up --snapshot loads; the
                                           settings also stay in the AVD's data for cold boots.
                                           --wipe starts from the image's stock data (drops apps
                                           installed by earlier writable boots)
  android slim <id> [--no-debloat]         slim an emulator slimdev did not boot (guest only: settings,
                                           apps off on google_apis, memory trim); originals recorded
  android unslim <id|avd>                  undo it: settings and apps back (running id), config.ini
                                           restored from config.ini.bak
  window <id>                              open the native Simulator.app window of an iOS device
                                           (Android: only from boot, use android up --window)
  ls [--json] [--mine]                     every booted device (or only yours), who holds it, when
                                           it was last used
  claim <id|name> [--note TEXT]            hold a device; other sessions are refused it
  release <id|name|all>                    let go of one device, or all of yours
  down [mine|all|<id>] [--force]           stop devices slimdev started (agents: mine, terminal: all);
                                           at a terminal, <id> --force stops any device, even
                                           one slimdev did not start or adb cannot reach
  whoami                                   your owner identity and what you hold
  adopt <id>                               terminal only: put a device slimdev did not start on
                                           the idle timer, so it is stopped when nobody uses it

  tap <id> <x> <y>                         input on a device you hold (or an idle one, which
  swipe <id> <x1> <y1> <x2> <y2> [ms]      becomes yours); x/y are 0..1 of the screen, or
  type <id> <text>                         pixels on Android. iOS goes through serve-sim
  button <id> <home|back|recents|lock|…>   (Android: home back recents power volup voldown
  shot <id> <file.png>                     enter; iOS: home lock siri)
  measure [--json]                         host footprint per device, plus guest memory (Android)
  gc                                       drop dead claims, stop devices idle > ${env.idleTtlMin} min
  dash [--port N] [--no-open] [--stop] [--browser]
                                           the dashboard: live screens, owners, memory; opens
                                           in the Slimdev menu-bar app when installed
  bar                                      start the Slimdev menu-bar app
  setup [--dry-run] [--remove] [--no-hooks] [--bin PATH]
                                           install (or remove) the Claude Code hooks and skill;
                                           installs serve-sim (iOS live view) too. The hooks run
                                           PATH (default: this binary)
  doctor [--json]                          check iOS and Android tools (each platform on its own:
                                           one working is enough), the menu-bar app, disk, host
                                           memory, AVD settings (configured vs actual guest RAM),
                                           idle claims
  version                                  the release and the build's git commit

A claim belongs to the agent process that made it (Claude Code or Codex), so it survives /clear
and is shared with that session's subagents; it ends when the process exits. At a terminal you
are the owner, and --force lets you take a device back from an agent.

settings (env wins over the defaults file ${DEFAULTS_FILE}, KEY=VALUE lines, # comments;
slimdev doctor shows the effective values):
${SETTINGS.map((s) => `     ${s.key} (${JSON.stringify(setting(s.key))}): ${s.about}`).join("\n")}
`;

function flags(args: string[], spec: Record<string, "bool" | "value">) {
  const out: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (!(name in spec)) throw new SlimError(`unknown option ${a}\n\n${USAGE}`, 2);
      out[name] = spec[name] === "value" ? (args[++i] ?? "") : true;
    } else rest.push(a);
  }
  return { f: out, rest };
}

const count = (v: string | boolean | undefined) => {
  const n = v === undefined ? 1 : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 8) throw new SlimError("--count must be 1–8", 2);
  return n;
};

// ------------------------------------------------------------------ dashboard daemon

// install.sh puts the app in /Applications; older installs left it in ~/Applications.
const APP = [join("/Applications", "Slimdev.app"), join(process.env.HOME!, "Applications", "Slimdev.app")]
  .find((p) => existsSync(p)) ?? join("/Applications", "Slimdev.app");

/** The dashboard acts as the human, so it must not inherit an agent's identity. */
function humanEnv(): NodeJS.ProcessEnv {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^(CLAUDE|CODEX)/.test(k)) delete e[k];
  return e;
}

async function dash(args: string[]) {
  const { f } = flags(args, { port: "value", "no-open": "bool", stop: "bool", fg: "bool", browser: "bool" });
  const port = Number(f.port ?? env.dashPort);
  if (f.fg) {
    const { serve } = await import("./dash/server");
    const { server, token } = serve(port);
    // The menu-bar app reads the token here to call the API and open the page: owner-only.
    const self = selfCmd();
    writeDash({ pid: process.pid, port: server.port ?? port, token, start: pidStart(process.pid), ...(self.length === 1 ? { bin: self[0] } : {}) });
    const bye = () => { if (readDash()?.pid === process.pid) removeDash(); process.exit(0); };
    process.on("SIGTERM", bye); process.on("SIGINT", bye);
    await new Promise(() => {});
  }
  const running = await dashRunning();
  if (f.stop) {
    if (running) {
      process.kill(running.pid);
      // Wait for it to let go of the port, or an immediate restart fails with EADDRINUSE.
      for (let i = 0; i < 50; i++) { try { process.kill(running.pid, 0); await sleep(100); } catch { break; } }
      removeDash();
      log("dashboard stopped");
    } else if (readDash()) {
      // Its pid is gone or now belongs to another process (a crash, a reboot): never signal it.
      removeDash();
      log("dashboard is not running (removed a stale dash.json)");
    }
    else log("dashboard is not running");
    return;
  }
  let url = running ? dashUrl(running) : "";
  if (!running) {
    const [bin, ...pre] = selfCmd();
    const logFile = join(LOG_DIR, "dash.log");
    const child = spawn(bin, [...pre, "dash", "--fg", "--port", String(port)], {
      detached: true, env: humanEnv(), cwd: process.env.HOME,
      stdio: ["ignore", "ignore", openSync(logFile, "a")],
    });
    child.unref();
    let d = await dashRunning();
    for (let i = 0; i < 50 && !d; i++) { await sleep(100); d = await dashRunning(); }
    if (!d) throw new SlimError(`dashboard did not start, see ${logFile}`);
    url = dashUrl(d);
  }
  process.stdout.write(url + "\n");
  if (f["no-open"]) return;
  // The menu-bar app is a WKWebView window: a fraction of a Chrome tab. The browser is the fallback.
  if (!f.browser && existsSync(APP)) run(["open", "slimdev://dashboard"], { env: humanEnv() });
  else run(["open", url]);
}


// ------------------------------------------------------------------ doctor

interface Check { name: string; ok: boolean; detail: string; required: boolean; group: Group; fix?: string }

/** Xcode (not just the command-line tools): `xcode-select -p` works and simctl answers. */
function xcodeCheck(): { ok: boolean; detail: string } {
  const sel = run(["xcode-select", "-p"]);
  if (sel.code !== 0) return { ok: false, detail: "missing — install Xcode from the App Store, then open it once" };
  const dir = sel.stdout.trim();
  if (dir.includes("CommandLineTools")) return { ok: false, detail: `only the command-line tools (${dir}) — install Xcode, then \`sudo xcode-select -s /Applications/Xcode.app\`` };
  const sim = run(["xcrun", "simctl", "help"], { timeoutMs: 30_000 });
  return sim.code === 0 ? { ok: true, detail: `${dir} ok` } : { ok: false, detail: `simctl does not run (${(sim.stderr.trim().split("\n").pop() || `exit ${sim.code}`)}) — open Xcode once to finish its setup` };
}

/** Every doctor line; `required` checks fail their group, the others are warnings. */
function doctorChecks(): Check[] {
  const out: Check[] = [];
  const need = (group: Group, name: string, good: boolean, fix: string, detail = "ok") => out.push({ group, name, ok: good, detail: good ? detail : `missing — ${fix}`, required: true, ...(good ? {} : { fix }) });
  // Warnings never fail doctor: slimdev works without them, just worse.
  const warn = (group: Group, name: string, ok: boolean, detail: string) => out.push({ group, name, ok, detail, required: false });

  // iOS
  const xcode = xcodeCheck();
  out.push({ group: "ios", name: "xcode", ok: xcode.ok, detail: xcode.detail, required: true });
  const simslim = has("simslim") ? run(["simslim", "version"]).stdout.trim() : "";
  need("ios", "simslim", !!simslim, "brew tap mobai-app/tap && brew install mobai-app/tap/simslim", simslim);
  warn("ios", "serve-sim", serveSimInstalled(), serveSimInstalled() ? `${SERVE_SIM} ok` : "not installed yet — `slimdev setup` installs it (iOS live view and input; needs Node)");
  if (xcode.ok) {
    const unavailable = (run(["xcrun", "simctl", "list", "devices", "unavailable"]).stdout.match(/\(unavailable/g) ?? []).length;
    warn("ios", "stale sims", !unavailable, unavailable ? `${unavailable} unavailable — \`xcrun simctl delete unavailable\` frees their disk` : "none ok");
  }

  // Android
  const arm = appleSilicon();
  out.push({ group: "android", name: "cpu", ok: arm, detail: arm ? "Apple silicon ok" : "not Apple silicon — the slim AVDs use arm64 system images", required: true });
  need("android", "emulator", existsSync(EMULATOR), `not at ${EMULATOR} (install the Android SDK, or set ANDROID_HOME)`);
  need("android", "avdmanager", existsSync(AVDMANAGER), "install cmdline-tools;latest (Android Studio → SDK Manager → SDK Tools)");
  need("android", "adb", has(ADB), "install platform-tools");
  if (existsSync(SDKMANAGER) || existsSync(AVDMANAGER)) {
    const java = javaSetup();
    need("android", "java", java.source !== "missing", "install a JDK or Android Studio (sdkmanager and avdmanager need Java to create the slim AVDs)",
      java.source === "Android Studio" ? `Android Studio's JBR (${java.javaHome}) ok` : java.source === "JAVA_HOME" ? `JAVA_HOME ${java.javaHome} ok` : "java on PATH ok");
  }
  for (const a of avdAudit()) warn("android", `avd ${a.avd}`, !a.problems.length, a.detail);

  // Both
  warn("general", "footprint", has("footprint"), has("footprint") ? "ok" : "not found (ships with macOS) — memory numbers will be missing");
  warn("general", "version", true, VERSION);
  const appRunning = existsSync(APP) && run(["pgrep", "-x", "Slimdev"]).code === 0;
  warn("general", "menu bar", appRunning, !existsSync(APP) ? "not installed — ./install.sh builds it (the dashboard falls back to the browser)"
    : appRunning ? "running ok" : "installed, not running — `slimdev bar`");
  const free = freeDiskBytes();
  if (free) {
    const short = diskShortage(free);
    warn("general", "disk", free >= 15e9, short ? short : free < 15e9 ? `only ${(free / 1e9).toFixed(1)} GB free — new devices may fail: \`xcrun simctl delete unavailable\`` : `${(free / 1e9).toFixed(0)} GB free ok`);
  }
  const mem = hostMemory();
  const swapped = mem.swapUsedMb ? `, ${(mem.swapUsedMb / 1024).toFixed(1)} GB swapped` : "";
  const memOk = mem.availMb > 4096;
  warn("general", "memory", memOk, `${(mem.availMb / 1024).toFixed(1)} GB available, ${((mem.compressedMb ?? 0) / 1024).toFixed(1)} GB compressed${swapped}${memOk ? " ok" : " — stop idle devices before booting more"}`);
  const bad = [...unknownDefaults().map((k) => `unknown key ${k}`), ...fileDefaults.bad.map((l) => `unreadable line "${l}"`), ...(fileDefaults.error ? [fileDefaults.error] : [])];
  const changed = effectiveSettings().filter((e) => e.source !== "default");
  warn("general", "settings", !bad.length, (changed.length ? changed.map((e) => `${e.key}=${e.value} (${e.source})`).join(", ") : "all defaults")
    + (existsSync(DEFAULTS_FILE) ? `; file ${DEFAULTS_FILE}` : "") + (bad.length ? ` — ${bad.join("; ")}` : " ok"));
  try {
    const s = readState();
    // Warn halfway to the reap, so a forgotten claim shows up before it is stopped.
    const warnMin = env.claimedIdleTtlMin > 0 ? Math.max(env.inactiveMin, Math.floor(env.claimedIdleTtlMin / 2)) : 60;
    const idle = cmd.claimedIdle(s, warnMin);
    warn("general", "idle claims", !idle.length, idle.length
      ? `${idle.map((id) => `${id} (${s.claims[id].owner.label})`).join(", ")} claimed but unused for over ${warnMin} min`
        + (env.claimedIdleTtlMin > 0 ? `; reaped after ${env.claimedIdleTtlMin} min` : "; set SLIMDEV_CLAIMED_IDLE_TTL_MIN to reap them")
      : "none ok");
  } catch (e) { warn("general", "state", false, (e as Error).message); }
  const owner = currentOwner();
  warn("general", "identity", true, `${owner.label} (${owner.key.startsWith(`${owner.kind}:session:`) ? "agent known by its session only: its process was not found" : owner.kind === "human" ? "you, at a terminal" : "agent process found"})`);
  const cacheMode = statSync(CACHE_DIR).mode & 0o777;
  warn("general", "state dir", !(cacheMode & 0o077), cacheMode & 0o077 ? `${CACHE_DIR} is readable by others (${cacheMode.toString(8)}) — chmod 700 it` : "private ok");
  if (existsSync(DASH_FILE)) {
    const mode = statSync(DASH_FILE).mode & 0o777;
    warn("general", "dash token", !(mode & 0o077), mode & 0o077 ? `${DASH_FILE} is readable by others (${mode.toString(8)}) — chmod 600 it` : "private ok");
  }
  return out;
}


export interface AvdAudit extends AvdInfo { bumpedMb?: number; problems: string[]; detail: string; slimdev: boolean }

/**
 * Every AVD on the Mac, checked for what makes an emulator heavy: a 16 KB page-size image (4 GB RAM
 * floor), a Play Store image (~40% more RAM, no root), RAM above slimdev's, a software GPU, a RAM
 * floor the emulator raised (from slimdev's launch logs), and the golden snapshot and its age.
 */
function avdAudit(): AvdAudit[] {
  const logs = readdirSafe(LOG_DIR).filter((f) => /^emulator-\d+\.log$/.test(f)).map((f) => readText(join(LOG_DIR, f)));
  const ours = new Set([avdFor(false).avd, avdFor(true).avd]);
  return allAvds().map((avd) => avdInfo(avd)).filter((i): i is AvdInfo => !!i).map((info) => {
    const bumpedMb = logs.filter((t) => t.includes(`/${info.image ?? "\0"}`) || t.includes(`avd: \`${info.avd}\``)).map(effectiveRamMb).find((n) => n !== undefined);
    const slimdev = ours.has(info.avd);
    const problems = [
      info.pageSize16k && "16 KB page-size image (4 GB RAM floor)",
      info.playStore && "Play Store image (+~40% RAM, no adb root)",
      (info.ramMb ?? 0) > 2048 && `hw.ramSize ${info.ramMb} MB (slimdev boots with ${env.androidRamMb})`,
      info.gpuMode && !/^(host|auto)$/.test(info.gpuMode) && `GPU mode ${info.gpuMode} (software rendering costs RAM and CPU)`,
      bumpedMb && bumpedMb > (info.ramMb ?? 0) && `the emulator raised RAM to ${bumpedMb} MB (boot with -memory, as slimdev does)`,
    ].filter((p): p is string => !!p);
    const detail = [`${info.image ?? "?"}`, `RAM ${info.ramMb ?? "?"} MB`, `GPU ${info.gpuMode ?? "?"}`,
      info.snapshot ? `golden snapshot ${ago(info.snapshotAt)} old` : slimdev ? "no golden snapshot (android bake)" : "",
      ...problems.map((p) => `— ${p}`)].filter(Boolean).join(", ");
    return { ...info, bumpedMb, problems, detail: detail + (problems.length ? "" : " ok"), slimdev };
  });
}

const readdirSafe = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
const readText = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

function doctor(json: boolean): boolean {
  const checks = doctorChecks();
  const v = doctorVerdict(checks);
  if (json) {
    process.stdout.write(JSON.stringify({ ok: v.ok, platforms: { ios: v.ios, android: v.android }, checks, settings: effectiveSettings(), defaultsFile: DEFAULTS_FILE, avds: avdAudit() }, null, 2) + "\n");
    return v.ok;
  }
  const head: Record<Group, string> = {
    ios: `iOS: ${v.ios ? "ready" : v.android ? "not set up (optional: Android works)" : "not set up"}`,
    android: `Android: ${v.android ? "ready" : v.ios ? "not set up (optional: iOS works)" : "not set up"}`,
    general: "General:",
  };
  for (const g of ["ios", "android", "general"] as Group[]) {
    log(head[g]);
    for (const c of checks.filter((c) => c.group === g)) log(`  ${c.ok ? " " : c.required ? "✗" : "!"} ${c.name.padEnd(11)} ${c.detail}`);
  }
  if (!v.ok) log(v.ios || v.android ? "doctor: a required general check failed" : "doctor: neither iOS nor Android is set up");
  return v.ok;
}

// ------------------------------------------------------------------ main

/** Commands that put a device to work: the user should be able to see it happen. */
const DEVICE_COMMANDS = new Set(["ios", "android", "claim", "window", "tap", "swipe", "type", "button", "shot"]);

/**
 * Start the menu-bar app if it is installed and not running. `open -g` keeps it in the
 * background: only the status item appears, no window, no focus stolen. `open` hands the app the
 * caller's environment, so it gets humanEnv(): an app that inherits CLAUDECODE / CLAUDE_PID makes
 * every slimdev it runs (Stop in the menu) an agent, and agents may not `down --force`. The app then
 * starts the dashboard server itself. SLIMDEV_NO_APP=1 turns this off.
 */
function ensureApp() {
  if (process.env.SLIMDEV_NO_APP === "1" || !existsSync(APP)) return;
  if (run(["pgrep", "-x", "Slimdev"]).code === 0) return;
  run(["open", "-g", APP], { env: humanEnv() });
}

async function main(argv: string[]) {
  const [c, ...args] = argv;
  // Resolved on first use: the hook, doctor and help never need it (a process-tree walk without CLAUDE_PID).
  let owner: ReturnType<typeof currentOwner> | undefined;
  const me = () => (owner ??= currentOwner());
  if (DEVICE_COMMANDS.has(c)) ensureApp();
  // A claimed device of yours that gc stopped for being unused: say so once.
  if (DEVICE_COMMANDS.has(c) || c === "ls" || c === "whoami" || c === "down") { try { cmd.tellReaped(me()); } catch { /* never block a command on it */ } }
  switch (c) {
    case "ios": {
      if (args[0] !== "up") throw new SlimError(USAGE, 2);
      const { f } = flags(args.slice(1), { push: "bool", window: "bool", count: "value", new: "bool", "wait-ready": "bool", "ignore-memory": "bool" });
      await cmd.iosUp({ push: !!f.push, window: !!f.window, count: count(f.count), fresh: !!f.new, waitReady: !!f["wait-ready"], ignoreMemory: !!f["ignore-memory"] }, me());
      return;
    }
    case "android": {
      if (args[0] === "bake") {
        const { f } = flags(args.slice(1), { webview: "bool", "no-debloat": "bool", wipe: "bool" });
        await cmd.bakeCmd({ webview: !!f.webview, noDebloat: !!f["no-debloat"], wipe: !!f.wipe }, me());
        return;
      }
      if (args[0] === "slim" || args[0] === "unslim") {
        const { f, rest } = flags(args.slice(1), args[0] === "slim" ? { "no-debloat": "bool" } : {});
        if (!rest[0]) throw new SlimError(`usage: slimdev android ${args[0]} <id${args[0] === "unslim" ? "|avd" : ""}>`, 2);
        if (args[0] === "slim") await cmd.slimCmd(rest[0], me(), { noDebloat: !!f["no-debloat"] });
        else await cmd.unslimCmd(rest[0], me());
        return;
      }
      if (args[0] !== "up") throw new SlimError(USAGE, 2);
      const { f } = flags(args.slice(1), {
        webview: "bool", window: "bool", count: "value", new: "bool", "wait-ready": "bool",
        snapshot: "bool", "low-cpu": "bool", "no-lowram": "bool", "no-tweaks": "bool", "no-debloat": "bool", "ignore-memory": "bool",
      });
      await cmd.androidUp({
        webview: !!f.webview, window: !!f.window, count: count(f.count), fresh: !!f.new, waitReady: !!f["wait-ready"],
        snapshot: !!f.snapshot, lowCpu: !!f["low-cpu"], noTweaks: !!f["no-tweaks"], ignoreMemory: !!f["ignore-memory"],
        lowRam: f["no-lowram"] ? false : undefined, noDebloat: !!f["no-debloat"],
      }, me());
      return;
    }
    case "ls": { const { f } = flags(args, { json: "bool", info: "bool", mine: "bool" }); cmd.lsCmd(me(), !!f.json, !f.json || !!f.info, !!f.mine); return; }
    case "adopt": {
      if (!args[0]) throw new SlimError("usage: slimdev adopt <id|name>", 2);
      cmd.adoptCmd(args[0], me());
      return;
    }
    case "claim": {
      const { f, rest } = flags(args, { note: "value", force: "bool" });
      if (!rest[0]) throw new SlimError("usage: slimdev claim <id|name>", 2);
      cmd.claimCmd(rest[0], me(), !!f.force, f.note as string | undefined);
      return;
    }
    case "release": {
      const { f, rest } = flags(args, { force: "bool" });
      cmd.releaseCmd(rest[0] ?? "all", me(), !!f.force);
      return;
    }
    case "down": { const { f, rest } = flags(args, { force: "bool" }); cmd.downCmd(rest[0], me(), !!f.force); return; }
    case "window": {
      if (!args[0]) throw new SlimError("usage: slimdev window <id>", 2);
      cmd.windowCmd(args[0], me());
      return;
    }
    case "whoami": cmd.whoamiCmd(me()); return;
    case "tap": case "swipe": case "type": case "button": case "shot": {
      const [id, ...a] = args;
      const num = (v: string | undefined, name: string) => {
        const n = Number(v);
        if (v === undefined || !Number.isFinite(n)) throw new SlimError(`${c}: ${name} must be a number\n\n${USAGE}`, 2);
        return n;
      };
      if (!id) throw new SlimError(`usage: slimdev ${c} <id> …`, 2);
      if (c === "tap") await cmd.tapCmd(id, num(a[0], "x"), num(a[1], "y"), me());
      else if (c === "swipe") await cmd.swipeCmd(id, num(a[0], "x1"), num(a[1], "y1"), num(a[2], "x2"), num(a[3], "y2"), a[4] ? num(a[4], "ms") : 300, me());
      else if (c === "type") { if (!a.length) throw new SlimError("usage: slimdev type <id> <text>", 2); await cmd.typeCmd(id, a.join(" "), me()); }
      else if (c === "button") await cmd.buttonCmd(id, a[0] ?? "home", me());
      else { if (!a[0]) throw new SlimError("usage: slimdev shot <id> <file.png>", 2); await cmd.shotCmd(id, a[0], me()); }
      return;
    }
    case "measure": { const { f } = flags(args, { json: "bool" }); await cmd.measureCmd(!!f.json); return; }
    case "gc": { const stopped = cmd.gc(); if (!stopped.length) log("nothing idle to stop"); return; }
    case "dash": await dash(args); return;
    case "bar": {
      if (!existsSync(APP)) throw new SlimError(`${APP} is not installed: run ./install.sh in the slimdev repo`);
      run(["open", APP], { env: humanEnv() });
      return;
    }
    case "hook": {
      const hook = await import("./hook");
      try {
        if (args[0] === "pretooluse") await hook.preToolUse();
        else if (args[0] === "session-end") await hook.sessionEnd();
        else throw new SlimError("usage: slimdev hook pretooluse|session-end", 2);
      } catch (e) {
        if (e instanceof SlimError && e.code === 2) throw e;
        hook.logHookFailure(e); // a broken hook must never block the session
      }
      return;
    }
    case "setup": {
      const { f, rest } = flags(args, { "dry-run": "bool", bin: "value", remove: "bool", "no-hooks": "bool" });
      const { setup, remove } = await import("./setup");
      if (f.remove) { remove({ dryRun: !!f["dry-run"] }); return; }
      // The hooks run this very binary unless told otherwise (install.sh passes --bin; a Homebrew
      // install is /opt/homebrew/bin/slimdev). From source there is no binary: the usual install path.
      const self = selfCmd();
      const bin = (f.bin as string) || rest[0] || (self.length === 1 ? self[0] : join(process.env.HOME!, ".local", "bin", "slimdev"));
      if (!f["no-hooks"]) setup(bin, { dryRun: !!f["dry-run"] });
      if (!f["dry-run"]) (await import("./servesim")).install();
      return;
    }
    case "doctor": { const { f } = flags(args, { json: "bool" }); if (!doctor(!!f.json)) process.exitCode = 1; return; }
    case "version": case "--version": case "-v": process.stdout.write(VERSION + "\n"); return;
    case undefined: case "-h": case "--help": case "help": process.stderr.write(USAGE); return;
    default: throw new SlimError(USAGE, 2);
  }
}

main(process.argv.slice(2)).catch((e) => {
  if (e instanceof ClaimConflict) {
    log(`${e.message}. Boot your own with \`slimdev ${e.id.startsWith("emulator-") ? "android" : "ios"} up\`.`);
    process.exit(e.code);
  }
  if (e instanceof SlimError) { log(e.message.trimEnd()); process.exit(e.code); }
  log(e?.stack ?? String(e));
  process.exit(1);
});
