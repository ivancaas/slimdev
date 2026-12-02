import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// test/setup.ts (preloaded) points SLIMDEV_HOME at a scratch dir before any module reads it.
const HOME = process.env.SLIMDEV_HOME!;
const { readState, withState, STATE_FILE } = await import("../src/state");
if (!HOME || !STATE_FILE.startsWith(HOME) || !HOME.startsWith(tmpdir())) throw new Error(`refusing to test against ${STATE_FILE}`);
const { claim, ClaimConflict, release, releaseAllOf } = await import("../src/claims");
const { humanOwner, pidStart } = await import("../src/owner");
const { isStrayIdle } = await import("../src/commands");
type Owner = import("../src/owner").Owner;
type State = import("../src/state").State;
type DeviceView = import("../src/devices").DeviceView;


const agent = (pid: number, label: string): Owner => ({
  kind: "claude", pid, pidStart: pidStart(pid), session: label, cwd: "/tmp", key: `claude:${pid}:${pidStart(pid)}`, label,
});
const me = agent(process.pid, "me");
const other = agent(process.ppid, "other");

describe("withState", () => {
  test("round-trips and fills missing maps", () => {
    withState((s) => { s.devices["emulator-5554"] = { id: "emulator-5554", platform: "android", name: "slim-atd", profile: "atd", startedAt: new Date().toISOString() }; });
    const s = readState();
    expect(s.devices["emulator-5554"].profile).toBe("atd");
    expect(s.lastUsed).toEqual({});
  });

  test("breaks a lock left by a dead process", () => {
    mkdirSync(join(HOME, "lock"));
    writeFileSync(join(HOME, "lock", "pid"), "999999");
    const t = Date.now();
    withState((s) => { s.idleSince.x = "now"; });
    expect(Date.now() - t).toBeLessThan(2000);
    expect(readState().idleSince.x).toBe("now");
  });

  test("parallel writers never lose an update", async () => {
    withState((s) => { s.idleSince.counter = "0"; });
    const src = resolve(import.meta.dir, "../src/state.ts");
    const script = `const { withState } = await import(${JSON.stringify(src)});
      for (let i = 0; i < 10; i++) withState((s) => { s.idleSince.counter = String(Number(s.idleSince.counter) + 1); });`;
    const procs = Array.from({ length: 6 }, () => Bun.spawn(["bun", "-e", script], { env: { ...process.env, SLIMDEV_HOME: HOME }, stderr: "pipe" }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0)).toBe(true);
    expect(readState().idleSince.counter).toBe("60");
  }, 30_000);
});

describe("claims", () => {
  const fresh = (): State => ({ version: 2, devices: {}, claims: {}, idleSince: {}, lastUsed: {} });

  test("one live owner at a time; the human can force, an agent cannot", () => {
    const s = fresh();
    claim(s, "emulator-5554", other);
    expect(() => claim(s, "emulator-5554", me)).toThrow(ClaimConflict);
    expect(() => claim(s, "emulator-5554", me, { force: true })).toThrow(ClaimConflict);
    const human = humanOwner();
    expect(claim(s, "emulator-5554", human, { force: true }).owner.kind).toBe("human");
  });

  test("re-claiming keeps the original since; release starts the idle clock", () => {
    const s = fresh();
    const first = claim(s, "A", me).since;
    expect(claim(s, "A", me).since).toBe(first);
    expect(s.idleSince.A).toBeUndefined();
    expect(release(s, "A", me)).toBe(true);
    expect(s.idleSince.A).toBeDefined();
    expect(release(s, "A", me)).toBe(false);
  });

  test("releaseAllOf frees only mine", () => {
    const s = fresh();
    claim(s, "A", me); claim(s, "B", me); claim(s, "C", other);
    expect(releaseAllOf(s, me).sort()).toEqual(["A", "B"]);
    expect(Object.keys(s.claims)).toEqual(["C"]);
  });
});

describe("isStrayIdle", () => {
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const v = (over: Partial<DeviceView>): DeviceView => ({
    id: "emulator-5640", platform: "android", name: "km-ci", os: "Android", profile: "stock",
    slim: false, managed: false, busy: false, lastUsed: old, ...over,
  });
  test("flags only unmanaged, unclaimed, unused devices past the TTL", () => {
    expect(isStrayIdle(v({}))).toBe(true);
    expect(isStrayIdle(v({ managed: true }))).toBe(false);
    expect(isStrayIdle(v({ busy: true }))).toBe(false);
    expect(isStrayIdle(v({ lastUsed: new Date().toISOString() }))).toBe(false);
    expect(isStrayIdle(v({ claim: { owner: me, since: old } }))).toBe(false);
  });
});
