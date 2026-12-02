import { spawn } from "node:child_process";
import { copyFileSync, existsSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADB, AVDMANAGER, AVD_HOME, EMULATOR, HOME, LOG_DIR, SDK, SDKMANAGER, appleSilicon, die, env, javaSetup, log, run, runAsync, sleep, waitBudgetMs } from "./util";

export interface Emu {
  serial: string;
  /** Listed by `adb devices`. False: only its qemu process is left, and adb cannot reach it. */
  adb: boolean;
  avd: string;
  pid?: number;
  grpcPort?: number;
  grpcToken: boolean;
  headless: boolean;
  /** Launched with slimdev's own flags on a slim AVD (see isSlimLaunch). */
  slimLaunch?: boolean;
}

export interface Profile { avd: string; tag: string; profile: "atd" | "gapis"; api: string; ramMb: string }

/** The AVDs slimdev creates: google_atd (default) and google_apis (--webview). */
export const ATD_AVD = "slim-atd";
export const GAPIS_AVD = "slim-gapis";
export const SLIM_AVDS = [ATD_AVD, GAPIS_AVD];

export const avdFor = (webview: boolean): Profile => (webview
  ? { avd: GAPIS_AVD, tag: "google_apis", profile: "gapis", api: env.gapisApi, ramMb: env.androidRamMb }
  : { avd: ATD_AVD, tag: "google_atd", profile: "atd", api: env.androidApi, ramMb: env.atdRamMb });

/** A running emulator's profile from its AVD name: atd | gapis for slimdev's, slim for other slim-*, else stock. */
export function profileOfAvd(avd: string): string {
  if (avd === ATD_AVD) return "atd";
  if (avd === GAPIS_AVD) return "gapis";
  return avd.startsWith("slim-") ? "slim" : "stock";
}

/** Hardware buttons by name → Android KeyEvent codes (`slimdev button`, the dashboard). */
export const ANDROID_BUTTONS: Record<string, string> = { home: "3", back: "4", recents: "187", power: "26", volup: "24", voldown: "25", enter: "66" };

/** The SDK path of a system image, as config.ini's image.sysdir.1 holds it. */
export const imageSysdir = (api: string, tag: string) => `system-images/android-${api}/${tag}/arm64-v8a/`;

interface QemuProc { pid: number; port?: number; avd?: string; grpcPort?: number; grpcToken: boolean; headless: boolean; slimLaunch: boolean }

/**
 * A qemu command line slimdev's `android up` produced (emulatorFlags): a slim AVD, read-only,
 * with the token-guarded gRPC bridge and slimdev's trimmings. Android Studio and hand launches
 * do not combine these, so such a qemu with no state record is one of ours that lost its record.
 */
export function isSlimLaunch(cmd: string): boolean {
  const avd = cmd.match(/(?:^|\s)-avd\s+(\S+)/)?.[1];
  return !!avd && SLIM_AVDS.includes(avd)
    && [/\s-read-only\b/, /\s-grpc-use-token\b/, /\s-no-boot-anim\b/, /\s-no-audio\b/, /\s-camera-back\s+none\b/, /\s-port\s+\d+/].every((re) => re.test(cmd));
}

/** Parse `ps -axo pid=,command=` for emulator processes (shared by the sync and async paths). */
export function parseQemuProcs(out: string): QemuProc[] {
  const procs: QemuProc[] = [];
  for (const line of out.split("\n")) {
    if (!/qemu-system/.test(line)) continue;
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2];
    const arg = (flag: string) => cmd.match(new RegExp(`(?:^|\\s)${flag}\\s+(\\S+)`))?.[1];
    procs.push({
      pid: +m[1],
      port: Number(arg("-port")) || undefined,
      avd: arg("-avd"),
      grpcPort: Number(arg("-grpc")) || undefined,
      grpcToken: /\s-grpc-use-token\b/.test(cmd),
      headless: /\s-no-window\b/.test(cmd),
      slimLaunch: isSlimLaunch(cmd),
    });
  }
  return procs;
}

export const PS_CMDS = ["ps", "-axo", "pid=,command="];

/** The emulator processes, or undefined when `ps` itself failed (a timeout on a loaded host). */
function qemuProcsChecked(): QemuProc[] | undefined {
  const r = run(PS_CMDS, { timeoutMs: 30_000 });
  return r.code === 0 ? parseQemuProcs(r.stdout) : undefined;
}
const qemuProcs = () => qemuProcsChecked() ?? [];

export function qemuPidForPort(port: number): number | undefined {
  return qemuProcs().find((p) => p.port === port)?.pid;
}

export const parseAdbSerials = (out: string) =>
  out.split("\n").map((l) => l.split(/\s+/)[0]).filter((s) => /^emulator-\d+$/.test(s));

export const adbSerials = () => parseAdbSerials(run([ADB, "devices"]).stdout);

function toEmu(serial: string, adb: boolean, p: QemuProc | undefined, avdName: () => string): Emu {
  // Emulators started elsewhere (Android Studio) often expose gRPC only through discovery.
  const disc = p?.grpcPort ? {} : discovery(p?.pid);
  return { serial, adb, avd: p?.avd ?? (avdName() || serial), pid: p?.pid, grpcPort: p?.grpcPort ?? disc.grpcPort, grpcToken: p?.grpcToken || !!disc.grpcToken, headless: p?.headless ?? false, slimLaunch: p?.slimLaunch ?? false };
}

const portOf = (serial: string) => Number(serial.slice("emulator-".length));

/**
 * adb's serials plus every qemu with a console port that adb does not list (adb restarted, or
 * the emulator went offline): such an emulator still holds its memory and must stay stoppable.
 */
function serialsOf(adbOut: string, procs: QemuProc[]): { serial: string; adb: boolean }[] {
  const listed = parseAdbSerials(adbOut);
  const orphans = procs.filter((p) => p.port && !listed.includes(`emulator-${p.port}`)).map((p) => `emulator-${p.port}`);
  return [...listed.map((serial) => ({ serial, adb: true })), ...orphans.map((serial) => ({ serial, adb: false }))];
}

/** Every running emulator on this machine, slim or not. `psOut`: a `ps -axo pid=,command=` already taken. */
export function listEmulators(psOut?: string): Emu[] {
  const procs = psOut === undefined ? qemuProcs() : parseQemuProcs(psOut);
  return serialsOf(run([ADB, "devices"]).stdout, procs).map(({ serial, adb }) => toEmu(serial, adb, procs.find((q) => q.port === portOf(serial)),
    () => adb ? run([ADB, "-s", serial, "emu", "avd", "name"], { timeoutMs: 5000 }).stdout.split("\n")[0].trim() : ""));
}

/** listEmulators without blocking: for the dashboard, whose event loop carries every frame. */
export async function listEmulatorsAsync(psOut?: string): Promise<Emu[]> {
  const [ps, adbOut] = await Promise.all([psOut ?? runAsync(["ps", "-axo", "pid=,command="]).then((r) => r.stdout), runAsync([ADB, "devices"])]);
  const procs = parseQemuProcs(ps);
  return Promise.all(serialsOf(adbOut.stdout, procs).map(async ({ serial, adb }) => {
    const p = procs.find((q) => q.port === portOf(serial));
    const name = p?.avd || !adb ? "" : (await runAsync([ADB, "-s", serial, "emu", "avd", "name"], 5000)).stdout.split("\n")[0].trim();
    return toEmu(serial, adb, p, () => name);
  }));
}

export const avdDir = (avd: string) => join(AVD_HOME, `${avd}.avd`);

const keyRe = (k: string) => k.replace(/\./g, "\\.");

/** `text` (a config.ini) with each `key=value` set, adding the keys it lacks. Pure, for tests. */
export function applyAvdConfig(text: string, pairs: [string, string | number][]): string {
  for (const [k, v] of pairs) {
    const re = new RegExp(`^${keyRe(k)}\\s*=.*$`, "m");
    if (re.test(text)) text = text.replace(re, `${k}=${v}`);
    else text = (text === "" || text.endsWith("\n") ? text : text + "\n") + `${k}=${v}\n`;
  }
  return text;
}

/** One key of a config.ini (or hardware-qemu.ini). */
export const iniValue = (text: string, k: string) => text.match(new RegExp(`^${keyRe(k)}\\s*=\\s*(.*)$`, "m"))?.[1]?.trim();

/**
 * Set `key=value` lines in an AVD's config.ini. Writes only when something changes (so a running
 * -read-only instance never sees its file rewritten for nothing), and keeps the original as
 * config.ini.bak the first time it changes it.
 */
function setAvdConfig(avd: string, pairs: [string, string | number][]) {
  const cfg = join(avdDir(avd), "config.ini");
  const before = readFileSync(cfg, "utf8");
  const after = applyAvdConfig(before, pairs);
  if (after === before) return;
  if (!existsSync(`${cfg}.bak`)) copyFileSync(cfg, `${cfg}.bak`);
  writeFileSync(cfg, after);
}

/**
 * The settings every slim AVD is held to, on every boot (not only at creation: AVDs made by an
 * older slimdev, or edited in Android Studio, drift). hw.keyboard=yes: avdmanager's pixel_6 profile
 * leaves it off and the emulator window then drops every key typed on the Mac. Cameras, audio
 * and the d-pad are emulated devices with their own threads and buffers that no agent test uses.
 */
export const slimAvdConfig = (ramMb: string | number = env.androidRamMb): [string, string | number][] => [
  ["hw.ramSize", ramMb], ["vm.heapSize", 256], ["hw.cpu.ncore", env.androidCores],
  ["hw.camera.back", "none"], ["hw.camera.front", "none"], ["hw.audioInput", "no"], ["hw.audioOutput", "no"],
  ["hw.dPad", "no"], ["hw.gpu.enabled", "yes"], ["hw.gpu.mode", "host"], ["showDeviceFrame", "no"], ["hw.keyboard", "yes"],
];

/**
 * Create the slim AVD for a profile, or hold an existing one to the slim settings. When the
 * profile's image changed (another API level), the AVD is recreated: a data partition from one
 * image does not boot on another. Its golden snapshot goes with it.
 */
export function ensureAvd(p: Profile) {
  const { avd, tag, api } = p;
  const pkg = `system-images;android-${api};${tag};arm64-v8a`;
  if (existsSync(avdDir(avd))) {
    const cur = avdInfo(avd)?.image;
    if (!cur || cur.replace(/\/?$/, "/") === imageSysdir(api, tag)) return setAvdConfig(avd, slimAvdConfig(p.ramMb));
    if (avdInUse(avd)) die(`${avd} runs ${cur} but the profile now wants ${imageSysdir(api, tag)}: stop its instances first (slimdev ls)`, 2);
    log(`${avd}: image changed (${cur} → ${imageSysdir(api, tag)}), recreating the AVD`);
    sdkTool([AVDMANAGER, "delete", "avd", "-n", avd], "avdmanager delete avd");
  }
  if (!existsSync(join(SDK, imageSysdir(api, tag)))) {
    log(`downloading ${pkg} (several minutes, once)`);
    log(`accepting the Android SDK licences for ${pkg} on your behalf (\`${SDKMANAGER} --licenses\` shows them)`);
    sdkTool([SDKMANAGER, pkg], "sdkmanager", "y\n".repeat(64), 1_800_000);
  }
  log(`creating AVD ${avd}`);
  // avdmanager asks whether to create a custom hardware profile: no.
  sdkTool([AVDMANAGER, "create", "avd", "-n", avd, "-k", pkg, "-d", "pixel_6"], "avdmanager create avd", "no\n");
  if (!existsSync(join(avdDir(avd), "config.ini"))) die(`avdmanager reported success but ${avdDir(avd)}/config.ini is missing`);
  setAvdConfig(avd, slimAvdConfig(p.ramMb));
}

/** Apple silicon only: the slim AVDs use arm64-v8a images, which an Intel Mac cannot run. */
export function requireAppleSilicon() {
  if (!appleSilicon()) die("slimdev's Android emulators need an Apple silicon Mac (arm64 system images)", 2);
}

/**
 * Run sdkmanager or avdmanager: both need a JDK, which many Android Studio installs only have as
 * its bundled JBR (not on PATH): use that when nothing else is set up. Dies with the tool's last
 * lines when it fails.
 */
function sdkTool(cmd: string[], what: string, stdin?: string, timeoutMs = 600_000) {
  if (!existsSync(cmd[0])) die(`${what}: ${cmd[0]} not found. Install the Android SDK command-line tools (Android Studio → Settings → Android SDK → SDK Tools → "Android SDK Command-line Tools (latest)").`);
  const java = javaSetup();
  if (java.source === "missing") die(`${what} needs Java and none was found: install a JDK, set JAVA_HOME, or install Android Studio (its bundled JBR is used).`);
  const r = run(cmd, { stdin, timeoutMs, env: java.javaHome ? { ...process.env, JAVA_HOME: java.javaHome } : undefined });
  if (r.code !== 0) die(`${what} failed (exit ${r.code}${java.javaHome ? `, JAVA_HOME=${java.javaHome}` : ""}):\n${tailLines(r.stdout + "\n" + r.stderr) || "(no output)"}`);
}

export interface AvdInfo {
  avd: string; ramMb?: number; heapMb?: number; image?: string; tag?: string; api?: string; pageSize16k: boolean; playStore: boolean;
  /** The golden snapshot (slimdev_clean) exists; snapshotAt: when it was saved. */
  snapshot: boolean; snapshotAt?: string; gpuMode?: string;
}

const mtimeIso = (f: string) => { try { return statSync(f).mtime.toISOString(); } catch { return undefined; } };

/** Every AVD in the AVD home (slimdev's and anyone else's), by name. */
export function allAvds(): string[] {
  try { return readdirSync(AVD_HOME).filter((f) => f.endsWith(".ini")).map((f) => f.slice(0, -4)).filter((n) => existsSync(avdDir(n))).sort(); }
  catch { return []; }
}

/** What an AVD is configured with (config.ini), for ls --json and doctor. */
export function avdInfo(avd: string): AvdInfo | undefined {
  let text: string;
  try { text = readFileSync(join(avdDir(avd), "config.ini"), "utf8"); } catch { return undefined; }
  const image = iniValue(text, "image.sysdir.1");
  return {
    avd,
    ramMb: Number(iniValue(text, "hw.ramSize")) || undefined,
    heapMb: Number(iniValue(text, "vm.heapSize")) || undefined,
    image,
    tag: iniValue(text, "tag.id"),
    api: image?.match(/android-([\w.]+)/)?.[1],
    pageSize16k: /ps16k|16k/i.test(image ?? ""),
    playStore: iniValue(text, "PlayStore.enabled") === "true" || /playstore/.test(image ?? ""),
    snapshot: existsSync(join(avdDir(avd), "snapshots", SNAPSHOT)),
    snapshotAt: mtimeIso(join(avdDir(avd), "snapshots", SNAPSHOT, "snapshot.pb")),
    gpuMode: iniValue(text, "hw.gpu.mode"),
  };
}

/**
 * The guest RAM the emulator actually gave the device, from its launch log. Some images raise
 * hw.ramSize to a floor of their own (android-36.1 google_apis logs "Increasing RAM size to
 * 4096MB" over a configured 2048), so the configured number can understate the cost.
 */
export function effectiveRamMb(log: string): number | undefined {
  const m = [...log.matchAll(/Increasing RAM size to (\d+)\s*MB/gi)].at(-1);
  return m ? Number(m[1]) : undefined;
}

export function effectiveRamOf(serial: string): number | undefined {
  try { return effectiveRamMb(readFileSync(join(LOG_DIR, `${serial}.log`), "utf8")); } catch { return undefined; }
}

/** `input text`'s argument: it runs through the device's shell, so single-quote it; spaces must be %s. */
export const inputTextArg = (text: string) => "'" + text.replace(/'/g, `'\\''`).replace(/ /g, "%s") + "'";

// DOM KeyboardEvent.key names → Android KeyEvent codes.
const KEYCODES: Record<string, string> = {
  Enter: "66", Backspace: "67", Tab: "61", Escape: "111", Delete: "112", Home: "122", End: "123",
  ArrowUp: "19", ArrowDown: "20", ArrowLeft: "21", ArrowRight: "22", PageUp: "92", PageDown: "93",
};

/**
 * DOM keys (`KeyboardEvent.key`, in order) as `adb shell input` arguments: a run of printable
 * ASCII becomes one `text`, a named key a `keyevent`, anything else (Shift, F1, é) nothing.
 * A run ends after "%", so a typed "%s" is not read back as a space.
 */
export function adbKeyCommands(keys: string[]): string[][] {
  const out: string[][] = [];
  let text = "";
  const flush = () => { if (text) out.push(["text", inputTextArg(text)]); text = ""; };
  for (const k of keys) {
    if (KEYCODES[k]) { flush(); out.push(["keyevent", KEYCODES[k]]); }
    else if (/^[\x20-\x7e]$/.test(k)) { text += k; if (k === "%") flush(); }
  }
  flush();
  return out;
}

function portListening(port: number): boolean {
  return run(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]).stdout.trim().length > 0;
}

/** A free console port (5554–5682, even) and a free gRPC port for it, skipping `reserved`. */
export function freePorts(reserved: Set<number>): { port: number; grpcPort: number } {
  const taken = new Set(adbSerials().map((s) => Number(s.slice(9))));
  for (let port = 5554; port <= 5682; port += 2) {
    if (taken.has(port) || reserved.has(port) || portListening(port) || portListening(port + 1)) continue;
    for (let grpcPort = port + 3000; grpcPort < port + 3100; grpcPort += 128) {
      if (!portListening(grpcPort)) return { port, grpcPort };
    }
  }
  return die("no free emulator port between 5554 and 5682");
}

/** The golden snapshot `slimdev android bake` saves and `android up --snapshot` boots from. */
export const SNAPSHOT = "slimdev_clean";

export interface LaunchOpts {
  window?: boolean;
  /** -cores 2 -vsync-rate 30: ~1/3 less host CPU, at the cost of smooth animation. */
  lowCpu?: boolean;
  /** Boot from the golden snapshot instead of a cold boot (still -read-only). */
  snapshot?: boolean;
  /** Bake mode: a writable instance whose state is saved; never with other instances of the AVD. */
  bake?: boolean;
  /** With bake: start from the image's stock data (-wipe-data), dropping what earlier writable boots left. */
  wipe?: boolean;
  lowRam?: boolean;
  ramMb?: string | number;
}

/** The emulator command line. Pure, for tests. */
export function emulatorFlags(avd: string, port: number, grpcPort: number, o: LaunchOpts = {}): string[] {
  const lowRam = o.lowRam ?? env.androidLowRam;
  // -read-only lets several instances share one AVD and writes nothing back to it.
  // -grpc-use-token: the gRPC bridge binds every interface, so it must not be open.
  const boot = o.bake ? ["-no-snapshot-load", "-no-snapshot-save", ...(o.wipe ? ["-wipe-data"] : [])]
    : o.snapshot ? ["-read-only", "-snapshot", SNAPSHOT, "-no-snapshot-save"]
    : ["-read-only", "-no-snapshot"];
  return ["-avd", avd, "-port", String(port), "-grpc", String(grpcPort), "-grpc-use-token",
    ...boot, "-no-audio", "-no-boot-anim", "-gpu", "host",
    "-memory", String(o.ramMb ?? env.androidRamMb), ...(lowRam ? ["-lowram"] : []),
    "-camera-back", "none", "-camera-front", "none",
    ...(o.lowCpu ? ["-cores", "2", "-vsync-rate", "30"] : []),
    ...(o.window ? [] : ["-no-window"]), ...env.emulatorArgs];
}

/** The last `n` non-empty lines of a log file, for an error message. */
export function tailLines(text: string, n = 12): string {
  return text.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-n).join("\n");
}

/**
 * Launch an emulator detached; returns its serial once adb sees it (not yet booted). When the
 * emulator exits before that (no disk, a bad flag, a locked AVD) it fails at once with the end
 * of its log, instead of waiting out the adb poll.
 */
export async function launch(avd: string, port: number, grpcPort: number, opts: LaunchOpts = {}): Promise<string> {
  if (!existsSync(EMULATOR)) die(`Android emulator not found at ${EMULATOR}`);
  const serial = `emulator-${port}`;
  const logFile = join(LOG_DIR, `${serial}.log`);
  const out = openSync(logFile, "w");
  const child = spawn(EMULATOR, emulatorFlags(avd, port, grpcPort, opts), { detached: true, stdio: ["ignore", out, out] });
  let exited: string | undefined;
  child.on("exit", (code, signal) => { exited = signal ? `signal ${signal}` : `code ${code}`; });
  child.on("error", (e) => { exited = e.message; });
  child.unref();
  // 60 s on an idle Mac; on a loaded one adb can take minutes to see a booting emulator, and
  // giving up then left a running qemu behind (the caller now stops it, but a slow boot is not a failure).
  const t0 = Date.now();
  for (;;) {
    if (adbSerials().includes(serial)) return serial;
    // The launcher may hand over to qemu and exit 0: only an exit with no qemu left is a failure.
    if (exited && !qemuPidForPort(port)) {
      let tail = "";
      try { tail = tailLines(readFileSync(logFile, "utf8")); } catch { /* no log */ }
      return die(`${serial}: the emulator exited (${exited}) before adb saw it. Last lines of ${logFile}:\n${tail || "(empty)"}`);
    }
    const budget = waitBudgetMs(60_000, { overrideS: env.bootTimeoutS });
    if (Date.now() - t0 > budget) break;
    await sleep(500);
  }
  // Stop what this launch started (the launcher and, through its group, qemu); the caller
  // also stops the port's qemu and forgets the record only once it is gone.
  try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
  return die(`${serial} never appeared in adb devices in ${Math.round((Date.now() - t0) / 1000)} s, see ${logFile}`);
}

/** /proc/meminfo of the guest, in MB. */
export function parseMeminfo(text: string): { totalMb?: number; freeMb?: number; availableMb?: number; cachedMb?: number; swapUsedMb?: number } {
  const kb = (k: string) => { const v = text.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1]; return v === undefined ? undefined : Math.round(Number(v) / 1024); };
  const swapTotal = kb("SwapTotal"), swapFree = kb("SwapFree");
  return {
    totalMb: kb("MemTotal"), freeMb: kb("MemFree"), availableMb: kb("MemAvailable"), cachedMb: kb("Cached"),
    swapUsedMb: swapTotal !== undefined && swapFree !== undefined ? swapTotal - swapFree : undefined,
  };
}

export async function guestMeminfo(serial: string) {
  const r = await runAsync([ADB, "-s", serial, "shell", "cat", "/proc/meminfo"], 10_000);
  return r.code === 0 ? parseMeminfo(r.stdout) : undefined;
}

/** True when some running emulator uses `avd` (a bake needs it to itself). */
export const avdInUse = (avd: string) => qemuProcs().some((p) => p.avd === avd);

/** Save the golden snapshot of a booted, writable instance, then stop it. */
export async function saveSnapshot(serial: string) {
  const r = await runAsync([ADB, "-s", serial, "emu", "avd", "snapshot", "save", SNAPSHOT], 180_000);
  if (r.code !== 0 || /KO/.test(r.stdout)) die(`${serial}: snapshot save failed: ${(r.stdout + r.stderr).trim()}`);
}

/**
 * Wait for sys.boot_completed. The limit (`baseMs`, or SLIMDEV_BOOT_TIMEOUT_S) grows with host
 * load and is re-read as the boot goes: on a Mac at load 150 boots took 77-270 s, not 10-13 s.
 */
export async function waitBooted(serial: string, baseMs = 300_000) {
  const t0 = Date.now();
  let budget = 0;
  while (Date.now() - t0 < (budget = Math.max(budget, waitBudgetMs(baseMs, { overrideS: env.bootTimeoutS })))) {
    const r = await runAsync([ADB, "-s", serial, "shell", "getprop", "sys.boot_completed"], 10_000);
    if (r.stdout.trim() === "1") return;
    await sleep(2000);
  }
  die(`${serial} did not finish booting in ${Math.round(budget / 1000)} s (SLIMDEV_BOOT_TIMEOUT_S raises it), see ${join(LOG_DIR, `${serial}.log`)}`);
}

/** Past boot_completed: the package manager and activity manager answer, so installs and launches work. */
export async function waitReady(serial: string, baseMs = 120_000) {
  const t0 = Date.now();
  let budget = 0;
  while (Date.now() - t0 < (budget = Math.max(budget, waitBudgetMs(baseMs)))) {
    const pm = await runAsync([ADB, "-s", serial, "shell", "pm", "path", "android"], 10_000);
    const am = await runAsync([ADB, "-s", serial, "shell", "cmd", "activity", "get-current-user"], 10_000);
    if (pm.code === 0 && pm.stdout.includes("package:") && am.code === 0) return;
    await sleep(1000);
  }
  die(`${serial} booted but its package manager did not answer in ${Math.round(budget / 1000)} s`);
}

/**
 * Power the guest off (`reboot -p`): qemu exits by itself once the guest is down. Used after a
 * bake, where `emu kill` leaves a writable instance that has saved a snapshot hanging in its
 * shutdown (it ignores SIGTERM and needs SIGKILL, ~30 s). True when qemu exited within `ms`.
 */
export async function powerOff(serial: string, ms = 30_000): Promise<boolean> {
  const pid = qemuPidForPort(portOf(serial));
  if (!pid) return true;
  await runAsync([ADB, "-s", serial, "shell", "reboot", "-p"], 15_000);
  for (let t = 0; t < ms && pidAlive(pid); t += 250) await sleep(250);
  return !pidAlive(pid);
}

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function waitExit(pid: number, ms: number): boolean {
  for (let t = 0; t < ms && pidAlive(pid); t += 250) Bun.sleepSync(250);
  return !pidAlive(pid);
}

/**
 * `emu kill`, then wait for qemu to exit. When adb cannot reach it (offline, or adb restarted)
 * or it ignores the console, SIGTERM its qemu, and SIGKILL after 10 s more.
 */
export function stopEmulator(serial: string): boolean {
  const port = portOf(serial);
  const before = qemuProcsChecked();
  const pid = before?.find((p) => p.port === port)?.pid;
  const kill = run([ADB, "-s", serial, "emu", "kill"], { timeoutMs: 15_000 });
  if (!pid) {
    for (let i = 0; i < 40 && adbSerials().includes(serial); i++) Bun.sleepSync(500);
    // A launcher still starting (a loaded host) can bring its qemu up only now; ps may also have
    // failed the first time. Gone means: ps works and lists no qemu on this port.
    const after = qemuProcsChecked();
    if (!after) return false;
    const late = after.find((p) => p.port === port)?.pid;
    return late ? killQemu(serial, late, 1_000) : true;
  }
  return killQemu(serial, pid, kill.code === 0 ? 20_000 : 1_000);
}

/** Wait `graceMs` for qemu `pid` to exit, then SIGTERM, then SIGKILL. True once it is gone. */
function killQemu(serial: string, pid: number, graceMs: number): boolean {
  if (waitExit(pid, graceMs)) return true;
  log(`${serial}: emu kill did not stop qemu ${pid}, sending SIGTERM`);
  try { process.kill(pid, "SIGTERM"); } catch { return !pidAlive(pid); }
  if (waitExit(pid, 10_000)) return true;
  log(`${serial}: qemu ${pid} ignored SIGTERM, sending SIGKILL`);
  try { process.kill(pid, "SIGKILL"); } catch { return !pidAlive(pid); }
  return waitExit(pid, 5_000);
}

export async function footprintMb(pid: number): Promise<number | undefined> {
  const r = await runAsync(["footprint", "-p", String(pid)], 30_000);
  const m = r.stdout.match(/Footprint:\s*([\d.]+)\s*([KMG])B/);
  if (!m) return undefined;
  return Number(m[1]) * ({ K: 1 / 1024, M: 1, G: 1024 } as const)[m[2] as "K" | "M" | "G"];
}

/**
 * The guest's processes by resident memory, largest first. RSS counts shared pages in every
 * process that maps them, so it ranks the hogs well but does not add up to the host footprint.
 */
export async function processesAsync(serial: string): Promise<{ pid: number; command: string; bytes: number; cpu: number }[]> {
  const r = await runAsync([ADB, "-s", serial, "shell", "ps", "-A", "-o", "PID,RSS,%CPU,NAME"], 20_000);
  if (r.code !== 0) die(`adb shell ps: ${r.stderr.trim()}`);
  const out = [];
  for (const line of r.stdout.split("\n").slice(1)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
    if (m && +m[2] > 0) out.push({ pid: +m[1], bytes: +m[2] * 1024, cpu: +m[3], command: m[4] });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** Allocated size of the AVD directory (disk images, snapshots), in bytes. */
export async function avdDiskBytes(avd: string): Promise<number | undefined> {
  const dir = avdDir(avd);
  if (!existsSync(dir)) return undefined;
  const r = await runAsync(["du", "-sk", dir], 60_000);
  const kb = Number(r.stdout.split(/\s/)[0]);
  return kb ? kb * 1024 : undefined;
}

export async function screenSize(serial: string): Promise<{ w: number; h: number } | undefined> {
  const r = await runAsync([ADB, "-s", serial, "shell", "wm", "size"], 10_000);
  const all = [...r.stdout.matchAll(/(\d+)x(\d+)/g)];
  const m = all.at(-1); // "Override size" wins over "Physical size" when both are printed
  return m ? { w: +m[1], h: +m[2] } : undefined;
}

/**
 * The emulator's discovery file, `pid_<qemu pid>.ini`: the gRPC port and the per-instance token
 * `-grpc-use-token` expects (not the console token). Android Studio finds emulators the same way.
 */
export function discovery(pid: number | undefined): { grpcPort?: number; grpcToken?: string } {
  if (!pid) return {};
  try {
    const text = readFileSync(join(HOME, "Library", "Caches", "TemporaryItems", "avd", "running", `pid_${pid}.ini`), "utf8");
    const get = (k: string) => text.match(new RegExp(`^${k.replace(".", "\\.")}=(.*)$`, "m"))?.[1]?.trim();
    return { grpcPort: Number(get("grpc.port")) || undefined, grpcToken: get("grpc.token") || undefined };
  } catch { return {}; }
}

/** True when the emulator behind `serial` was started without -no-window. */
export function hasWindow(serial: string): boolean {
  const r = run(["ps", "-axo", "command="]);
  return r.stdout.split("\n").some((l) => l.includes(`-port ${serial.slice(9)} `) && l.includes("qemu") && !l.includes("-no-window"));
}
