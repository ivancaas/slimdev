import { homedir } from "node:os";
import { join } from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";

export const HOME = homedir();
/** State, claims, the dashboard token: owner-only (0700), files in it 0600. */
export const CACHE_DIR = process.env.SLIMDEV_HOME ?? join(HOME, ".cache", "slimdev");
/**
 * Emulator and dashboard logs. macOS gives every user a private $TMPDIR; without one, logs go
 * under the cache dir rather than a predictable path in the world-writable /tmp.
 */
export const LOG_DIR = process.env.TMPDIR ? join(process.env.TMPDIR, "slimdev") : join(CACHE_DIR, "logs");

/** Create `dir` (and parents) and make it owner-only, also when an older slimdev made it 0755. */
export function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours to change: leave it */ }
}
privateDir(CACHE_DIR);
privateDir(LOG_DIR);

export const SDK =
  process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(HOME, "Library", "Android", "sdk");
export const EMULATOR = join(SDK, "emulator", "emulator");
export const AVDMANAGER = join(SDK, "cmdline-tools", "latest", "bin", "avdmanager");
export const SDKMANAGER = join(SDK, "cmdline-tools", "latest", "bin", "sdkmanager");
/** Where AVDs live: ANDROID_AVD_HOME wins, as it does for the emulator itself. */
export const AVD_HOME = process.env.ANDROID_AVD_HOME
  ?? (process.env.ANDROID_SDK_HOME ? join(process.env.ANDROID_SDK_HOME, ".android", "avd") : join(HOME, ".android", "avd"));
export const ADB = Bun.which("adb") ?? join(SDK, "platform-tools", "adb");

/**
 * Every SLIMDEV_* setting: its default and what it does. The effective value comes from the
 * environment, else from the defaults file (~/.config/slimdev/defaults), else the default here.
 */
export const SETTINGS: { key: string; def: string; about: string }[] = [
  { key: "SLIMDEV_IOS_DEVICE", def: "iPhone 17", about: "iOS device type for new simulators" },
  { key: "SLIMDEV_ANDROID_API", def: "36", about: "API level of the google_atd image (default profile)" },
  { key: "SLIMDEV_ANDROID_GAPIS_API", def: "36.1", about: "API level of the google_apis image (--webview)" },
  { key: "SLIMDEV_ANDROID_RAM_MB", def: "2048", about: "guest RAM (hw.ramSize and -memory) for google_apis (--webview)" },
  { key: "SLIMDEV_ANDROID_ATD_RAM_MB", def: "", about: "guest RAM for the google_atd profile (empty = SLIMDEV_ANDROID_RAM_MB)" },
  { key: "SLIMDEV_ANDROID_CORES", def: "2", about: "guest CPU cores (hw.cpu.ncore)" },
  { key: "SLIMDEV_ANDROID_LOWRAM", def: "1", about: "boot with -lowram; 0 = off" },
  { key: "SLIMDEV_ANDROID_TWEAKS", def: "1", about: "post-boot guest settings and memory trim; 0 = off" },
  { key: "SLIMDEV_ANDROID_DEBLOAT", def: "1", about: "disable unneeded apps on google_apis (--webview) guests; 0 = off" },
  { key: "SLIMDEV_EMULATOR_ARGS", def: "", about: "extra emulator flags, space-separated (advanced)" },
  { key: "SLIMDEV_BOOT_TIMEOUT_S", def: "", about: "seconds an Android boot may take before slimdev gives up; empty = 300, scaled up to 8x by host load (load average / cores)" },
  { key: "SLIMDEV_MIN_FREE_GB", def: "6", about: "refuse a boot with less free disk (GB); 0 = off" },
  { key: "SLIMDEV_MEM_CHECK", def: "1", about: "check host memory before a boot; 0 = off" },
  { key: "SLIMDEV_IDLE_TTL_MIN", def: "15", about: "minutes an unclaimed device slimdev started may sit idle before gc stops it" },
  { key: "SLIMDEV_CLAIMED_IDLE_TTL_MIN", def: "240", about: "minutes a claimed device may go unused before gc releases and stops it; 0 = never" },
  { key: "SLIMDEV_INACTIVE_MIN", def: "10", about: "minutes without use before a device is flagged inactive" },
  { key: "SLIMDEV_CPU_WATCHDOG_PCT", def: "50", about: "dashboard exits above this % of a core for 5 min with no screen open; 0 = off" },
  { key: "SLIMDEV_DASH_PORT", def: "7474", about: "dashboard port" },
];

/** The defaults file: SLIMDEV_DEFAULTS_FILE, else $XDG_CONFIG_HOME/slimdev/defaults, else ~/.config/slimdev/defaults. */
export const DEFAULTS_FILE = process.env.SLIMDEV_DEFAULTS_FILE
  ?? join(process.env.XDG_CONFIG_HOME ?? join(HOME, ".config"), "slimdev", "defaults");

/**
 * `KEY=VALUE` lines; `#` starts a comment (whole line, or after whitespace); blank lines and
 * `export ` are allowed; quotes around a value are dropped; a key without SLIMDEV_ gets it.
 * Lines it cannot read are returned in `bad`. Pure, for tests.
 */
export function parseDefaults(text: string): { values: Record<string, string>; bad: string[] } {
  const values: Record<string, string> = {}, bad: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) { bad.push(raw.trim()); continue; }
    const key = m[1].toUpperCase().startsWith("SLIMDEV_") ? m[1].toUpperCase() : `SLIMDEV_${m[1].toUpperCase()}`;
    values[key] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return { values, bad };
}

function loadDefaults(): { values: Record<string, string>; bad: string[]; error?: string } {
  try { return existsSync(DEFAULTS_FILE) ? parseDefaults(readFileSync(DEFAULTS_FILE, "utf8")) : { values: {}, bad: [] }; }
  catch (e) { return { values: {}, bad: [], error: e instanceof Error ? e.message : String(e) }; }
}
export const fileDefaults = loadDefaults();

/** One setting: the environment wins over the defaults file, which wins over the built-in default. */
export function setting(key: string): string {
  return process.env[key] ?? fileDefaults.values[key] ?? SETTINGS.find((s) => s.key === key)?.def ?? "";
}

/** Each setting's effective value and where it came from, for doctor. */
export function effectiveSettings(): { key: string; value: string; source: "env" | "file" | "default"; about: string }[] {
  return SETTINGS.map(({ key, def, about }) => ({
    key, about,
    value: setting(key),
    source: process.env[key] !== undefined ? "env" : fileDefaults.values[key] !== undefined ? "file" : "default",
  }));
}

/** Keys in the defaults file that are not settings (typos). */
export const unknownDefaults = () => Object.keys(fileDefaults.values).filter((k) => !SETTINGS.some((s) => s.key === k));

const on = (key: string) => setting(key) !== "0" && setting(key).toLowerCase() !== "false";

export const env = {
  iosDevice: setting("SLIMDEV_IOS_DEVICE"),
  androidApi: setting("SLIMDEV_ANDROID_API"),
  gapisApi: setting("SLIMDEV_ANDROID_GAPIS_API"),
  androidRamMb: setting("SLIMDEV_ANDROID_RAM_MB"),
  atdRamMb: setting("SLIMDEV_ANDROID_ATD_RAM_MB") || setting("SLIMDEV_ANDROID_RAM_MB"),
  androidCores: setting("SLIMDEV_ANDROID_CORES"),
  androidLowRam: on("SLIMDEV_ANDROID_LOWRAM"),
  androidTweaks: on("SLIMDEV_ANDROID_TWEAKS"),
  androidDebloat: on("SLIMDEV_ANDROID_DEBLOAT"),
  emulatorArgs: setting("SLIMDEV_EMULATOR_ARGS").split(/\s+/).filter(Boolean),
  minFreeGb: Number(setting("SLIMDEV_MIN_FREE_GB")),
  bootTimeoutS: Number(setting("SLIMDEV_BOOT_TIMEOUT_S")) || 0,
  memCheck: on("SLIMDEV_MEM_CHECK"),
  claimedIdleTtlMin: Number(setting("SLIMDEV_CLAIMED_IDLE_TTL_MIN")),
  cpuWatchdogPct: Number(setting("SLIMDEV_CPU_WATCHDOG_PCT")),
  idleTtlMin: Number(setting("SLIMDEV_IDLE_TTL_MIN")),
  inactiveMin: Number(setting("SLIMDEV_INACTIVE_MIN")),
  dashPort: Number(setting("SLIMDEV_DASH_PORT")),
};

/**
 * How much longer than usual waits should be on a loaded host: the 1-minute load average per
 * core, clamped to 1..8. At load 150 on 14 cores (boots of 77-270 s instead of 10-13 s) it is 8.
 */
export function loadFactor(load1: number, cores: number): number {
  const r = cores > 0 && Number.isFinite(load1) ? load1 / cores : 1;
  return Math.min(8, Math.max(1, r));
}

/**
 * The budget for a wait whose usual limit is `baseMs`: scaled by host load, or the user's fixed
 * SLIMDEV_BOOT_TIMEOUT_S when `override` applies. Callers re-read it while they wait, so a load
 * spike in the middle of a boot extends the deadline instead of stopping a merely slow boot.
 */
export function waitBudgetMs(baseMs: number, o: { load?: number; cores?: number; overrideS?: number } = {}): number {
  if (o.overrideS && o.overrideS > 0) return o.overrideS * 1000;
  return Math.round(baseMs * loadFactor(o.load ?? loadavg()[0], o.cores ?? availableParallelism()));
}

export const log = (msg: string) => process.stderr.write(`slimdev: ${msg}\n`);

export class SlimError extends Error {
  constructor(msg: string, readonly code = 1) { super(msg); }
}
export const die = (msg: string, code = 1): never => { throw new SlimError(msg, code); };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RunResult { code: number; stdout: string; stderr: string }

/** The exit code a shell gives a command it cannot find; run() returns it instead of throwing. */
export const NOT_FOUND = 127;

/**
 * The environment for `cmd`. `ps` prints `lstart` in the user's locale ("mié.  2 dic. 13:19:00
 * 2026"): it always runs in the C locale, so start times parse and compare the same in a shell,
 * a hook and the dashboard (which launchd starts with no LANG). Undefined: inherit ours.
 */
export function cmdEnv(cmd: string[], env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!/(?:^|\/)ps$/.test(cmd[0] ?? "")) return env;
  return { ...(env ?? process.env), LC_ALL: "C", LANG: "C" };
}

const spawnFailed = (cmd: string[], e: unknown): RunResult =>
  ({ code: NOT_FOUND, stdout: "", stderr: `${cmd[0]}: ${e instanceof Error ? e.message : String(e)}` });

/** Run a command to completion. Never throws: a non-zero exit, or 127 when it cannot start; callers decide. */
export function run(cmd: string[], opts: { timeoutMs?: number; stdin?: string; env?: NodeJS.ProcessEnv } = {}): RunResult {
  try {
    const env = cmdEnv(cmd, opts.env);
    const p = Bun.spawnSync(cmd, {
      ...(env ? { env } : {}),
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
      timeout: opts.timeoutMs ?? 60_000,
    });
    return { code: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  } catch (e) { return spawnFailed(cmd, e); }
}

/** Run a command with stdout sent to our stderr, so device ids stay alone on stdout. 127: it cannot start. */
export function runLoud(cmd: string[], timeoutMs = 600_000): number {
  try {
    const p = Bun.spawnSync(cmd, { stdout: 2, stderr: 2, stdin: "ignore", timeout: timeoutMs });
    return p.exitCode ?? -1;
  } catch (e) { log(spawnFailed(cmd, e).stderr); return NOT_FOUND; }
}

/** run() without blocking. Never throws either. */
export async function runAsync(cmd: string[], timeoutMs = 60_000): Promise<RunResult> {
  try {
    const env = cmdEnv(cmd);
    const p = Bun.spawn(cmd, { ...(env ? { env } : {}), stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  } catch (e) { return spawnFailed(cmd, e); }
}

/** How to run this slimdev again: the compiled binary alone, or bun plus the script from source. */
export const selfCmd = (): string[] => (Bun.main.startsWith("/$bunfs") ? [process.execPath] : [process.execPath, Bun.main]);

/** Android Studio's bundled JDK: sdkmanager and avdmanager run on it when no other Java is set up. */
export const STUDIO_JBR = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";

/**
 * The JAVA_HOME the Android command-line tools should get: the user's own when it is set and
 * exists, none when a working `java` is on PATH, else Android Studio's JBR when it exists.
 * `missing`: no Java anywhere. Pure, for tests.
 */
export function pickJava(o: { javaHome?: string; javaHomeExists: boolean; javaWorks: boolean; jbrExists: boolean }):
  { javaHome?: string; source: "JAVA_HOME" | "PATH" | "Android Studio" | "missing" } {
  if (o.javaHome && o.javaHomeExists) return { javaHome: o.javaHome, source: "JAVA_HOME" };
  if (o.javaWorks) return { source: "PATH" };
  if (o.jbrExists) return { javaHome: STUDIO_JBR, source: "Android Studio" };
  return { source: "missing" };
}

/** pickJava on this Mac. `/usr/bin/java` is a stub on every Mac: only `java -version` succeeding counts. */
export function javaSetup() {
  const javaHome = process.env.JAVA_HOME;
  return pickJava({
    javaHome,
    javaHomeExists: !!javaHome && existsSync(join(javaHome, "bin", "java")),
    javaWorks: run(["java", "-version"], { timeoutMs: 15_000 }).code === 0,
    jbrExists: existsSync(join(STUDIO_JBR, "bin", "java")),
  });
}

/** Apple silicon, also when this process runs under Rosetta. Pure, for tests. */
export const isAppleSilicon = (arch: string, sysctlArm64: string) => arch === "arm64" || sysctlArm64.trim() === "1";
export const appleSilicon = () => isAppleSilicon(process.arch, run(["sysctl", "-n", "hw.optional.arm64"]).stdout);

export const has = (bin: string) => Bun.which(bin) !== null || existsSync(bin);

export const nowIso = () => new Date().toISOString();

/** Free bytes on the volume holding `path` (df -k), or undefined when df fails. */
export function freeDiskBytes(path = HOME): number | undefined {
  const n = Number(run(["df", "-k", path]).stdout.trim().split("\n").pop()?.split(/\s+/)[3]) * 1024;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The free-disk precheck before a boot: an error message, or undefined when there is room. */
export function diskShortage(freeBytes: number | undefined, minGb = env.minFreeGb): string | undefined {
  if (!minGb || freeBytes === undefined) return undefined;
  if (freeBytes >= minGb * 1e9) return undefined;
  return `only ${(freeBytes / 1e9).toFixed(1)} GB free on the home volume (need ${minGb} GB to boot a device; the emulator itself aborts with "not enough disk space"). Free some (\`xcrun simctl delete unavailable\`, old AVDs, caches) or set SLIMDEV_MIN_FREE_GB=0 to skip this check.`;
}

export function checkDisk() {
  const msg = diskShortage(freeDiskBytes());
  if (msg) die(msg, 3);
}

export interface HostMem { pageSize: number; availMb: number; totalMb?: number; swapUsedMb?: number; compressedMb?: number }

/**
 * Host memory from `vm_stat` (page-size aware: 16 KB on Apple silicon) and `sysctl vm.swapusage`.
 * Available = free + inactive + speculative + purgeable pages: what the kernel hands out without swapping.
 */
export function parseVmStat(vmStat: string, swap = ""): HostMem {
  const pageSize = Number(vmStat.match(/page size of (\d+) bytes/)?.[1]) || 16384;
  const pages = (name: string) => Number(vmStat.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1]) || 0;
  const mb = (p: number) => Math.round((p * pageSize) / 1048576);
  const avail = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
  const swapUsed = swap.match(/used = ([\d.]+)([MG])/);
  return {
    pageSize,
    availMb: mb(avail),
    compressedMb: mb(pages("Pages occupied by compressor")),
    swapUsedMb: swapUsed ? Math.round(Number(swapUsed[1]) * (swapUsed[2] === "G" ? 1024 : 1)) : undefined,
  };
}

export function hostMemory(): HostMem {
  return parseVmStat(run(["vm_stat"]).stdout, run(["sysctl", "vm.swapusage"]).stdout);
}

/**
 * Whether one more device fits: refuse when the devices this call boots would not fit in
 * available memory, warn when they fit only by eating into the last 4 GB or the Mac already swaps.
 */
export function memVerdict(m: HostMem, needMb: number): { refuse?: string; warn?: string } {
  const swapNote = m.swapUsedMb ? `, ${(m.swapUsedMb / 1024).toFixed(1)} GB swapped` : "";
  const have = `${(m.availMb / 1024).toFixed(1)} GB available${swapNote}`;
  if (m.availMb < needMb) return { refuse: `not enough host memory: ${have}, this boot needs ~${(needMb / 1024).toFixed(1)} GB. Stop idle devices (\`slimdev ls\`, \`slimdev down\`) or pass --ignore-memory.` };
  // Swap stays allocated long after pressure ends: it only matters when free memory is not ample.
  if (m.availMb < needMb + 4096 || ((m.swapUsedMb ?? 0) > 4096 && m.availMb < needMb + 8192)) return { warn: `host memory is tight (${have}); the Mac may start swapping` };
  return {};
}

export function ago(iso: string | undefined): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${Math.round((s % 3600) / 60)}m`;
}

export type CheckGroup = "general" | "ios" | "android";

/**
 * doctor's verdict: a platform is ready when its required checks pass, and doctor passes when
 * the general checks do and at least one platform is ready (an iOS-only or Android-only Mac is
 * fine). Pure, for tests.
 */
export function doctorVerdict(checks: { group: CheckGroup; ok: boolean; required: boolean }[]): { ok: boolean; ios: boolean; android: boolean } {
  const ready = (g: CheckGroup) => checks.filter((c) => c.group === g && c.required).every((c) => c.ok);
  const ios = ready("ios"), android = ready("android");
  return { ok: ready("general") && (ios || android), ios, android };
}
