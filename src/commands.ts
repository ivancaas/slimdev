import { existsSync } from "node:fs";
import * as android from "./android";
import { claim, ClaimConflict, dropDeadClaims, durationText, heldByOther, liveClaim, reapNotice, release, releaseAllOf } from "./claims";
import { viewAll, type DeviceView } from "./devices";
import * as ios from "./ios";
import { isAlive, parseStarts, pidStart, sameOwner, type Owner } from "./owner";
import { forget, markUsed, readState, withState, type DeviceRecord, type State } from "./state";
import * as servesim from "./servesim";
import { busyIn, PS_ALL, splitPs } from "./devices";
import * as slim from "./slim";
import { ADB, ago, checkDisk, die, env, hostMemory, log, memVerdict, nowIso, run, runAsync } from "./util";

// ------------------------------------------------------------------ gc

/** What gc needs to know about the machine; the dashboard passes the snapshot it already took. */
export interface GcSnapshot {
  sims: Set<string>;
  emus: Map<string, { pid?: number; avd?: string; slimLaunch?: boolean; grpcPort?: number }>;
  /** false: listing emulators failed (`ps` timed out on a loaded host), so absence proves nothing. */
  emusKnown?: boolean;
  /** Ids a running process names right now; only read when the claimed-idle TTL is on. */
  busy?: Set<string>;
}

const takeSnapshot = (ps: { code: number; stdout: string }): GcSnapshot => ({
  sims: new Set(ios.bootedSims().map((s) => s.udid)),
  emus: new Map(android.listEmulators(ps.code === 0 ? ps.stdout : undefined).map((e) => [e.serial, e])),
  emusKnown: ps.code === 0,
});

/** Latest sign of use of a claimed device: a recorded use, the claim itself, or the boot. */
const lastSign = (s: State, id: string) => [s.lastUsed?.[id], s.claims[id]?.since, s.devices[id]?.startedAt]
  .map((t) => (t ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t)).reduce((a, b) => Math.max(a, b), 0);

/**
 * Claimed devices unused (no recorded use, no process naming them) for longer than `ttlMin`:
 * the ones a forgotten session still holds. Pure over the state, for tests and for ls/doctor.
 */
export function claimedIdle(s: State, ttlMin: number, busy: Set<string> = new Set(), now = Date.now()): string[] {
  if (!(ttlMin > 0)) return [];
  return Object.keys(s.claims).filter((id) => s.devices[id] && !s.devices[id].stopping
    && !s.devices[id].maintenance && !busy.has(id) && liveClaim(s, id) && now - lastSign(s, id) > ttlMin * 60_000);
}

/** Show (on stderr) and drop the reap notices for `me`: slimdev's own commands tell the owner too. */
export function tellReaped(me: Owner) {
  const s = readState();
  if (!Object.keys(s.reaped ?? {}).length) return;
  const n = reapNotice(s, me);
  if (!n) return;
  log(n.text);
  withState((st) => { for (const id of n.ids) if (st.reaped?.[id] && sameOwner(st.reaped[id].owner, me)) delete st.reaped[id]; });
}

/**
 * The state half of gc: drop dead claims, forget devices that are gone, prune stale bookkeeping,
 * and mark the devices to stop (returned). Fast and synchronous; stopping them is the caller's.
 */
export function gcPlan(snap: GcSnapshot, opts: { quiet?: boolean } = {}): { id: string; why: string }[] {
  const { sims, emus } = snap;
  const emusKnown = snap.emusKnown !== false;
  const out: { id: string; why: string }[] = [];
  return withState((s) => {
    for (const id of dropDeadClaims(s)) if (!opts.quiet) log(`released ${id}: its owner exited`);
    for (const [id, rec] of Object.entries(s.devices)) {
      // No emulator list to go by: keep every Android record rather than forget a running one.
      if (rec.platform === "android" && !emusKnown) continue;
      const young = Date.now() - Date.parse(rec.startedAt) < 6 * 60_000;
      let running = rec.platform === "ios" ? sims.has(id) : emus.has(id);
      // A serial is reused by whatever boots next on that port: only trust it if the qemu is ours.
      // A qemu pid that is not known yet (no pid in the snapshot) is no evidence either way.
      const pid = emus.get(id)?.pid;
      if (running && rec.platform === "android" && rec.qemuPid && pid && pid !== rec.qemuPid) running = false;
      if (rec.maintenance && Date.now() - Date.parse(rec.maintenance) > 15 * 60_000) delete rec.maintenance;
      if (!running && (!young || rec.stopFailed || rec.orphan) && !rec.maintenance) { forget(s, id); continue; }
      if (rec.stopping && Date.now() - Date.parse(rec.stopping) > 5 * 60_000) delete rec.stopping;
      // A stop that could not verify the device went away: try again, every gc, until it has.
      if (running && rec.stopFailed && !rec.stopping) {
        rec.stopping = nowIso();
        out.push({ id, why: `retrying a stop that did not finish (${ago(rec.stopFailed)} ago)` });
      }
    }
    // A slim qemu with slimdev's own flags and no record lost its record (a failed boot, a crash
    // between steps): take it back as an unclaimed managed device, so the idle TTL stops it
    // unless someone claims it. Never one another process is still setting up: that has a record.
    if (emusKnown) for (const [id, e] of emus) {
      if (s.devices[id] || !e.slimLaunch || !e.avd) continue;
      s.devices[id] = {
        id, platform: "android", name: e.avd, profile: android.profileOfAvd(e.avd), startedAt: nowIso(), orphan: nowIso(),
        ...(e.pid ? { qemuPid: e.pid } : {}), ...(e.grpcPort ? { grpcPort: e.grpcPort } : {}),
      };
      delete s.claims[id];
      s.idleSince[id] = nowIso();
      log(`adopted orphaned ${id} (${e.avd}${e.pid ? `, qemu ${e.pid}` : ""}): running with slimdev's flags but no record; stopped after ${env.idleTtlMin} min unclaimed`);
    }
    for (const id of Object.keys(s.lastUsed ?? {})) if (!s.devices[id] && !sims.has(id) && !emus.has(id)) delete s.lastUsed![id];
    for (const id of Object.keys(s.idleSince)) if (!s.devices[id] && !sims.has(id) && !emus.has(id)) delete s.idleSince[id];
    const cutoff = Date.now() - env.idleTtlMin * 60_000;
    for (const [id, rec] of Object.entries(s.devices)) {
      if (rec.stopping || rec.maintenance || liveClaim(s, id)) continue;
      const running = rec.platform === "ios" ? sims.has(id) : emus.has(id);
      const idle = s.idleSince[id] ?? rec.startedAt;
      if (running && Date.parse(idle) < cutoff) { rec.stopping = nowIso(); out.push({ id, why: `idle for more than ${env.idleTtlMin} min` }); }
    }
    // A claim nobody has used for SLIMDEV_CLAIMED_IDLE_TTL_MIN (a forgotten session) is released
    // and its device stopped; the owner is told on its next device command (reapNotice).
    // Never without the busy set: a device a running process names is in use, whatever lastUsed says.
    for (const id of snap.busy ? claimedIdle(s, env.claimedIdleTtlMin, snap.busy) : []) {
      const rec = s.devices[id];
      const running = rec.platform === "ios" ? sims.has(id) : emus.has(id);
      if (!running) continue;
      const owner = s.claims[id].owner;
      const reason = `stopped after ${durationText(env.claimedIdleTtlMin)} unused`;
      delete s.claims[id];
      rec.stopping = nowIso();
      (s.reaped ??= {})[id] = { id, owner, reason, at: nowIso(), platform: rec.platform };
      out.push({ id, why: `claimed by ${owner.label} but unused for more than ${env.claimedIdleTtlMin} min` });
    }
    // Notices nobody picked up: the owner exited, or a week went by.
    for (const [id, r] of Object.entries(s.reaped ?? {})) {
      if (!isAlive(r.owner) || Date.now() - Date.parse(r.at) > 7 * 86_400_000) delete s.reaped![id];
    }
    return out;
  });
}

/**
 * Housekeeping, run before every `up` (and by the dashboard, in-process, through gcPlan):
 * drop claims of exited agents, forget devices that are no longer running, and stop devices
 * slimdev started that have sat unclaimed longer than the idle TTL.
 */
export function gc(opts: { quiet?: boolean } = {}): string[] {
  const ps = run(android.PS_CMDS, { timeoutMs: 30_000 });
  const snap = takeSnapshot(ps);
  if (env.claimedIdleTtlMin > 0 && ps.code === 0) {
    snap.busy = busyIn(ps.stdout, [...snap.sims, ...snap.emus.keys()]);
  }
  const plan = gcPlan(snap, opts);
  for (const { id, why } of plan) {
    if (!opts.quiet) log(`stopping ${id}: ${why}`);
    stopAndForget(id);
  }
  return plan.map((p) => p.id);
}

/** Stop a device; true when it is verifiably gone. iOS: simctl shutdown is taken at its word. */
function stopDevice(id: string, rec: DeviceRecord | undefined): boolean {
  if (rec?.platform === "ios" || (!rec && !id.startsWith("emulator-"))) { ios.shutdownSim(id); return true; }
  return android.stopEmulator(id);
}

/**
 * Stop a device and forget it, but only once it is gone. A stop that cannot verify that (qemu
 * survived SIGKILL, `ps` timed out) keeps the record, unclaimed and marked stopFailed, so the
 * device stays visible and stoppable and the next gc retries. Forgetting it anyway is how an
 * emulator ended up running for hours as "unclaimed (not started by slimdev)".
 */
export function stopAndForget(id: string, stop: (id: string, rec: DeviceRecord | undefined) => boolean = stopDevice): boolean {
  const gone = stop(id, readState().devices[id]);
  withState((s) => {
    if (gone) return forget(s, id);
    const rec = s.devices[id];
    if (!rec) return;
    delete rec.stopping;
    delete s.claims[id];
    rec.stopFailed = nowIso();
    s.idleSince[id] ??= nowIso();
  });
  if (!gone) log(`${id}: could not confirm it stopped; kept its record so gc retries (or: slimdev down ${id})`);
  return gone;
}

// ------------------------------------------------------------------ up

/** Claim an idle, running device slimdev started with the same profile. */
function adopt(s: State, platform: "ios" | "android", profile: string, me: Owner, running: Set<string>): string | undefined {
  for (const rec of Object.values(s.devices)) {
    if (rec.platform !== platform || rec.profile !== profile || rec.stopping) continue;
    if (platform === "ios" && !ios.isWantedType(rec.deviceType)) continue;
    if (!running.has(rec.id) || liveClaim(s, rec.id)) continue;
    claim(s, rec.id, me);
    return rec.id;
  }
  return undefined;
}

/** Rough host footprint of one more device, for the memory precheck: measured idle (README) plus room to work. */
export const DEVICE_COST_MB = { ios: 1200, atd: 1600, gapis: 2800 } as const;

/**
 * Prechecks before booting the `nth` new device of this call (0-based): free disk, then host
 * memory for all `nth + 1` of them. Memory short: refuse (or only warn with --ignore-memory).
 */
function preBoot(nth: number, costMb: number, ignoreMemory?: boolean) {
  if (nth === 0) checkDisk();
  if (!env.memCheck) return;
  const v = memVerdict(hostMemory(), (nth + 1) * costMb);
  if (v.refuse && !ignoreMemory) die(v.refuse, 3);
  if (v.refuse || v.warn) log(`warning: ${v.refuse ?? v.warn}`);
}

export async function iosUp(opts: { push: boolean; count: number; fresh: boolean; waitReady?: boolean; window?: boolean; ignoreMemory?: boolean }, me: Owner): Promise<string[]> {
  gc();
  let newBoots = 0;
  const profile = opts.push ? "push" : "slim";
  const prefix = ios.iosPrefix(opts.push);
  const out: string[] = [];
  for (let i = 0; i < opts.count; i++) {
    const booted = new Set(ios.bootedSims().map((d) => d.udid));
    // Prechecks only when this round boots a device (adopting a booted idle one costs nothing).
    const st = readState();
    const willAdopt = !opts.fresh && Object.values(st.devices).some((r) => r.platform === "ios" && r.profile === profile
      && !r.stopping && booted.has(r.id) && !liveClaim(st, r.id));
    if (!willAdopt) preBoot(newBoots++, DEVICE_COST_MB.ios, opts.ignoreMemory);
    const pick = withState((s) => {
      if (!opts.fresh) {
        const id = adopt(s, "ios", profile, me, booted);
        if (id) return { udid: id, adopted: true, fresh: false };
      }
      // A shut-down slim sim nobody has reserved: reboot it rather than create one.
      const shut = ios.listSims().find((d) => d.state === "Shutdown" && ios.isSlimName(d.name, prefix)
        && ios.isWantedType(d.deviceType) && !liveClaim(s, d.udid) && !s.devices[d.udid]);
      let udid: string, fresh = false, name: string;
      const deviceType = shut?.deviceType ?? ios.wantedDeviceType();
      if (shut) { udid = shut.udid; name = shut.name; }
      else {
        const reserved = new Set(Object.values(s.devices).map((d) => d.name));
        name = ios.nextSimName(prefix, reserved);
        udid = ios.createSim(name);
        fresh = true;
      }
      s.devices[udid] = { id: udid, platform: "ios", name, profile, deviceType, startedAt: nowIso(), startedBy: me };
      claim(s, udid, me);
      return { udid, adopted: false, fresh };
    });
    if (pick.adopted) log(`reusing idle ${pick.udid} (booted, unclaimed)`);
    else {
      log(`booting ${pick.udid}${pick.fresh ? " (new device)" : ""}`);
      try { await ios.bootSlim(pick.udid, opts.push, pick.fresh); }
      catch (e) { withState((s) => forget(s, pick.udid)); throw e; }
    }
    if (opts.waitReady) await ios.waitReady(pick.udid);
    if (opts.window) ios.openWindow(pick.udid);
    process.stdout.write(pick.udid + "\n");
    out.push(pick.udid);
  }
  return out;
}

export interface AndroidUpOpts {
  webview: boolean; window: boolean; count: number; fresh: boolean; waitReady?: boolean;
  /** -cores 2 -vsync-rate 30 (--low-cpu). */
  lowCpu?: boolean;
  /** Boot from the golden snapshot (--snapshot); falls back to a cold boot when there is none. */
  snapshot?: boolean;
  /** Skip the post-boot guest settings (--no-tweaks). */
  noTweaks?: boolean;
  ignoreMemory?: boolean;
  /** false: boot without -lowram (--no-lowram). */
  lowRam?: boolean;
  /** Keep every app enabled on google_apis (--no-debloat). */
  noDebloat?: boolean;
}

export async function androidUp(opts: AndroidUpOpts, me: Owner): Promise<string[]> {
  android.requireAppleSilicon();
  gc();
  const prof = android.avdFor(opts.webview);
  const { avd, profile } = prof;
  const out: string[] = [];
  const booting: string[] = [];
  let snapshot = !!opts.snapshot;
  for (let i = 0; i < opts.count; i++) {
    const running = new Set(android.adbSerials());
    const adopted = opts.fresh || opts.window ? undefined : withState((s) => adopt(s, "android", profile, me, running));
    if (adopted) {
      log(`reusing idle ${adopted} (booted, unclaimed)`);
      if (opts.waitReady) await android.waitReady(adopted);
      process.stdout.write(adopted + "\n");
      out.push(adopted);
      continue;
    }
    preBoot(booting.length, profile === "gapis" ? DEVICE_COST_MB.gapis : DEVICE_COST_MB.atd, opts.ignoreMemory);
    android.ensureAvd(prof);
    if (snapshot && !android.avdInfo(avd)?.snapshot) {
      log(`${avd} has no golden snapshot yet (\`slimdev android bake${opts.webview ? " --webview" : ""}\` makes one): cold boot`);
      snapshot = false;
    }
    const { serial, grpcPort, port } = withState((s) => {
      const reserved = new Set(Object.keys(s.devices).filter((id) => id.startsWith("emulator-")).map((id) => Number(id.slice(9))));
      const p = android.freePorts(reserved);
      const serial = `emulator-${p.port}`;
      s.devices[serial] = { id: serial, platform: "android", name: avd, profile, startedAt: nowIso(), startedBy: me, grpcPort: p.grpcPort };
      claim(s, serial, me);
      return { serial, ...p };
    });
    log(`booting ${avd} as ${serial} (gRPC ${grpcPort}${snapshot ? ", from snapshot" : ""})`);
    // A failed launch can still leave qemu running (adb never saw it on a loaded host): stop it
    // before the record goes, or it runs on with nobody tracking it.
    try { await android.launch(avd, port, grpcPort, { window: opts.window, lowCpu: opts.lowCpu, snapshot, lowRam: opts.lowRam, ramMb: prof.ramMb }); }
    catch (e) { log(`stopping ${serial}`); stopAndForget(serial); throw e; }
    // Record the qemu now, not only after the boot: gc can then tell it from a reused port.
    const qpid = android.qemuPidForPort(port);
    if (qpid) withState((s) => { const r = s.devices[serial]; if (r && !r.qemuPid) { r.qemuPid = qpid; r.qemuStart = pidStart(qpid); } });
    booting.push(serial);
  }
  for (const serial of booting) {
    // A boot that never completes must not leave a claimed emulator behind.
    try { await android.waitBooted(serial); }
    catch (e) { log(`stopping ${serial}`); stopAndForget(serial); throw e; }
    // A snapshot already carries the settings and disabled apps of its bake: only trim.
    const tweaks = env.androidTweaks && !opts.noTweaks;
    const debloat = profile === "gapis" && env.androidDebloat && !opts.noDebloat;
    if (tweaks) {
      if (snapshot) await runAsync([ADB, "-s", serial, "shell", slim.trimScript()], 60_000);
      else await slim.slimGuest(serial, { avd, nonAtd: profile === "gapis", debloat, record: false });
    }
    // A bake writes its settings and disabled apps into the AVD's data, which every cold boot starts
    // from: undo them on this (read-only) instance when the caller asked for a stock guest.
    const rec = !snapshot ? slim.readRecord(avd) : undefined;
    if (rec && !tweaks) await runAsync([ADB, "-s", serial, "shell", slim.restoreScript(rec.settings)], 60_000);
    if (rec && profile === "gapis" && !debloat) await slim.reenable(serial, rec.disabled);
    if (opts.waitReady) await android.waitReady(serial);
    const pid = android.qemuPidForPort(Number(serial.slice(9)));
    withState((s) => {
      const rec = s.devices[serial];
      if (rec && pid) { rec.qemuPid = pid; rec.qemuStart = pidStart(pid); }
    });
    log(`${serial} booted`);
    process.stdout.write(serial + "\n");
    out.push(serial);
  }
  return out;
}

/**
 * The golden snapshot: cold-boot the slim AVD once as a writable instance, apply the guest
 * settings, let it settle, save it as `slimdev_clean` and stop it. `android up --snapshot` then
 * loads it (still -read-only, so instances keep sharing the AVD) in seconds instead of a cold boot.
 * Needs the AVD to itself: refused while any instance of it runs.
 */
export async function bakeCmd(opts: { webview: boolean; noDebloat?: boolean; wipe?: boolean }, me: Owner) {
  android.requireAppleSilicon();
  const prof = android.avdFor(opts.webview);
  const { avd, profile } = prof;
  if (android.avdInUse(avd)) die(`${avd} is running: stop its instances first (slimdev ls, slimdev down) — a bake needs the AVD to itself`, 2);
  checkDisk();
  android.ensureAvd(prof);
  const { serial, grpcPort, port } = withState((s) => {
    const reserved = new Set(Object.keys(s.devices).filter((id) => id.startsWith("emulator-")).map((id) => Number(id.slice(9))));
    const p = android.freePorts(reserved);
    const serial = `emulator-${p.port}`;
    s.devices[serial] = { id: serial, platform: "android", name: avd, profile, startedAt: nowIso(), startedBy: me, grpcPort: p.grpcPort, stopping: nowIso() };
    claim(s, serial, me);
    return { serial, ...p };
  });
  try {
    log(`baking ${avd} as ${serial}: cold boot, guest settings, snapshot (~1–2 min)`);
    if (opts.wipe) slim.dropRecord(avd); // stock data again: the old originals no longer apply
    await android.launch(avd, port, grpcPort, { bake: true, wipe: opts.wipe, ramMb: prof.ramMb });
    await android.waitBooted(serial);
    await android.waitReady(serial);
    // Writable: the settings and disabled apps stay in the AVD's data, so they are recorded for unslim.
    const off = await slim.slimGuest(serial, { avd, nonAtd: profile === "gapis", debloat: profile === "gapis" && env.androidDebloat && !opts.noDebloat, record: true });
    await new Promise((r) => setTimeout(r, 10_000)); // let boot-time jobs finish before freezing the state
    if (!(await slim.guestHealthy(serial))) die(`${serial}: the guest is not healthy (system_server restarting or pm not answering): no snapshot saved`);
    await runAsync([ADB, "-s", serial, "shell", slim.trimScript()], 60_000);
    // Zeroed free memory is skipped on load: a boot from the snapshot then costs the host what a cold boot does.
    await runAsync([ADB, "-s", serial, "shell", slim.zeroFreeScript()], 120_000);
    await android.saveSnapshot(serial);
    if (off.length) log(`${avd}: the snapshot has ${off.length} apps disabled (\`slimdev android unslim\` lists how to undo)`);
    log(`${avd}: saved snapshot ${android.SNAPSHOT}; boot from it with \`slimdev android up --snapshot${opts.webview ? " --webview" : ""}\``);
  } finally {
    const t0 = Date.now();
    // A guest power-off ends qemu cleanly in a few seconds; `emu kill` on this writable instance
    // hangs until SIGKILL. stopEmulator stays the fallback (and the path when the boot failed).
    if (!(await android.powerOff(serial))) android.stopEmulator(serial);
    log(`${serial} stopped in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    withState((s) => forget(s, serial));
  }
}

/** The emulator `target` names, refused when another session holds it; an unclaimed one becomes yours. */
function heldEmulator(target: string, me: Owner): { id: string; avd: string } {
  const id = resolveId(target);
  if (!id.startsWith("emulator-")) die(`${id} is not an Android emulator`, 2);
  const emu = android.listEmulators().find((e) => e.serial === id) ?? die(`${id} is not running`, 2);
  if (!emu.adb) die(`${id} is not reachable over adb`, 2);
  withState((s) => {
    const other = heldByOther(s, id, me);
    if (other) throw new ClaimConflict(id, other);
    if (!liveClaim(s, id)) claim(s, id, me);
    markUsed(s, id);
  });
  return { id, avd: emu.avd };
}

const isAtdTag = (tag?: string) => !!tag && /atd/.test(tag);

/**
 * Slim an emulator slimdev did not boot (Android Studio, a CI script): guest settings, apps off on
 * google_apis images, memory trim. Changes nothing in its config.ini, and records the original
 * settings and the disabled apps per AVD for `android unslim`.
 */
export async function slimCmd(target: string, me: Owner, opts: { noDebloat?: boolean } = {}) {
  const { id, avd } = heldEmulator(target, me);
  const tag = android.avdInfo(avd)?.tag;
  const nonAtd = !isAtdTag(tag);
  await android.waitBooted(id, 60_000);
  const off = await slim.slimGuest(id, { avd, nonAtd, debloat: nonAtd && !opts.noDebloat, record: true });
  log(`${id} (${avd}) slimmed: guest settings${off.length ? `, ${off.length} apps disabled` : ""}, memory trimmed; undo with slimdev android unslim ${id}`);
}

/**
 * Undo slimming. A running emulator (`emulator-…`): its recorded settings come back and its
 * disabled apps are enabled again, then its AVD's config.ini is restored. An AVD name: only the
 * config.ini (guest changes need the emulator running).
 */
export async function unslimCmd(target: string, me: Owner) {
  const running = /^emulator-\d+$/.test(target) || viewAll(readState()).some((v) => v.platform === "android" && v.id === target);
  let avd = target;
  if (running) {
    const h = heldEmulator(target, me);
    avd = h.avd;
    const rec = slim.readRecord(avd);
    if (rec) {
      await slim.unslimGuest(h.id, rec);
      slim.dropRecord(avd);
      log(`${h.id}: ${Object.keys(rec.settings).length} settings restored, ${rec.disabled.length} apps enabled again`);
    } else log(`${h.id}: no slim record for ${avd}: guest left as it is`);
  } else if (!existsSync(android.avdDir(avd))) die(`no running emulator or AVD named ${target}`, 2);
  else {
    const rec = slim.readRecord(avd);
    if (rec) log(`${avd}: guest changes (${Object.keys(rec.settings).length} settings, ${rec.disabled.length} apps) stay in its data until you boot it and run slimdev android unslim <id>`);
  }
  if (android.avdInUse(avd) && !running) log(`${avd} is running: the config change applies at its next boot`);
  log(slim.restoreConfig(android.avdDir(avd)) ? `${avd}: config.ini restored from config.ini.bak` : `${avd}: no config.ini.bak, config left as it is`);
  if (android.avdInfo(avd)?.snapshot) log(`${avd}: its golden snapshot ${android.SNAPSHOT} still holds the slimmed guest (android bake again, or delete ${android.avdDir(avd)}/snapshots/${android.SNAPSHOT})`);
  if (android.SLIM_AVDS.includes(avd)) log(`${avd} is slimdev's own AVD: the next slimdev android up applies the slim settings again`);
}

/** Shows the native window of a device you hold. Android windows exist only from boot. */
export function windowCmd(target: string, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "ios") { ios.openWindow(d.id); return; }
  if (android.hasWindow(d.id)) { log(`${d.id} already has its window`); return; }
  die(`${d.id} was booted headless and an emulator cannot grow a window later: slimdev down ${d.id} && slimdev android up --window`);
}

// ------------------------------------------------------------------ claim / release / down

function resolveId(target: string): string {
  const views = viewAll(readState());
  const hit = views.find((v) => v.id.toUpperCase() === target.toUpperCase()) ?? views.find((v) => v.name === target);
  if (hit) return hit.id;
  if (/^emulator-\d+$/.test(target)) return target;
  if (/^[0-9A-F-]{36}$/i.test(target)) return target.toUpperCase();
  return die(`no booted device matches "${target}" (see slimdev ls)`, 2);
}

/** SessionEnd: stop the devices `me` started among `ids`, unless someone else holds them now. */
export function stopStartedBy(me: Owner, ids: string[]) {
  const stop = withState((s) => {
    const pick = ids.filter((id) => s.devices[id]?.startedBy && sameOwner(s.devices[id].startedBy!, me) && !liveClaim(s, id));
    for (const id of pick) s.devices[id].stopping = nowIso();
    return pick;
  });
  for (const id of stop) stopAndForget(id);
}

export function claimCmd(target: string, me: Owner, force: boolean, note?: string) {
  const id = resolveId(target);
  const c = withState((s) => claim(s, id, me, { force, note }));
  log(`${id} claimed by ${c.owner.label}`);
  process.stdout.write(id + "\n");
}

export function releaseCmd(target: string, me: Owner, force: boolean) {
  if (target === "all" || target === "mine") {
    const ids = withState((s) => releaseAllOf(s, me));
    log(ids.length ? `released ${ids.join(", ")}` : "you hold no claims");
    return;
  }
  const id = resolveId(target);
  const done = withState((s) => release(s, id, me, { force }));
  log(done ? `released ${id}` : `${id} was not claimed`);
}

/**
 * Stop devices. `mine` (the default for agents): devices you hold. `all` (the default at a
 * terminal): every device slimdev started that no live agent holds. A device slimdev did not
 * start is stopped only by name, by a human, with --force.
 */
export function downCmd(target: string | undefined, me: Owner, force: boolean) {
  const t = target ?? (me.kind === "human" ? "all" : "mine");
  const human = force && me.kind === "human";
  const ids = withState((s) => {
    let pick: string[];
    if (t === "mine") pick = Object.keys(s.devices).filter((id) => { const c = liveClaim(s, id); return c && sameOwner(c.owner, me); });
    else if (t === "all") pick = Object.keys(s.devices).filter((id) => !heldByOther(s, id, me));
    else {
      const id = resolveId(t);
      if (!s.devices[id] && !human) die(`${id} was not started by slimdev; leaving it alone (at a terminal: slimdev down ${id} --force)`, 2);
      const other = heldByOther(s, id, me);
      if (other && !human) throw new ClaimConflict(id, other);
      pick = [id];
    }
    for (const id of pick) if (s.devices[id]) s.devices[id].stopping = nowIso();
    return pick;
  });
  if (!ids.length) log(t === "mine" ? "you hold no devices" : "nothing to stop");
  for (const id of ids) { log(`stopping ${id}`); stopAndForget(id); }
}

/**
 * Bring a device slimdev did not start under its management, so the idle TTL reaps it like one of
 * its own. Only the user may do this: it puts a device someone booted by hand on a timer.
 */
export function adoptCmd(target: string, me: Owner) {
  if (me.kind !== "human") die("only the user can adopt a device slimdev did not start (run it at a terminal)", 2);
  const id = resolveId(target);
  const v = viewAll(readState()).find((d) => d.id === id) ?? die(`${id} is not booted`, 2);
  withState((s) => {
    if (s.devices[id]) die(`${id} is already managed by slimdev`, 2);
    s.devices[id] = {
      id, platform: v.platform, name: v.name, profile: v.profile, startedAt: nowIso(), startedBy: me,
      ...(v.pid ? { qemuPid: v.pid, qemuStart: pidStart(v.pid) } : {}),
      ...(v.grpcPort ? { grpcPort: v.grpcPort } : {}),
    };
    if (!liveClaim(s, id)) s.idleSince[id] = nowIso();
  });
  log(`${id} adopted: stopped after ${env.idleTtlMin} min unclaimed`);
}

// ------------------------------------------------------------------ ls / whoami

function ownerCell(v: DeviceView, me: Owner): string {
  if (v.claim) return (sameOwner(v.claim.owner, me) ? "YOU · " : "") + `${v.claim.owner.label} (${ago(v.claim.since)})`;
  if (v.stopping) return "stopping";
  if (v.managed) return `idle ${ago(v.idleSince ?? v.startedAt)}`;
  if (v.slimLaunch) return "unclaimed (slimdev lost its record; the next gc takes it back)";
  return v.slim ? "unclaimed (not started by slimdev)" : "unclaimed";
}

const isInactive = (v: DeviceView) => !v.busy && !!v.lastUsed && Date.now() - Date.parse(v.lastUsed) > env.inactiveMin * 60_000;

function activityCell(v: DeviceView): string {
  if (v.busy) return "in use now";
  if (!v.lastUsed) return "";
  return `${isInactive(v) ? "INACTIVE · " : ""}last used ${ago(v.lastUsed)} ago`;
}

/** Booted, not started by slimdev, nobody holds it, and unused past the idle TTL: memory nobody reclaims. */
export const isStrayIdle = (v: DeviceView) => !v.managed && !v.claim && !v.busy
  && !!v.lastUsed && Date.now() - Date.parse(v.lastUsed) > env.idleTtlMin * 60_000;

export function lsCmd(me: Owner, json: boolean, info = !json, mine = false) {
  const { cmds, starts } = splitPs(run(PS_ALL).stdout);
  const all = viewAll(readState(), { withSlimInfo: info, cmds, starts });
  const views = mine ? all.filter((v) => v.claim && sameOwner(v.claim.owner, me)) : all;
  if (json) { process.stdout.write(JSON.stringify(views, null, 2) + "\n"); return; }
  if (!views.length) { process.stdout.write(mine ? "you hold no devices\n" : "no booted simulators or emulators\n"); return; }
  const rows = views.map((v) => [v.platform === "ios" ? "iOS" : "Android", v.name, v.id, v.slimInfo ?? v.profile, ownerCell(v, me), activityCell(v)]);
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) process.stdout.write(r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd() + "\n");
  const stray = views.filter(isStrayIdle);
  if (stray.length) {
    log(`\n${stray.map((v) => v.id).join(", ")}: not started by slimdev and idle over ${env.idleTtlMin} min, so never reaped.`);
    log(me.kind === "human"
      ? `  slimdev adopt <id> puts it on the idle timer; slimdev down <id> --force stops it now.`
      : `  Not yours to stop: tell the user (they can run slimdev adopt <id> or slimdev down <id> --force).`);
  }
}

export function whoamiCmd(me: Owner) {
  const s = readState();
  const mine = Object.entries(s.claims).filter(([id, c]) => sameOwner(c.owner, me) && isAlive(c.owner)).map(([id]) => id);
  process.stdout.write(`${me.label}\nkey ${me.key}\nholding: ${mine.join(", ") || "nothing"}\n`);
}

// ------------------------------------------------------------------ measure

export async function measureAll(): Promise<Map<string, number | undefined>> {
  const views = viewAll(readState());
  const out = new Map<string, number | undefined>();
  // Every sim in one `simslim top` call; each emulator is one `footprint` of its qemu.
  const fleet = views.some((v) => v.platform === "ios") ? await ios.fleetAsync() : new Map();
  await Promise.all(views.map(async (v) => {
    out.set(v.id, v.platform === "ios" ? fleet.get(v.id.toUpperCase())?.memMb : v.pid ? await android.footprintMb(v.pid) : undefined);
  }));
  return out;
}

/**
 * Host footprint per device (what it costs the Mac), plus for emulators the guest's own view
 * (/proc/meminfo) and the RAM it was configured with and actually given.
 */
export async function measureCmd(json = false) {
  const views = viewAll(readState());
  const [mem, guests] = await Promise.all([
    measureAll(),
    Promise.all(views.map(async (v) => [v.id, v.platform === "android" && v.adb !== false ? await android.guestMeminfo(v.id) : undefined] as const)),
  ]);
  const guest = new Map(guests);
  const rows = views.map((v) => ({
    id: v.id, platform: v.platform, name: v.name, profile: v.profile,
    hostMb: mem.get(v.id) === undefined ? undefined : Math.round(mem.get(v.id)!),
    ...(v.platform === "android" ? { ramMb: v.ramMb, guestRamMb: v.guestRamMb ?? v.ramMb, guest: guest.get(v.id) } : {}),
  }));
  if (json) {
    const total = rows.reduce((n, r) => n + (r.hostMb ?? 0), 0);
    process.stdout.write(JSON.stringify({ totalHostMb: total, devices: rows }, null, 2) + "\n");
    return;
  }
  for (const r of rows) {
    const g = "guest" in r && r.guest ? `  guest ${r.guest.totalMb ?? "?"} MB, ${r.guest.availableMb ?? "?"} MB available` : "";
    process.stdout.write(`${r.name.padEnd(20)} ${r.id.padEnd(38)} ${r.hostMb ? `${(r.hostMb / 1024).toFixed(2)} GB` : "?"}${g}\n`);
  }
}

// ------------------------------------------------------------------ input: tap / swipe / type / button / shot

/**
 * The device an input command may act on: refused if another live session holds it; an
 * unclaimed device slimdev started becomes yours, exactly as the hook attributes it.
 */
function usable(target: string, me: Owner): { id: string; platform: "ios" | "android" } {
  const id = resolveId(target);
  withState((s) => {
    const other = heldByOther(s, id, me);
    if (other) throw new ClaimConflict(id, other);
    const rec = s.devices[id];
    if (rec && !rec.stopping && !liveClaim(s, id)) claim(s, id, me);
    markUsed(s, id);
  });
  return { id, platform: id.startsWith("emulator-") ? "android" : "ios" };
}

/** Android takes 0..1 (scaled to the screen) or pixels (anything above 1). */
async function androidPx(id: string, x: number, y: number): Promise<[number, number]> {
  if (x > 1 || y > 1) return [Math.round(x), Math.round(y)];
  const size = (await android.screenSize(id)) ?? die(`cannot read the screen size of ${id}`);
  return [Math.round(x * size.w), Math.round(y * size.h)];
}

const checkNorm = (...v: number[]) => { if (v.some((n) => !(n >= 0 && n <= 1))) die("iOS coordinates are normalized: 0..1", 2); };

async function adbShell(id: string, ...args: string[]) {
  const r = await runAsync([ADB, "-s", id, "shell", ...args], 30_000);
  if (r.code !== 0) die(`adb shell ${args.join(" ")}: ${r.stderr.trim()}`);
}

export async function tapCmd(target: string, x: number, y: number, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "android") {
    const [px, py] = await androidPx(d.id, x, y);
    return adbShell(d.id, "input", "tap", String(px), String(py));
  }
  checkNorm(x, y);
  await servesim.sendAll(d.id, [servesim.touchPacket("begin", x, y), servesim.touchPacket("end", x, y)], 40);
}

export async function swipeCmd(target: string, x1: number, y1: number, x2: number, y2: number, ms: number, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "android") {
    const [a, b] = await androidPx(d.id, x1, y1), [c, e] = await androidPx(d.id, x2, y2);
    return adbShell(d.id, "input", "swipe", String(a), String(b), String(c), String(e), String(ms));
  }
  checkNorm(x1, y1, x2, y2);
  await servesim.sendAll(d.id, servesim.swipePackets(x1, y1, x2, y2, ms));
}

export async function typeCmd(target: string, text: string, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "android") {
    return adbShell(d.id, "input", "text", android.inputTextArg(text));
  }
  await servesim.typeText(d.id, text);
}

const IOS_BUTTONS = ["home", "lock", "siri"];

export async function buttonCmd(target: string, name: string, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "android") {
    const code = android.ANDROID_BUTTONS[name] ?? die(`Android buttons: ${Object.keys(android.ANDROID_BUTTONS).join(", ")}`, 2);
    return adbShell(d.id, "input", "keyevent", code);
  }
  if (!IOS_BUTTONS.includes(name)) die(`iOS buttons: ${IOS_BUTTONS.join(", ")}`, 2);
  await servesim.sendAll(d.id, [servesim.buttonPacket(name)]);
}

export async function shotCmd(target: string, file: string, me: Owner) {
  const d = usable(target, me);
  if (d.platform === "android") {
    if (android.listEmulators().find((e) => e.serial === d.id)?.avd === android.ATD_AVD) {
      die(`${d.id} runs the google_atd image, which draws no frames: the screenshot would be black. Boot one with \`slimdev android up --webview\`.`, 2);
    }
    const p = Bun.spawn([ADB, "-s", d.id, "exec-out", "screencap", "-p"], { stdout: Bun.file(file), stderr: "pipe" });
    if ((await p.exited) !== 0) die(`screencap failed on ${d.id}`);
  } else {
    const r = await runAsync(["xcrun", "simctl", "io", d.id, "screenshot", file], 30_000);
    if (r.code !== 0) die(`simctl screenshot failed: ${r.stderr.trim()}`);
  }
  process.stdout.write(file + "\n");
}

export type { DeviceRecord };
