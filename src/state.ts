// The one state file: which devices slimdev started, and who holds each claim.
// Every write goes through withState(), which holds a lock directory so parallel agents
// cannot both claim the same device.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Owner } from "./owner";
import { CACHE_DIR, die, nowIso } from "./util";

export type Platform = "ios" | "android";

export interface DeviceRecord {
  id: string;
  platform: Platform;
  name: string;
  /** ios: slim | push. android: atd | gapis. */
  profile: string;
  startedAt: string;
  startedBy?: Owner;
  qemuPid?: number;
  qemuStart?: string;
  grpcPort?: number;
  /** iOS: the simulator device type identifier. */
  deviceType?: string;
  /** Set while gc or `down` is stopping it, so nobody adopts a device on its way out. */
  stopping?: string;
  /** Set while the device is shut down on purpose (a disk clean): gc must not forget or reap it. */
  maintenance?: string;
  /** A stop that could not verify the device was gone: the record stays and gc retries the stop. */
  stopFailed?: string;
  /** gc found this slim qemu running with no record (its record was lost) and took it back, unclaimed. */
  orphan?: string;
}

export interface Claim { owner: Owner; since: string; note?: string }

/** A claimed device gc stopped because nobody used it; its owner is told once (hook, slimdev). */
export interface Reaped { id: string; owner: Owner; reason: string; at: string; platform: Platform }

export interface State {
  version: 2;
  devices: Record<string, DeviceRecord>;
  claims: Record<string, Claim>;
  /** id → when it last became unclaimed; drives the idle TTL. */
  idleSince: Record<string, string>;
  /** id → when an agent command, a slimdev command or the dashboard last acted on it. */
  lastUsed?: Record<string, string>;
  /** id → a claimed device gc stopped, until its owner has been told. */
  reaped?: Record<string, Reaped>;
}

/** "It is being used" marks are written at most this often per device (each write takes the lock). */
export const USE_WRITE_MS = 30_000;

export function markUsed(s: State, id: string, at = nowIso()) {
  (s.lastUsed ??= {})[id] = at;
}

/** Drop everything the state knows about `id`. */
export function forget(s: State, id: string) {
  delete s.devices[id]; delete s.claims[id]; delete s.idleSince[id]; delete s.lastUsed?.[id];
}

export const STATE_FILE = join(CACHE_DIR, "state.json");
const LOCK_DIR = join(CACHE_DIR, "lock");

const empty = (): State => ({ version: 2, devices: {}, claims: {}, idleSince: {}, lastUsed: {} });

export function readState(): State {
  if (!existsSync(STATE_FILE)) return empty();
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
    s.devices ??= {}; s.claims ??= {}; s.idleSince ??= {}; s.lastUsed ??= {}; s.reaped ??= {};
    return s;
  } catch {
    die(`state file is corrupt: ${STATE_FILE} (move it aside to start over)`);
  }
  return empty();
}

function writeState(s: State) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  // Working directories and session ids: owner-only.
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
}

function lockIsStale(): boolean {
  let pid = 0;
  try { pid = Number(readFileSync(join(LOCK_DIR, "pid"), "utf8")); } catch {}
  try {
    if (pid > 0) {
      try { process.kill(pid, 0); } catch (e: any) { if (e?.code !== "EPERM") return true; }
      return Date.now() - statSync(LOCK_DIR).mtimeMs > 120_000;
    }
    // Lock dir without a (complete) pid file: a writer died between mkdir and write, or is mid-write.
    return Date.now() - statSync(LOCK_DIR).mtimeMs > 5_000;
  } catch {
    // The dir is gone: its holder just released it. Not stale — retry mkdir. Calling it stale
    // here made the caller rm a lock another writer had taken in between, and both wrote.
    return false;
  }
}

function acquire() {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR, { mode: 0o700 });
      writeFileSync(join(LOCK_DIR, "pid"), String(process.pid), { mode: 0o600 });
      return;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      if (lockIsStale()) { rmSync(LOCK_DIR, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) die(`state is locked by another slimdev (${LOCK_DIR})`);
      Bun.sleepSync(25);
    }
  }
}

/** Read-modify-write the state under the lock. Keep `fn` short: no device boots inside it. */
export function withState<T>(fn: (s: State) => T): T {
  acquire();
  try {
    const s = readState();
    const out = fn(s);
    writeState(s);
    return out;
  } finally {
    rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}
