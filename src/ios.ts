import { env, has, log, run, runAsync, runLoud, die, sleep } from "./util";

export interface Sim { udid: string; name: string; state: string; runtime: string; deviceType: string }

export function listSims(): Sim[] {
  const r = run(["xcrun", "simctl", "list", "devices", "--json"]);
  return r.code === 0 ? parseSims(r.stdout) : [];
}

export async function bootedSimsAsync(): Promise<Sim[]> {
  const r = await runAsync(["xcrun", "simctl", "list", "devices", "--json"], 30_000);
  return r.code === 0 ? parseSims(r.stdout).filter((d) => d.state === "Booted") : [];
}

function parseSims(json: string): Sim[] {
  const out: Sim[] = [];
  const devices = JSON.parse(json).devices as Record<string, any[]>;
  for (const [runtime, list] of Object.entries(devices)) {
    for (const d of list) {
      if (d.isAvailable === false) continue;
      out.push({ udid: d.udid, name: d.name, state: d.state, deviceType: d.deviceTypeIdentifier ?? "", runtime: runtime.replace(/^.*SimRuntime\./, "").replace(/-/g, ".").replace(/^iOS\./, "iOS ") });
    }
  }
  return out;
}

export const bootedSims = () => listSims().filter((s) => s.state === "Booted");

export interface DeviceType { name: string; identifier: string; productFamily?: string; minRuntimeVersion?: number }

/**
 * The device type to create: the one `want` names (name or identifier), else the newest iPhone
 * this Xcode has (highest minimum runtime; the plain model over Pro, Max, Plus, e), so a default
 * that an older or newer Xcode lacks still boots. Pure, for tests.
 */
export function pickDeviceType(types: DeviceType[], want: string): { type?: DeviceType; fallback: boolean } {
  const exact = types.find((t) => t.name === want || t.identifier === want);
  if (exact) return { type: exact, fallback: false };
  const phones = types.filter((t) => t.productFamily === "iPhone" || (!t.productFamily && t.name.startsWith("iPhone")));
  const plain = (t: DeviceType) => (/^iPhone \d+$/.test(t.name) ? 1 : 0);
  const best = [...phones].sort((a, b) => (b.minRuntimeVersion ?? 0) - (a.minRuntimeVersion ?? 0) || plain(b) - plain(a))[0];
  return { type: best, fallback: true };
}

let wanted: string | undefined;
/** The device type identifier SLIMDEV_IOS_DEVICE names ("iPhone 17" → …SimDeviceType.iPhone-17), or its fallback. */
export function wantedDeviceType(): string {
  if (wanted !== undefined) return wanted;
  const r = run(["xcrun", "simctl", "list", "devicetypes", "--json"]);
  let types: DeviceType[] = [];
  try { types = r.code === 0 ? JSON.parse(r.stdout).devicetypes : []; } catch { /* unreadable: no types */ }
  const { type, fallback } = pickDeviceType(types, env.iosDevice);
  if (fallback && type) log(`device type "${env.iosDevice}" is not in this Xcode: using ${type.name} (set SLIMDEV_IOS_DEVICE to choose)`);
  wanted = type?.identifier ?? "";
  return wanted;
}

/** Reuse only a sim of the requested type: an agent asking for an iPhone must not get an iPad. */
export const isWantedType = (deviceType: string | undefined) => !wantedDeviceType() || deviceType === wantedDeviceType();

export const iosPrefix = (push: boolean) => (push ? "slim-ios-push" : "slim-ios");

export function isSlimName(name: string, prefix?: string): boolean {
  return prefix ? new RegExp(`^${prefix}-\\d+$`).test(name) : name.startsWith("slim-");
}

function latestRuntime(): string | undefined {
  const r = run(["xcrun", "simctl", "list", "runtimes", "available"]);
  let id: string | undefined;
  for (const line of r.stdout.split("\n")) if (line.startsWith("iOS")) id = line.trim().split(/\s+/).pop();
  return id;
}

export function nextSimName(prefix: string, taken: Set<string>): string {
  const names = new Set([...listSims().map((s) => s.name), ...taken]);
  let n = 1;
  while (names.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export function createSim(name: string): string {
  const runtime = latestRuntime() ?? die("no iOS simulator runtime installed");
  const type = wantedDeviceType() || env.iosDevice;
  const r = run(["xcrun", "simctl", "create", name, type, runtime]);
  if (r.code !== 0) die(`simctl create failed: ${r.stderr.trim()} (device type ${type}; SLIMDEV_IOS_DEVICE picks another, \`xcrun simctl list devicetypes\` lists them)`);
  return r.stdout.trim();
}

const except = (push: boolean) => (push ? ["--except", "store,web"] : []);

/** Boot and slim a sim. `fresh` = never booted: boot it stock once first (see the Spotlight leak). */
export async function bootSlim(udid: string, push: boolean, fresh: boolean) {
  if (!has("simslim")) die("simslim not installed: brew install mobai-app/tap/simslim");
  if (fresh) {
    // A device slimmed before its first boot never finishes first-boot setup: its Spotlight
    // process then leaks ~700 MB/min (iOS 26.4, 2026-09-24). Booting it stock once avoids that.
    log(`${udid}: stock first boot, then slimming (~2 min, once per device)`);
    if (runLoud(["simslim", "boot", udid]) !== 0) die(`simslim boot ${udid} failed`);
    await sleep(60_000);
    if (runLoud(["simslim", "on", udid, ...except(push)]) !== 0) die(`simslim on ${udid} failed`);
    return;
  }
  if (runLoud(["simslim", "boot", udid]) !== 0) die(`simslim boot ${udid} failed`);
  // Runtimes older than iOS 18.5 drop the overrides on every boot; an interrupted create is stock too.
  if (slimSummary(udid)?.startsWith("0/")) {
    log(`${udid} is stock, slimming it`);
    if (runLoud(["simslim", "on", udid, ...except(push)]) !== 0) {
      runLoud(["simslim", "on", udid, "--no-reboot", ...except(push)]);
    }
  }
}

/** Waits until SpringBoard and the data migrator are done, so installs and launches work. */
export async function waitReady(udid: string, timeoutMs = 180_000) {
  const r = await runAsync(["xcrun", "simctl", "bootstatus", udid], timeoutMs);
  if (r.code !== 0) die(`${udid} did not finish booting: ${r.stderr.trim() || `no answer in ${timeoutMs / 1000} s`}`);
}

/** One booted sim as `simslim top --json` sees it. */
export interface FleetSim {
  /** phys_footprint summed over the sim's process tree, the figure Activity Monitor shows. */
  memMb?: number;
  /** "170/170 slim", as `simslim list` words it. */
  slimInfo?: string;
  /** Allocated size of the device directory. */
  diskBytes?: number;
}

/**
 * Every booted sim's memory and slim status from one simslim call, by upper-cased udid: it
 * replaces a `simslim measure` per sim plus a `simslim list`, and reads JSON instead of their text.
 * `withDisk` adds each sim's size through `simslim top --json`, which runs a `du` per sim: measured
 * on two sims (2026-10-01), ~2.4 CPU-s without it and ~5.4 with it, so ask for disk rarely.
 */
export async function fleetAsync(withDisk = false): Promise<Map<string, FleetSim>> {
  const out = new Map<string, FleetSim>();
  if (!has("simslim")) return out;
  const r = await runAsync(withDisk ? ["simslim", "top", "--json"] : ["simslim", "list", "--booted", "--json"], 120_000);
  if (r.code !== 0) return out;
  const parsed = JSON.parse(r.stdout);
  for (const s of ((withDisk ? parsed.sims : parsed) ?? []) as any[]) {
    out.set(String(s.udid).toUpperCase(), {
      memMb: s.memory?.bytes ? s.memory.bytes / 1024 / 1024 : undefined,
      slimInfo: s.managedDisabled !== undefined ? `${s.managedDisabled}/${s.managedTotal} slim` : undefined,
      diskBytes: s.diskBytes ?? undefined,
    });
  }
  return out;
}

export interface Proc { pid: number; command: string; bytes: number; cpu: number }

/** The sim's processes by footprint, largest first (`simslim top <udid> --json`). */
export async function processesAsync(udid: string): Promise<Proc[]> {
  if (!has("simslim")) die("simslim not installed: brew install mobai-app/tap/simslim");
  const r = await runAsync(["simslim", "top", "--json", udid], 60_000);
  if (r.code !== 0) die(`simslim top ${udid}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  const procs = (JSON.parse(r.stdout).processes ?? []) as Proc[];
  return procs.sort((a, b) => b.bytes - a.bytes);
}

/** What `simslim disk-clean` could reclaim, per category, without deleting anything. */
export async function diskPlanAsync(udid: string): Promise<unknown> {
  if (!has("simslim")) die("simslim not installed: brew install mobai-app/tap/simslim");
  const r = await runAsync(["simslim", "disk-plan", "--json", udid], 120_000);
  if (r.code !== 0) die(`simslim disk-plan: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  return JSON.parse(r.stdout);
}

/**
 * Delete the chosen per-device data. simslim shuts the sim down to do it; --preserve-boot-state
 * boots it again afterwards, so for ~30 s the device is not in `simctl list` as booted.
 */
export async function diskCleanAsync(udid: string, categories: string[]): Promise<unknown> {
  if (!categories.length || categories.some((c) => !/^[a-z-]+$/.test(c))) die("pick at least one cleanup category", 2);
  const r = await runAsync(["simslim", "disk-clean", "--categories", categories.join(","),
    "--confirm", "--preserve-boot-state", "--json", udid], 600_000);
  if (r.code !== 0) die(`simslim disk-clean: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  return JSON.parse(r.stdout);
}

/** "170/170 slim" from `simslim list --booted`, or undefined. */
export function slimSummary(udid: string): string | undefined {
  if (!has("simslim")) return undefined;
  const line = run(["simslim", "list", "--booted"]).stdout.split("\n").find((l) => l.includes(udid));
  return line?.split("· ").pop()?.trim() ?? line?.match(/\d+\/\d+.*$/)?.[0];
}

export function shutdownSim(udid: string) {
  run(["xcrun", "simctl", "shutdown", udid], { timeoutMs: 60_000 });
}

/** One JPEG of the screen. ~1–2 s per call: good for a thumbnail, not a live view. */
export async function screenshotSim(udid: string, file: string): Promise<boolean> {
  const r = await runAsync(["xcrun", "simctl", "io", udid, "screenshot", "--type=jpeg", file], 20_000);
  return r.code === 0;
}

/** Opens the native Simulator.app window on a booted simulator (drop .app/.ipa to install, .apns to push). */
export function openWindow(udid: string) {
  const r = run(["open", "-a", "Simulator", "--args", "-CurrentDeviceUDID", udid]);
  if (r.code !== 0) die(`could not open Simulator.app for ${udid}: ${r.stderr.trim()}`);
}
