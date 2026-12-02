import { describe, expect, test } from "bun:test";
import { applyAvdConfig, effectiveRamMb, emulatorFlags, iniValue, parseMeminfo, SNAPSHOT, tailLines } from "../src/android";
import { guestTweakScript } from "../src/slim";
import { claimedIdle } from "../src/commands";
import { splitPs } from "../src/devices";
import { CpuWatch, stillsDelay } from "../src/dash/policy";
import { EmulatorClient } from "../src/grpc";
import { pidStart, type Owner } from "../src/owner";
import type { State } from "../src/state";
import { diskShortage, memVerdict, parseVmStat } from "../src/util";

describe("AVD config", () => {
  const base = "AvdId=slim-atd\nhw.ramSize=4096\nhw.keyboard = no\nhw_ramSize=1\n";
  test("sets existing keys, adds missing ones, leaves look-alikes alone", () => {
    const out = applyAvdConfig(base, [["hw.ramSize", 2048], ["hw.keyboard", "yes"], ["vm.heapSize", 256]]);
    expect(iniValue(out, "hw.ramSize")).toBe("2048");
    expect(iniValue(out, "hw.keyboard")).toBe("yes");
    expect(iniValue(out, "vm.heapSize")).toBe("256");
    expect(iniValue(out, "hw_ramSize")).toBe("1");
  });
  test("is idempotent (a second boot writes nothing)", () => {
    const pairs: [string, string | number][] = [["hw.ramSize", 2048], ["hw.camera.back", "none"]];
    const once = applyAvdConfig(base, pairs);
    expect(applyAvdConfig(once, pairs)).toBe(once);
  });
  test("adds a newline before appending to a file without one", () => {
    expect(applyAvdConfig("a=1", [["b", 2]])).toBe("a=1\nb=2\n");
  });
});

describe("emulator flags", () => {
  const has = (flags: string[], ...seq: string[]) => flags.some((_, i) => seq.every((s, j) => flags[i + j] === s));
  test("default: cold boot, read-only, -memory matching hw.ramSize, -lowram, cameras off, headless", () => {
    const f = emulatorFlags("slim-atd", 5554, 8554, { ramMb: 2048, lowRam: true });
    expect(has(f, "-read-only")).toBe(true);
    expect(has(f, "-no-snapshot")).toBe(true);
    expect(has(f, "-memory", "2048")).toBe(true);
    expect(f).toContain("-lowram");
    expect(has(f, "-camera-back", "none")).toBe(true);
    expect(f).toContain("-no-window");
    expect(f).not.toContain("-cores");
  });
  test("--no-lowram, --low-cpu and --window", () => {
    const f = emulatorFlags("slim-atd", 5554, 8554, { lowRam: false, lowCpu: true, window: true });
    expect(f).not.toContain("-lowram");
    expect(has(f, "-cores", "2")).toBe(true);
    expect(has(f, "-vsync-rate", "30")).toBe(true);
    expect(f).not.toContain("-no-window");
  });
  test("--snapshot loads the golden snapshot and stays read-only, never saving", () => {
    const f = emulatorFlags("slim-atd", 5554, 8554, { snapshot: true });
    expect(has(f, "-snapshot", SNAPSHOT)).toBe(true);
    expect(f).toContain("-read-only");
    expect(f).toContain("-no-snapshot-save");
    expect(f).not.toContain("-no-snapshot");
  });
  test("bake is writable, cold, headless", () => {
    const f = emulatorFlags("slim-atd", 5554, 8554, { bake: true });
    expect(f).not.toContain("-read-only");
    expect(f).toContain("-no-snapshot-load");
    expect(f).toContain("-no-window");
    expect(f).not.toContain("-wipe-data");
    expect(emulatorFlags("slim-atd", 5554, 8554, { bake: true, wipe: true })).toContain("-wipe-data");
  });
});

test("the RAM the emulator really gave the guest is read from its log", () => {
  expect(effectiveRamMb("INFO | Increasing RAM size to 4096MB\n")).toBe(4096);
  expect(effectiveRamMb("nothing here")).toBeUndefined();
});

test("tailLines keeps the last non-empty lines", () => {
  expect(tailLines("a\n\nb\nc\n\n", 2)).toBe("b\nc");
});

test("guest tweaks: one shell script that never fails as a whole", () => {
  const s = guestTweakScript();
  expect(s).toContain("settings put global animator_duration_scale 0");
  expect(s).toContain("max_cached_processes");
  expect(s.endsWith("; true")).toBe(true);
});

test("guest meminfo in MB", () => {
  const m = parseMeminfo("MemTotal:        2018304 kB\nMemFree:          102400 kB\nMemAvailable:     1048576 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\n");
  expect(m).toMatchObject({ totalMb: 1971, freeMb: 100, availableMb: 1024, swapUsedMb: 512 });
});

describe("host prechecks", () => {
  const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      65536.\nPages inactive:  131072.\nPages speculative: 0.\nPages purgeable: 65536.\nPages occupied by compressor: 64.\n";
  test("vm_stat is read with its own page size", () => {
    const m = parseVmStat(vm, "vm.swapusage: total = 2048.00M  used = 1536.50M  free = 511.50M  (encrypted)");
    expect(m.pageSize).toBe(16384);
    expect(m.availMb).toBe(4096);
    expect(m.swapUsedMb).toBe(1537);
  });
  test("refuse when the boot does not fit, warn when tight, quiet otherwise", () => {
    expect(memVerdict({ pageSize: 16384, availMb: 3000 }, 3900).refuse).toContain("--ignore-memory");
    expect(memVerdict({ pageSize: 16384, availMb: 6000 }, 3900).warn).toBeDefined();
    expect(memVerdict({ pageSize: 16384, availMb: 20000 }, 3900)).toEqual({});
    expect(memVerdict({ pageSize: 16384, availMb: 10000, swapUsedMb: 8000 }, 3900).warn).toContain("swapped");
    expect(memVerdict({ pageSize: 16384, availMb: 20000, swapUsedMb: 8000 }, 3900)).toEqual({});
  });
  test("free disk: fails under the minimum, off at 0", () => {
    expect(diskShortage(4e9, 6)).toContain("SLIMDEV_MIN_FREE_GB");
    expect(diskShortage(40e9, 6)).toBeUndefined();
    expect(diskShortage(1e9, 0)).toBeUndefined();
  });
});

test("one ps call gives both commands and start times", () => {
  const out = "    1 Wed Nov  4 16:55:38 2026     /sbin/launchd\n  420 Mon Nov 23 09:12:33 2026 adb -s emulator-5554 shell ls\n";
  const { cmds, starts } = splitPs(out);
  expect(starts.get(1)).toBe("Wed Nov  4 16:55:38 2026");
  expect(starts.get(420)).toBe("Mon Nov 23 09:12:33 2026");
  expect(cmds.split("\n")).toEqual(["1 /sbin/launchd", "420 adb -s emulator-5554 shell ls"]);
});

describe("dashboard policies", () => {
  test("still grabs back off 1.5 s → 30 s on failures and recover at once", () => {
    expect(stillsDelay(1500, 0, 300)).toBe(1200);
    expect(stillsDelay(1200, 0, 5000)).toBe(200);
    expect(stillsDelay(1500, 1)).toBe(1500);
    expect(stillsDelay(1500, 2)).toBe(3000);
    expect(stillsDelay(1500, 5)).toBe(24000);
    expect(stillsDelay(1500, 20)).toBe(30000);
  });
  test("CPU watchdog fires only after a full window over the limit with no screen open", () => {
    const w = new CpuWatch(50, 300_000);
    let fired: number | undefined;
    // 90% of a core: 27 CPU-s every 30 s.
    for (let i = 0; i <= 10; i++) fired = w.sample(i * 30_000, i * 27_000_000, false);
    expect(fired).toBeGreaterThan(80);
    const idle = new CpuWatch(50, 300_000);
    for (let i = 0; i <= 10; i++) fired = idle.sample(i * 30_000, i * 3_000_000, false); // 10%
    expect(fired).toBeUndefined();
    const streaming = new CpuWatch(50, 300_000);
    for (let i = 0; i <= 10; i++) fired = streaming.sample(i * 30_000, i * 27_000_000, i % 3 === 0);
    expect(fired).toBeUndefined();
    expect(new CpuWatch(0).sample(1e9, 1e12, false)).toBeUndefined();
  });
});

describe("claimed-idle detection", () => {
  const live: Owner = { kind: "claude", pid: process.pid, pidStart: pidStart(process.pid), cwd: "/tmp", key: `claude:${process.pid}:${pidStart(process.pid)}`, label: "Claude · me" };
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const s = (): State => ({
    version: 2,
    devices: {
      "emulator-5554": { id: "emulator-5554", platform: "android", name: "slim-atd", profile: "atd", startedAt: at(300) },
      "emulator-5556": { id: "emulator-5556", platform: "android", name: "slim-atd", profile: "atd", startedAt: at(300) },
    },
    claims: { "emulator-5554": { owner: live, since: at(300) }, "emulator-5556": { owner: live, since: at(300) } },
    idleSince: {},
    lastUsed: { "emulator-5556": at(5) },
  });
  test("off at 0; flags only the claim with no recent use and nothing naming it", () => {
    expect(claimedIdle(s(), 0)).toEqual([]);
    expect(claimedIdle(s(), 120)).toEqual(["emulator-5554"]);
    expect(claimedIdle(s(), 120, new Set(["emulator-5554"]))).toEqual([]);
  });
});

test("gRPC client destroys its session when the peer is gone", async () => {
  const c = new EmulatorClient(1); // nothing listens on port 1
  await c.unary("getStatus", new Uint8Array(), 2000).catch(() => {});
  await Bun.sleep(50);
  const s = (c as any).session;
  expect(s === undefined || s.destroyed).toBe(true);
  c.close();
  expect((c as any).session).toBeUndefined();
});
