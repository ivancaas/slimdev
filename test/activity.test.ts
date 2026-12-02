import { describe, expect, test } from "bun:test";
import type { Emu } from "../src/android";
import { busyIn, viewAll } from "../src/devices";
import type { Sim } from "../src/ios";
import { humanOwner } from "../src/owner";
import { forget, markUsed, type State } from "../src/state";

const SIM = "AAAAAAAA-1111-2222-3333-444444444444";
const sim: Sim = { udid: SIM, name: "slim-1", state: "Booted", runtime: "iOS 26.4", deviceType: "iPhone-17" };
const emu = (serial: string, adb = true, pid = 4242): Emu => ({ serial, adb, avd: "slim-atd", pid, grpcToken: true, headless: true });
const empty = (): State => ({ version: 2, devices: {}, claims: {}, idleSince: {}, lastUsed: {} });
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const alive = () => true;

describe("busyIn", () => {
  const ids = [SIM, "emulator-5554"];

  test("a running command that names the device makes it busy", () => {
    expect([...busyIn("101 /bin/zsh -c maestro --device emulator-5554 test flow.yaml", ids)]).toEqual(["emulator-5554"]);
    expect([...busyIn(`102 xcodebuild test -destination id=${SIM.toLowerCase()}`, ids)]).toEqual([SIM]);
  });

  test("the device's own processes, its helpers and slimdev do not count", () => {
    const cmds = [
      "201 /sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd slim-atd -port 5554",
      `202 /usr/lib/launchd_sim /Library/Developer/CoreSimulator/Devices/${SIM}/data/var/run/launchd_bootstrap.plist`,
      `203 node serve-sim -d ${SIM}`,
      "204 /Users/me/.local/bin/slimdev tap emulator-5554 0.5 0.5",
      "205 adb -L tcp:5037 fork-server server --reply-fd 4",
    ].join("\n");
    expect(busyIn(cmds, ids).size).toBe(0);
  });

  test("ids match whole, not as a prefix", () => {
    expect(busyIn("301 adb -s emulator-55540 shell true", ids).size).toBe(0);
  });
});

describe("lastUsed", () => {
  test("busy now wins over everything recorded", () => {
    const s = empty();
    markUsed(s, "emulator-5554", minutesAgo(30));
    const [v] = viewAll(s, { sims: [], emus: [emu("emulator-5554")], alive, cmds: "1 adb -s emulator-5554 install app.apk" });
    expect(v.busy).toBe(true);
    expect(Date.now() - Date.parse(v.lastUsed!)).toBeLessThan(5_000);
  });

  test("otherwise the latest of a recorded use, the claim and the start", () => {
    const s = empty();
    s.devices["emulator-5554"] = { id: "emulator-5554", platform: "android", name: "slim-atd", profile: "atd", startedAt: minutesAgo(60) };
    s.claims["emulator-5554"] = { owner: humanOwner(), since: minutesAgo(40) };
    markUsed(s, "emulator-5554", minutesAgo(25));
    const [v] = viewAll(s, { sims: [], emus: [emu("emulator-5554")], alive, cmds: "" });
    expect(v.busy).toBe(false);
    expect(Math.round((Date.now() - Date.parse(v.lastUsed!)) / 60_000)).toBe(25);
  });

  test("a device slimdev knows nothing about falls back to its boot time", () => {
    const boot = new Date(Date.now() - 90 * 60_000);
    const lstart = boot.toString().replace(/ GMT.*$/, "");
    const cmds = `77 /usr/lib/launchd_sim /Library/Developer/CoreSimulator/Devices/${SIM}/data/var/run/launchd_bootstrap.plist`;
    const [v] = viewAll(empty(), { sims: [sim], emus: [], alive, cmds, starts: new Map([[77, lstart]]) });
    expect(Math.round((Date.now() - Date.parse(v.lastUsed!)) / 60_000)).toBe(90);
  });

  test("forget drops the recorded use with the device", () => {
    const s = empty();
    markUsed(s, "emulator-5554");
    forget(s, "emulator-5554");
    expect(s.lastUsed!["emulator-5554"]).toBeUndefined();
  });
});

test("an emulator adb cannot reach is listed with a note, so it can still be stopped", () => {
  const [v] = viewAll(empty(), { sims: [], emus: [emu("emulator-5556", false)], alive, cmds: "" });
  expect(v.adb).toBe(false);
  expect(v.displayNote).toContain("adb cannot reach");
});
