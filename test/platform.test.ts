// Spawning, locale, Java, CPU and doctor's per-platform verdict: what a stranger's Mac differs in.
import { describe, expect, test } from "bun:test";
import { splitPs } from "../src/devices";
import { pickDeviceType } from "../src/ios";
import { cmdEnv, doctorVerdict, isAppleSilicon, NOT_FOUND, pickJava, run, runAsync, runLoud, STUDIO_JBR } from "../src/util";

describe("spawning never throws", () => {
  test("a missing executable is exit 127 with the reason on stderr", async () => {
    const r = run(["/nonexistent/adb", "devices"]);
    expect(r.code).toBe(NOT_FOUND);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("/nonexistent/adb");
    expect((await runAsync(["/nonexistent/simslim", "top"])).code).toBe(NOT_FOUND);
    expect(runLoud(["/nonexistent/tool"])).toBe(NOT_FOUND);
  });
});

describe("ps runs in the C locale", () => {
  test("only ps gets LC_ALL=C and LANG=C; other commands inherit as given", () => {
    expect(cmdEnv(["ps", "-axo", "pid="], { LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8" })).toMatchObject({ LANG: "C", LC_ALL: "C" });
    expect(cmdEnv(["/bin/ps", "-o", "lstart="])).toMatchObject({ LC_ALL: "C" });
    expect(cmdEnv(["xcrun", "simctl"])).toBeUndefined();
    expect(cmdEnv(["psql"], { LANG: "de_DE.UTF-8" })).toEqual({ LANG: "de_DE.UTF-8" });
  });

  test("a user's Spanish locale no longer changes what ps prints, so start times parse", () => {
    const localised = { ...process.env, LANG: "es_ES.UTF-8", LC_ALL: "es_ES.UTF-8", LC_TIME: "es_ES.UTF-8" };
    const lstart = run(["ps", "-o", "lstart=", "-p", String(process.pid)], { env: localised }).stdout.trim();
    expect(lstart).toMatch(/^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/);
    const { starts, cmds } = splitPs(`${process.pid} ${lstart} bun test`);
    expect(starts.get(process.pid)).toBe(lstart);
    expect(cmds).toBe(`${process.pid} bun test`);
  });

  test("a localised line is what the C locale avoids: splitPs does not read it", () => {
    expect(splitPs("123 mié.  2 dic. 13:19:00 2026 /usr/bin/qemu").starts.size).toBe(0);
    expect(splitPs("123 Wed Dec  2 13:19:00 2026 /usr/bin/qemu").starts.get(123)).toBe("Wed Dec  2 13:19:00 2026");
  });
});

describe("Java for sdkmanager and avdmanager", () => {
  test("JAVA_HOME wins, then java on PATH, then Android Studio's JBR", () => {
    expect(pickJava({ javaHome: "/jdk", javaHomeExists: true, javaWorks: true, jbrExists: true })).toEqual({ javaHome: "/jdk", source: "JAVA_HOME" });
    expect(pickJava({ javaHome: "/gone", javaHomeExists: false, javaWorks: true, jbrExists: true })).toEqual({ source: "PATH" });
    // The macOS /usr/bin/java stub does not count as working: Android Studio's JBR is used.
    expect(pickJava({ javaHomeExists: false, javaWorks: false, jbrExists: true })).toEqual({ javaHome: STUDIO_JBR, source: "Android Studio" });
    expect(pickJava({ javaHomeExists: false, javaWorks: false, jbrExists: false }).source).toBe("missing");
  });
});

test("Apple silicon, also under Rosetta", () => {
  expect(isAppleSilicon("arm64", "")).toBe(true);
  expect(isAppleSilicon("x64", "1\n")).toBe(true);
  expect(isAppleSilicon("x64", "0\n")).toBe(false);
  expect(isAppleSilicon("x64", "")).toBe(false);
});

describe("doctor: each platform on its own", () => {
  const c = (group: "general" | "ios" | "android", ok: boolean, required = true) => ({ group, ok, required });
  test("an iOS-only Mac (no Android SDK) passes", () => {
    expect(doctorVerdict([c("general", true), c("ios", true), c("android", false), c("android", false)])).toEqual({ ok: true, ios: true, android: false });
  });
  test("an Android-only Mac (no Xcode) passes", () => {
    expect(doctorVerdict([c("ios", false), c("android", true), c("general", true)])).toEqual({ ok: true, ios: false, android: true });
  });
  test("neither platform, or a failed general check, fails; warnings never do", () => {
    expect(doctorVerdict([c("ios", false), c("android", false)]).ok).toBe(false);
    expect(doctorVerdict([c("general", false), c("ios", true)]).ok).toBe(false);
    expect(doctorVerdict([c("general", false, false), c("ios", true), c("ios", false, false)]).ok).toBe(true);
  });
});

describe("iOS device type", () => {
  const types = [
    { name: "iPhone 16", identifier: "t.iPhone-16", productFamily: "iPhone", minRuntimeVersion: 1179648 },
    { name: "iPhone 17 Pro", identifier: "t.iPhone-17-Pro", productFamily: "iPhone", minRuntimeVersion: 1703936 },
    { name: "iPhone 17", identifier: "t.iPhone-17", productFamily: "iPhone", minRuntimeVersion: 1703936 },
    { name: "iPad Pro 13-inch (M5)", identifier: "t.iPad-Pro", productFamily: "iPad", minRuntimeVersion: 1769472 },
  ];
  test("the named type when this Xcode has it, by name or identifier", () => {
    expect(pickDeviceType(types, "iPhone 16")).toEqual({ type: types[0], fallback: false });
    expect(pickDeviceType(types, "t.iPhone-17-Pro").type?.name).toBe("iPhone 17 Pro");
  });
  test("else the newest iPhone, the plain model first; never an iPad", () => {
    expect(pickDeviceType(types, "iPhone 99")).toEqual({ type: types[2], fallback: true });
    expect(pickDeviceType([types[0], types[3]], "iPhone 99").type?.name).toBe("iPhone 16");
    expect(pickDeviceType([types[3]], "iPhone 99").type).toBeUndefined();
  });
});
