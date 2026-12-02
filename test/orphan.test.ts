// An emulator must never run on with no record: the 2026-11-23 orphan (slim-gapis on 5556,
// "unclaimed (not started by slimdev)", ~4.5 GB) on a host at load ~150.
import { describe, expect, test } from "bun:test";
import { emulatorFlags, isSlimLaunch, parseQemuProcs } from "../src/android";
import { gcPlan, stopAndForget } from "../src/commands";
import { pidStart, type Owner } from "../src/owner";
import { readState, withState, type DeviceRecord } from "../src/state";
import { env, loadFactor, waitBudgetMs } from "../src/util";

const me: Owner = { kind: "claude", pid: process.pid, pidStart: pidStart(process.pid), cwd: "/tmp", key: `claude:${process.pid}:${pidStart(process.pid)}`, label: "Claude · me" };
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
const QEMU = "/Users/x/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless";
// The incident's command line, as ps showed it.
const INCIDENT = `${QEMU} -avd slim-gapis -port 5556 -grpc 8556 -grpc-use-token -read-only -no-snapshot -no-audio -no-boot-anim -gpu host -memory 2048 -lowram -camera-back none -camera-front none -no-window`;

const rec = (id: string, extra: Partial<DeviceRecord> = {}): DeviceRecord =>
  ({ id, platform: "android", name: "slim-gapis", profile: "gapis", startedAt: at(30), startedBy: me, ...extra });
const seed = (fill: (s: ReturnType<typeof readState>) => void = () => {}) => withState((s) => {
  s.devices = {}; s.claims = {}; s.idleSince = {}; s.lastUsed = {}; s.reaped = {};
  fill(s);
});
const snap = (emus: [string, { pid?: number; avd?: string; slimLaunch?: boolean }][], emusKnown = true) =>
  ({ sims: new Set<string>(), emus: new Map(emus), emusKnown });

describe("slimdev's own qemu is recognised", () => {
  test("the incident's command line, and every launch emulatorFlags builds", () => {
    expect(isSlimLaunch(INCIDENT)).toBe(true);
    expect(isSlimLaunch(`${QEMU} ${emulatorFlags("slim-atd", 5554, 8554).join(" ")}`)).toBe(true);
    expect(isSlimLaunch(`${QEMU} ${emulatorFlags("slim-gapis", 5558, 8558, { snapshot: true, window: true, lowCpu: true }).join(" ")}`)).toBe(true);
    expect(parseQemuProcs(`85339 ${INCIDENT}`)[0]).toMatchObject({ pid: 85339, port: 5556, avd: "slim-gapis", slimLaunch: true });
  });
  test("not Android Studio's, a hand launch, another AVD or a bake", () => {
    expect(isSlimLaunch(`${QEMU} -netdelay none -netspeed full -avd Pixel_8_API_35 -qt-hide-window -grpc-use-token`)).toBe(false);
    expect(isSlimLaunch(`${QEMU} -avd slim-gapis -port 5556`)).toBe(false);
    expect(isSlimLaunch(INCIDENT.replace("slim-gapis", "Pixel_8"))).toBe(false);
    expect(isSlimLaunch(`${QEMU} ${emulatorFlags("slim-atd", 5554, 8554, { bake: true }).join(" ")}`)).toBe(false);
  });
});

describe("boot waits scale with host load", () => {
  test("load per core, clamped to 1..8", () => {
    expect(loadFactor(3, 14)).toBe(1);
    expect(loadFactor(28, 14)).toBe(2);
    expect(loadFactor(150, 14)).toBe(8);
    expect(loadFactor(NaN, 14)).toBe(1);
    expect(loadFactor(5, 0)).toBe(1);
  });
  test("the incident's 214 s boot fits the budget at its load; an override wins", () => {
    expect(waitBudgetMs(300_000, { load: 3, cores: 14 })).toBe(300_000);
    expect(waitBudgetMs(60_000, { load: 150, cores: 14 })).toBe(480_000);
    expect(waitBudgetMs(300_000, { load: 150, cores: 14 })).toBeGreaterThan(270_000 * 2);
    expect(waitBudgetMs(300_000, { load: 150, cores: 14, overrideS: 900 })).toBe(900_000);
    expect(env.bootTimeoutS).toBe(0);
  });
});

describe("a record is forgotten only once its device is gone", () => {
  test("a stop that cannot verify the exit keeps the record, unclaimed, for gc to retry", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556", { stopping: at(0) }); s.claims["emulator-5556"] = { owner: me, since: at(30) }; });
    expect(stopAndForget("emulator-5556", () => false)).toBe(false);
    const s = readState();
    expect(s.devices["emulator-5556"]?.stopFailed).toBeDefined();
    expect(s.devices["emulator-5556"]?.stopping).toBeUndefined();
    expect(s.claims["emulator-5556"]).toBeUndefined();
  });
  test("a verified stop forgets it", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556"); });
    let asked: DeviceRecord | undefined;
    expect(stopAndForget("emulator-5556", (_id, r) => { asked = r; return true; })).toBe(true);
    expect(asked?.name).toBe("slim-gapis");
    expect(readState().devices["emulator-5556"]).toBeUndefined();
  });
  test("gc retries a failed stop while the emulator runs, and forgets it once it is gone (even young)", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556", { startedAt: at(1), stopFailed: at(1), qemuPid: 85339 }); });
    expect(gcPlan(snap([["emulator-5556", { pid: 85339, avd: "slim-gapis", slimLaunch: true }]]), { quiet: true }))
      .toEqual([{ id: "emulator-5556", why: expect.stringContaining("retrying a stop") }]);
    expect(readState().devices["emulator-5556"].stopping).toBeDefined();
    gcPlan(snap([]), { quiet: true });
    expect(readState().devices["emulator-5556"]).toBeUndefined();
  });
  test("when listing emulators failed (ps timed out), gc forgets no Android record and adopts nothing", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556", { startedAt: at(60) }); });
    expect(gcPlan(snap([], false), { quiet: true })).toEqual([]);
    expect(readState().devices["emulator-5556"]).toBeDefined();
  });
  test("a qemu pid the snapshot lacks is no reason to forget a running record", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556", { qemuPid: 85339 }); s.claims["emulator-5556"] = { owner: me, since: at(1) }; });
    gcPlan(snap([["emulator-5556", {}]]), { quiet: true });
    expect(readState().devices["emulator-5556"]).toBeDefined();
    // A different qemu on the port is: the serial was reused.
    gcPlan(snap([["emulator-5556", { pid: 1234 }]]), { quiet: true });
    expect(readState().devices["emulator-5556"]).toBeUndefined();
  });
});

describe("gc takes back orphaned slim emulators", () => {
  test("slimdev's flags + slim AVD + no record: adopted as unclaimed managed, then reaped by the idle TTL", () => {
    seed();
    const orphan = parseQemuProcs(`85339 ${INCIDENT}`)[0];
    expect(gcPlan(snap([["emulator-5556", { pid: orphan.pid, avd: orphan.avd, slimLaunch: orphan.slimLaunch }]]), { quiet: true })).toEqual([]);
    const s = readState();
    expect(s.devices["emulator-5556"]).toMatchObject({ name: "slim-gapis", profile: "gapis", qemuPid: 85339 });
    expect(s.devices["emulator-5556"].orphan).toBeDefined();
    expect(s.claims["emulator-5556"]).toBeUndefined();
    expect(s.idleSince["emulator-5556"]).toBeDefined();
    // Past the idle TTL nobody claimed it: gc stops it like any idle device of its own.
    withState((st) => { st.idleSince["emulator-5556"] = at(env.idleTtlMin + 1); st.devices["emulator-5556"].startedAt = at(env.idleTtlMin + 1); });
    expect(gcPlan(snap([["emulator-5556", { pid: 85339, avd: "slim-gapis", slimLaunch: true }]]), { quiet: true }).map((p) => p.id)).toEqual(["emulator-5556"]);
  });
  test("an emulator someone else launched is left alone", () => {
    seed();
    gcPlan(snap([["emulator-5560", { pid: 4242, avd: "Pixel_8_API_35", slimLaunch: false }]]), { quiet: true });
    expect(readState().devices["emulator-5560"]).toBeUndefined();
  });
  test("an adopted orphan that is gone is forgotten at once, not kept for the young-boot grace", () => {
    seed((s) => { s.devices["emulator-5556"] = rec("emulator-5556", { startedAt: at(0), orphan: at(0), startedBy: undefined }); });
    gcPlan(snap([]), { quiet: true });
    expect(readState().devices["emulator-5556"]).toBeUndefined();
  });
});
