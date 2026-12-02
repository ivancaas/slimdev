import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durationText, reapNotice } from "../src/claims";
import { gcPlan } from "../src/commands";
import { hookOutput } from "../src/hook";
import { pidStart, type Owner } from "../src/owner";
import {
  debloatPlan, DEBLOAT, guestTweakScript, mergeRecord, NEVER_DISABLE, parseDisabled, parseSettings, readSettingsScript,
  restoreConfig, restoreScript, trimScript,
} from "../src/slim";
import { readState, withState, type State } from "../src/state";
import { env, parseDefaults, setting } from "../src/util";

const me: Owner = { kind: "claude", pid: process.pid, pidStart: pidStart(process.pid), cwd: "/tmp", key: `claude:${process.pid}:${pidStart(process.pid)}`, label: "Claude · me" };
// Alive too (same process), but a different key: another session as far as sameOwner goes.
const other: Owner = { ...me, key: `claude:${process.pid}:other`, label: "Claude · other" };
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();

describe("guest settings", () => {
  test("setup-complete flags only on non-ATD images; trim drops caches as root and never fails", () => {
    expect(guestTweakScript({ nonAtd: true })).toContain("settings put secure user_setup_complete 1");
    expect(guestTweakScript({ nonAtd: true })).toContain("settings put global device_provisioned 1");
    expect(guestTweakScript({ nonAtd: false })).not.toContain("user_setup_complete");
    expect(trimScript()).toContain("drop_caches");
    expect(trimScript()).toContain("su 0");
    expect(trimScript().endsWith("; true")).toBe(true);
    expect(guestTweakScript({ trim: false })).not.toContain("drop_caches");
  });
  test("originals are read, parsed and put back; unset ones are deleted, location and bluetooth come back on", () => {
    expect(readSettingsScript(false)).toContain('echo "global/window_animation_scale=$(settings get global window_animation_scale)"');
    const orig = parseSettings("global/window_animation_scale=1.0\nsecure/location_mode=3\nglobal/bluetooth_on=1\nglobal/auto_sync=null\nnoise\n");
    expect(orig).toEqual({ "global/window_animation_scale": "1.0", "secure/location_mode": "3", "global/bluetooth_on": "1", "global/auto_sync": "null" });
    const r = restoreScript(orig);
    expect(r).toContain("settings put global window_animation_scale '1.0'");
    expect(r).toContain("settings delete global auto_sync");
    expect(r).toContain("cmd location set-location-enabled true");
    expect(r).toContain("cmd bluetooth_manager enable");
    expect(restoreScript({ "secure/location_mode": "0", "global/bluetooth_on": "0" })).not.toContain("enable");
  });
});

describe("package disabling", () => {
  test("only installed, enabled packages of the list, never the NEVER list", () => {
    const plan = debloatPlan(["com.google.android.youtube", "com.google.android.gms", "com.google.android.bluetooth", "com.google.android.webview", "com.android.printspooler", "com.example.app"]);
    expect(plan.sort()).toEqual(["com.android.printspooler", "com.google.android.youtube"]);
  });
  test("no list names a package that must never be disabled", () => {
    for (const p of Object.values(DEBLOAT).flat()) expect(NEVER_DISABLE.has(p)).toBe(false);
    for (const p of ["com.google.android.bluetooth", "com.google.android.gms", "com.google.android.webview", "com.android.chrome"]) expect(NEVER_DISABLE.has(p)).toBe(true);
  });
  test("pm disable-user output is read package by package", () => {
    expect(parseDisabled("Package com.a new state: disabled-user\nError: no package com.b\nPackage com.c new state: disabled-user\n")).toEqual(["com.a", "com.c"]);
  });
  test("the record keeps the first originals and every disabled package", () => {
    const a = mergeRecord(undefined, "x", { "global/auto_sync": "1" }, ["com.a"]);
    const b = mergeRecord(a, "x", { "global/auto_sync": "0", "global/bluetooth_on": "1" }, ["com.b", "com.a"]);
    expect(b.settings).toEqual({ "global/auto_sync": "1", "global/bluetooth_on": "1" });
    expect(b.disabled.sort()).toEqual(["com.a", "com.b"]);
  });
  test("unslim restores config.ini from config.ini.bak once", () => {
    const dir = mkdtempSync(join(tmpdir(), "avd-"));
    writeFileSync(join(dir, "config.ini"), "hw.ramSize=2048\n");
    expect(restoreConfig(dir)).toBe(false);
    writeFileSync(join(dir, "config.ini.bak"), "hw.ramSize=4096\n");
    expect(restoreConfig(dir)).toBe(true);
    expect(readFileSync(join(dir, "config.ini"), "utf8")).toBe("hw.ramSize=4096\n");
    expect(existsSync(join(dir, "config.ini.bak"))).toBe(false);
  });
});

describe("defaults file", () => {
  test("KEY=VALUE, comments, quotes, export, keys without the SLIMDEV_ prefix", () => {
    const { values, bad } = parseDefaults("# a comment\nSLIMDEV_ANDROID_RAM_MB=1536  # trailing\n\nexport idle_ttl_min = 30\nSLIMDEV_IOS_DEVICE=\"iPhone 16 Pro\"\nnot a line\n");
    expect(values).toEqual({ SLIMDEV_ANDROID_RAM_MB: "1536", SLIMDEV_IDLE_TTL_MIN: "30", SLIMDEV_IOS_DEVICE: "iPhone 16 Pro" });
    expect(bad).toEqual(["not a line"]);
  });
  test("the environment wins; built-in defaults otherwise", () => {
    process.env.SLIMDEV_DASH_PORT = "9999";
    expect(setting("SLIMDEV_DASH_PORT")).toBe("9999");
    delete process.env.SLIMDEV_DASH_PORT;
    expect(setting("SLIMDEV_DASH_PORT")).toBe("7474");
    expect(env.claimedIdleTtlMin).toBe(240);
  });
});

describe("claimed-idle reaping", () => {
  test("durations read as people say them", () => {
    expect(durationText(240)).toBe("4h");
    expect(durationText(90)).toBe("1h30m");
    expect(durationText(45)).toBe("45 min");
  });
  const seed = (lastUsedMin: number) => withState((s) => {
    for (const k of Object.keys(s.devices)) delete s.devices[k];
    s.claims = {}; s.reaped = {}; s.lastUsed = {}; s.idleSince = {};
    s.devices["emulator-5560"] = { id: "emulator-5560", platform: "android", name: "slim-atd", profile: "atd", startedAt: at(600), startedBy: me };
    s.claims["emulator-5560"] = { owner: me, since: at(600) };
    s.lastUsed["emulator-5560"] = at(lastUsedMin);
  });
  const snap = (busy?: string[]) => ({ sims: new Set<string>(), emus: new Map([["emulator-5560", {}]]), busy: busy ? new Set(busy) : undefined });
  test("a claim unused past the TTL is released, stopped and recorded for its owner", () => {
    seed(300);
    expect(gcPlan(snap([]), { quiet: true }).map((p) => p.id)).toEqual(["emulator-5560"]);
    const s = readState();
    expect(s.claims["emulator-5560"]).toBeUndefined();
    expect(s.reaped?.["emulator-5560"]).toMatchObject({ id: "emulator-5560", reason: "stopped after 4h unused", platform: "android" });
    expect(s.reaped?.["emulator-5560"].owner.key).toBe(me.key);
  });
  test("never a busy device, one used recently, or when nobody looked at what is busy", () => {
    seed(300);
    expect(gcPlan(snap(["emulator-5560"]), { quiet: true })).toEqual([]);
    seed(30);
    expect(gcPlan(snap([]), { quiet: true })).toEqual([]);
    seed(300);
    expect(gcPlan(snap(), { quiet: true })).toEqual([]);
    expect(readState().claims["emulator-5560"]).toBeDefined();
  });
  const reapedState = (): State => ({
    version: 2, devices: {}, claims: {}, idleSince: {},
    reaped: { "emulator-5556": { id: "emulator-5556", owner: me, reason: "stopped after 4h unused", at: at(1), platform: "android" } },
  });
  test("the owner is told; nobody else is", () => {
    const n = reapNotice(reapedState(), me)!;
    expect(n.text).toContain("emulator-5556 was stopped after 4h unused");
    expect(n.text).toContain("slimdev android up");
    expect(n.ids).toEqual(["emulator-5556"]);
    expect(n.hit).toBe(false);
    expect(reapNotice(reapedState(), other)).toBeUndefined();
  });
  test("a command naming the stopped device is refused with the notice; any other gets it as context", () => {
    const hit = reapNotice(reapedState(), me, ["emulator-5556"])!;
    expect(hit.hit).toBe(true);
    expect((hookOutput(undefined, hit) as any).hookSpecificOutput.permissionDecision).toBe("deny");
    const ctx = hookOutput(undefined, reapNotice(reapedState(), me, ["emulator-5554"])) as any;
    expect(ctx.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(ctx.hookSpecificOutput.additionalContext).toContain("emulator-5556");
    expect(hookOutput(undefined, undefined)).toBeUndefined();
    // The same id booted again (a new device on that port) is not a hit.
    const reused = reapedState();
    reused.devices["emulator-5556"] = { id: "emulator-5556", platform: "android", name: "slim-atd", profile: "atd", startedAt: at(0) };
    expect(reapNotice(reused, me, ["emulator-5556"])!.hit).toBe(false);
  });
});
