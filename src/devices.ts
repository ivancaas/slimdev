// One view over every booted device on the machine — slim or not, ours or not — joined with
// what the state file knows about it.
import { avdInfo, effectiveRamOf, listEmulators, listEmulatorsAsync, profileOfAvd, type Emu } from "./android";
import { liveClaim } from "./claims";
import { bootedSims, bootedSimsAsync, slimSummary, type Sim } from "./ios";
import { aliveIn, isAlive, type Owner } from "./owner";
import { runAsync } from "./util";
import type { Claim, Platform, State } from "./state";

export interface DeviceView {
  id: string;
  platform: Platform;
  name: string;
  os: string;
  /** slim | push | atd | gapis | stock | unknown */
  profile: string;
  /** Named slim-*: one of ours by convention, whoever booted it. */
  slim: boolean;
  /** Started (or adopted) by slimdev and tracked in its state. */
  managed: boolean;
  startedBy?: Owner;
  startedByAlive?: boolean;
  startedAt?: string;
  claim?: Claim;
  idleSince?: string;
  /** A process on this Mac names the device right now (`adb -s`, `maestro --device`, `xcodebuild`, …). */
  busy: boolean;
  /** Latest sign of use: busy now, a recorded use, a claim or release, or the boot. */
  lastUsed?: string;
  /** Android: false when only the qemu process is left and adb cannot reach it. */
  adb?: boolean;
  stopping?: boolean;
  pid?: number;
  grpcPort?: number;
  grpcToken?: boolean;
  headless?: boolean;
  slimInfo?: string;
  /** Why the screen cannot be shown live, if it cannot. */
  displayNote?: string;
  /** Android: guest RAM configured in the AVD (hw.ramSize). */
  ramMb?: number;
  /** Android: guest RAM the emulator actually gave it, when its log says it raised the configured one. */
  guestRamMb?: number;
  /** Android: the system image (image.sysdir.1). */
  image?: string;
  /** Android: its qemu runs with slimdev's own launch flags (a record-less one is an orphan gc takes back). */
  slimLaunch?: boolean;
}

/**
 * One `ps -axo pid=,lstart=,command=` split into what two calls used to return: "pid command"
 * lines (for busy detection) and pid → lstart (for boot times and owner liveness). lstart is
 * fixed-format ("Mon Nov  3 09:12:33 2026"), so it is matched, not split on spaces.
 */
export function splitPs(out: string): { cmds: string; starts: Map<number, string> } {
  const cmds: string[] = [];
  const starts = new Map<number, string>();
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/);
    if (!m) continue;
    starts.set(+m[1], m[2]);
    cmds.push(`${m[1]} ${m[3]}`);
  }
  return { cmds: cmds.join("\n"), starts };
}

export const PS_ALL = ["ps", "-axo", "pid=,lstart=,command="];

interface ViewOpts {
  sims?: Sim[];
  emus?: Emu[];
  withSlimInfo?: boolean;
  /** Precomputed slim summaries by udid (the dashboard caches them: they change only on boot). */
  slimInfo?: Map<string, string>;
  alive?: (o: Owner) => boolean;
  /** `ps -axo pid=,command=` output: marks devices a running process names as busy. */
  cmds?: string;
  /** pid → `ps` lstart, for boot times. */
  starts?: Map<number, string>;
}

/** Processes that name a device without using it: the device itself, its helpers, slimdev. */
const NOT_USE = /qemu-system|\bslimdev\b|serve-sim|simslim|launchd_sim|\/CoreSimulator\/Devices\/|Simulator\.app|fork-server/;

export function busyIn(cmds: string, ids: string[]): Set<string> {
  const lines = cmds.split("\n").filter((l) => !NOT_USE.test(l));
  const out = new Set<string>();
  for (const id of ids) {
    const re = new RegExp(`(?<![\\w-])${id.replace(/-/g, "\\-")}(?![\\w-])`, "i");
    if (lines.some((l) => re.test(l))) out.add(id);
  }
  return out;
}

/** udid → pid of the simulator's launchd_sim, whose start is the boot time. */
function simLaunchdPids(cmds: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of cmds.split("\n")) {
    const m = line.match(/^\s*(\d+)\s.*launchd_sim.*\/Devices\/([0-9A-F-]{36})\//i);
    if (m) out.set(m[2].toUpperCase(), +m[1]);
  }
  return out;
}

const latest = (...isos: (string | undefined)[]): string | undefined =>
  isos.filter((t): t is string => !!t && !Number.isNaN(Date.parse(t))).sort((a, b) => Date.parse(b) - Date.parse(a))[0];

const toIso = (lstart: string | undefined) => {
  const t = lstart ? Date.parse(lstart) : NaN;
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

export function viewAll(s: State, opts: ViewOpts = {}): DeviceView[] {
  const sims = opts.sims ?? bootedSims();
  const emus = opts.emus ?? listEmulators();
  const alive = opts.alive ?? isAlive;
  const busy = opts.cmds ? busyIn(opts.cmds, [...sims.map((d) => d.udid), ...emus.map((e) => e.serial)]) : new Set<string>();
  const launchd = opts.cmds ? simLaunchdPids(opts.cmds) : new Map<string, number>();
  const bootedAt = (pid: number | undefined) => pid && opts.starts ? toIso(opts.starts.get(pid)) : undefined;
  const now = new Date().toISOString();
  const activity = (id: string, bootIso?: string) => {
    const c = s.claims[id], rec = s.devices[id];
    return {
      busy: busy.has(id),
      lastUsed: busy.has(id) ? now : latest(s.lastUsed?.[id], c?.since, s.idleSince[id], rec?.startedAt, bootIso),
    };
  };
  const info = (udid: string) => opts.slimInfo ? opts.slimInfo.get(udid.toUpperCase()) || undefined : opts.withSlimInfo ? slimSummary(udid) : undefined;
  const out: DeviceView[] = [];
  const avds = new Map<string, ReturnType<typeof avdInfo>>();
  const avdOf = (name: string) => { if (!avds.has(name)) avds.set(name, avdInfo(name)); return avds.get(name); };
  for (const sim of sims) {
    const rec = s.devices[sim.udid];
    const slim = sim.name.startsWith("slim-");
    out.push({
      id: sim.udid, platform: "ios", name: sim.name, os: sim.runtime,
      profile: rec?.profile && rec.profile !== "unknown" ? rec.profile : slim ? (sim.name.includes("-push-") ? "push" : "slim") : "stock",
      slim, managed: !!rec,
      startedBy: rec?.startedBy, startedByAlive: rec?.startedBy ? alive(rec.startedBy) : undefined,
      startedAt: rec?.startedAt, claim: liveClaim(s, sim.udid, alive), idleSince: s.idleSince[sim.udid],
      ...activity(sim.udid, bootedAt(launchd.get(sim.udid.toUpperCase()))),
      stopping: !!rec?.stopping,
      slimInfo: slim ? info(sim.udid) : undefined,
    });
  }
  for (const e of emus) {
    const rec = s.devices[e.serial];
    const profile = profileOfAvd(e.avd);
    out.push({
      id: e.serial, platform: "android", name: e.avd, os: "Android",
      profile, slim: e.avd.startsWith("slim-"), managed: !!rec,
      startedBy: rec?.startedBy, startedByAlive: rec?.startedBy ? alive(rec.startedBy) : undefined,
      startedAt: rec?.startedAt, claim: liveClaim(s, e.serial, alive), idleSince: s.idleSince[e.serial],
      ...activity(e.serial, bootedAt(e.pid)), adb: e.adb,
      stopping: !!rec?.stopping,
      pid: e.pid, grpcPort: e.grpcPort, grpcToken: e.grpcToken, headless: e.headless, slimLaunch: e.slimLaunch,
      ramMb: avdOf(e.avd)?.ramMb, guestRamMb: effectiveRamOf(e.serial), image: avdOf(e.avd)?.image,
      displayNote: !e.adb
        ? "adb cannot reach this emulator (adb restarted, or it went offline): only its qemu process is left. Stop kills it."
        : profile === "atd"
        ? "The ATD image draws no frames: screenshots and the live view are black. Boot with --webview for a picture."
        : !e.grpcPort ? "Started without -grpc: showing adb screenshots instead of a live stream." : undefined,
    });
  }
  return out;
}

/**
 * viewAll without blocking, for the dashboard: four subprocesses in parallel (simctl, adb, and
 * one `ps` each for commands and start times) instead of a dozen in sequence. Slim summaries
 * come from `slimCache`, which the dashboard fills from its `simslim top` sweep.
 */
export async function viewAllAsync(s: State, slimCache: Map<string, string>): Promise<DeviceView[]> {
  const [sims, { cmds, starts }] = await Promise.all([
    bootedSimsAsync(),
    runAsync(PS_ALL).then((r) => splitPs(r.stdout)),
  ]);
  const emus = await listEmulatorsAsync(cmds);
  const booted = new Set(sims.map((d) => d.udid.toUpperCase()));
  for (const udid of slimCache.keys()) if (!booted.has(udid)) slimCache.delete(udid); // re-read after a reboot
  return viewAll(s, { sims, emus, slimInfo: slimCache, alive: aliveIn(starts), cmds, starts });
}
