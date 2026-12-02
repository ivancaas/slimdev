// dash.json: how to reach the running dashboard server (pid, port, token, start time, binary).
// Owner-only (0600): the token in it opens the dashboard page and its API.
//
// A bare pid proves nothing after a crash or a reboot (pids are reused), so the file is trusted
// only when its pid still runs *and* started at the recorded time; a file an older slimdev wrote
// without a start time is trusted only when the server answers an authenticated request.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pidStart } from "./owner";
import { CACHE_DIR } from "./util";

export const DASH_FILE = join(CACHE_DIR, "dash.json");

export interface DashInfo {
  pid: number;
  port: number;
  token?: string;
  /** `ps -o lstart=` of the server (C locale) when it wrote the file. */
  start?: string;
  /** The slimdev binary that runs it: the menu-bar app runs this one too. */
  bin?: string;
}

export function readDash(): DashInfo | undefined {
  try {
    const d = JSON.parse(readFileSync(DASH_FILE, "utf8"));
    return Number.isInteger(d?.pid) && Number.isInteger(d?.port) ? d : undefined;
  } catch { return undefined; }
}

export function writeDash(d: DashInfo) {
  writeFileSync(DASH_FILE, JSON.stringify(d), { mode: 0o600 });
}

export const removeDash = () => rmSync(DASH_FILE, { force: true });

/**
 * Whether dash.json describes the live server. Pure over what was observed, for tests:
 * `alive` the pid runs, `startNow` its current start time, `answers` an authenticated request
 * succeeded (only asked for when the file has no start time).
 */
export function dashTrusted(d: DashInfo, alive: boolean, startNow: string | undefined, answers: () => boolean | Promise<boolean>): boolean | Promise<boolean> {
  if (!alive) return false;
  if (d.start) return startNow === d.start;
  return answers();
}

/** An authenticated request to the server: true when it answers with the token in `d`. */
export async function dashAnswers(d: DashInfo, timeoutMs = 1500): Promise<boolean> {
  if (!d.token) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${d.port}/api/stats`, { headers: { "x-slimdev-token": d.token }, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}

const pidRuns = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

/** The running dashboard per dash.json, verified; undefined when none runs (or the file is stale). */
export async function dashRunning(): Promise<DashInfo | undefined> {
  const d = readDash();
  if (!d) return undefined;
  const alive = pidRuns(d.pid);
  return (await dashTrusted(d, alive, alive ? pidStart(d.pid) : undefined, () => dashAnswers(d))) ? d : undefined;
}

/** The page URL, with the token the page needs. */
export const dashUrl = (d: DashInfo) => `http://127.0.0.1:${d.port}/${d.token ? `?k=${encodeURIComponent(d.token)}` : ""}`;
