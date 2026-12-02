import { describe, expect, test } from "bun:test";
import { claim, ClaimConflict, dropDeadClaims, release } from "../src/claims";
import { deviceText, judge, segments, worthJudging, type HookInput } from "../src/hook";
import { humanOwner, pidStart, type Owner } from "../src/owner";
import type { State } from "../src/state";

// Two live agents: this test process and its parent. A dead one: a pid that cannot exist.
const agent = (pid: number, session: string, label: string): Owner => ({
  kind: "claude", pid, pidStart: pidStart(pid), session, cwd: "/tmp", key: `claude:${pid}:${pidStart(pid)}`, label,
});
const me = agent(process.pid, "session-me", "Claude · me");
const other = agent(process.ppid, "session-other", "Claude · other");
const dead: Owner = { kind: "claude", pid: 999_999, pidStart: "never", session: "gone", cwd: "/tmp", key: "claude:999999:never", label: "Claude · gone" };

const THEIR_SIM = "AAAAAAAA-1111-2222-3333-444444444444";
const MY_SIM = "BBBBBBBB-1111-2222-3333-444444444444";

function state(): State {
  const s: State = { version: 2, devices: {}, claims: {}, idleSince: {} };
  for (const [id, platform] of [[THEIR_SIM, "ios"], [MY_SIM, "ios"], ["emulator-5554", "android"], ["emulator-5556", "android"]] as const) {
    s.devices[id] = { id, platform, name: id, profile: platform === "ios" ? "slim" : "atd", startedAt: new Date().toISOString(), startedBy: me };
  }
  claim(s, THEIR_SIM, other);
  claim(s, "emulator-5554", other);
  claim(s, MY_SIM, me);
  return s;
}
const bash = (command: string): HookInput => ({ tool_name: "Bash", tool_input: { command } });
const allBooted = () => ({ ios: [THEIR_SIM, MY_SIM], android: ["emulator-5554", "emulator-5556"] });
const deny = (input: HookInput, booted = allBooted, s = state()) => judge(input, s, me, booted).deny;

describe("PreToolUse judge", () => {
  test("refuses a device another live session holds", () => {
    expect(deny(bash(`adb -s emulator-5554 shell input tap 10 10`))).toContain("claimed by Claude · other");
    expect(deny(bash(`xcrun simctl launch ${THEIR_SIM} com.example.app`))).toContain(THEIR_SIM);
    expect(deny(bash(`xcrun simctl launch ${THEIR_SIM.toLowerCase()} x`))).toBeDefined();
  });

  test("allows my own devices and unclaimed ones", () => {
    expect(deny(bash(`xcrun simctl install ${MY_SIM} app.app && adb -s emulator-5556 install a.apk`))).toBeUndefined();
  });

  test("allows read-only listing that mentions their id", () => {
    expect(deny(bash(`xcrun simctl list devices | grep ${THEIR_SIM}`))).toBeUndefined();
    expect(deny(bash(`adb devices | grep emulator-5554`))).toBeUndefined();
  });

  test("Gradle install / connected tests need ANDROID_SERIAL while someone else's emulator runs", () => {
    expect(deny(bash(`./gradlew :app:installDebug`))).toContain("ANDROID_SERIAL");
    expect(deny(bash(`./gradlew connectedDebugAndroidTest`))).toBeDefined();
    expect(deny(bash(`cd app && ./gradlew connectedCheck`))).toBeDefined();
    expect(deny(bash(`ANDROID_SERIAL=emulator-5556 ./gradlew installDebug`))).toBeUndefined();
    expect(deny(bash(`export ANDROID_SERIAL=emulator-5556 && ./gradlew installDebug`))).toBeUndefined();
    expect(deny(bash(`./gradlew unitTests assembleDebug installDist`))).toBeUndefined();
    expect(deny(bash(`./gradlew installDebug`), () => ({ ios: [], android: ["emulator-5556"] }))).toBeUndefined();
  });

  test("ANDROID_SERIAL pinned in an earlier segment covers bare adb", () => {
    const onlyTheirs = () => ({ ios: [], android: ["emulator-5554"] });
    expect(deny(bash(`adb shell ls`), onlyTheirs)).toBeDefined();
    expect(deny(bash(`export ANDROID_SERIAL=emulator-5556; adb shell ls`), onlyTheirs)).toBeUndefined();
  });

  test("adb kill-server is refused while another session's emulator runs", () => {
    expect(deny(bash(`adb kill-server`))).toContain("kill-server");
    expect(deny(bash(`adb kill-server && adb start-server`))).toBeDefined();
    expect(deny(bash(`adb kill-server`), () => ({ ios: [], android: ["emulator-5556"] }))).toBeUndefined();
  });

  test("xcodebuild test must name a UDID while someone else's sim is booted", () => {
    expect(deny(bash(`xcodebuild test -scheme App -destination 'platform=iOS Simulator,name=iPhone 17'`))).toContain("id=");
    expect(deny(bash(`xcodebuild test-without-building -destination "platform=iOS Simulator,OS=latest"`))).toBeDefined();
    expect(deny(bash(`xcodebuild test -scheme App -destination 'platform=iOS Simulator,id=${MY_SIM}'`))).toBeUndefined();
    expect(deny(bash(`xcodebuild test -destination id=${MY_SIM}`))).toBeUndefined();
    expect(deny(bash(`xcodebuild build -scheme App -destination 'generic/platform=iOS Simulator'`))).toBeUndefined();
  });

  test("a screenshot of an ATD emulator is refused (it would be black)", () => {
    expect(deny(bash(`adb -s emulator-5556 exec-out screencap -p > a.png`))).toContain("--webview");
    expect(deny({ tool_name: "mcp__mobile__mobile_take_screenshot", tool_input: { device: "emulator-5556" } })).toContain("google_atd");
    const s = state(); s.devices["emulator-5556"].profile = "gapis";
    expect(deny(bash(`adb -s emulator-5556 exec-out screencap -p > a.png`), allBooted, s)).toBeUndefined();
    expect(deny(bash(`adb -s emulator-5556 shell input tap 1 1`))).toBeUndefined();
  });

  test("slimdev itself is never blocked (it enforces claims)", () => {
    expect(deny(bash(`slimdev claim emulator-5554`))).toBeUndefined();
    expect(deny(bash(`~/.local/bin/slimdev ls`))).toBeUndefined();
  });

  test("a later segment is still checked", () => {
    expect(deny(bash(`echo hi && adb -s emulator-5554 shell ls`))).toBeDefined();
    expect(deny(bash(`X=$(adb -s emulator-5554 shell getprop)`))).toBeDefined();
  });

  test("simctl booted is refused while someone else's sim is booted", () => {
    expect(deny(bash(`xcrun simctl io booted screenshot /tmp/a.png`))).toContain("booted");
    expect(deny(bash(`xcrun simctl list devices booted`))).toBeUndefined();
    expect(deny(bash(`xcrun simctl io booted screenshot a.png`), () => ({ ios: [MY_SIM], android: [] }))).toBeUndefined();
  });

  test("adb with no serial is refused only when the lone emulator is theirs", () => {
    expect(deny(bash(`adb shell input keyevent 3`), () => ({ ios: [], android: ["emulator-5554"] }))).toContain("names no device");
    expect(deny(bash(`adb shell input keyevent 3`), () => ({ ios: [], android: ["emulator-5556"] }))).toBeUndefined();
    expect(deny(bash(`adb devices`), () => ({ ios: [], android: ["emulator-5554"] }))).toBeUndefined();
    expect(deny(bash(`echo "then run adb shell"`), () => ({ ios: [], android: ["emulator-5554"] }))).toBeUndefined();
  });

  test("maestro must name its device when others hold devices", () => {
    expect(deny(bash(`maestro test flow.yaml`))).toContain("--device");
    expect(deny(bash(`maestro --device emulator-5556 test flow.yaml`))).toBeUndefined();
    expect(deny(bash(`maestro test --device ${THEIR_SIM} flow.yaml`))).toBeDefined();
  });

  test("machine-wide stops are refused while others hold devices", () => {
    expect(deny(bash(`xcrun simctl shutdown all`))).toContain("every device");
    expect(deny(bash(`pkill -f qemu-system-aarch64`))).toBeDefined();
    expect(deny(bash(`killall Simulator`))).toBeDefined();
    expect(deny(bash(`xcrun simctl shutdown all`), () => ({ ios: [MY_SIM], android: ["emulator-5556"] }))).toBeUndefined();
  });

  test("heredoc bodies written to a file are data, not commands", () => {
    const lone = () => ({ ios: [], android: ["emulator-5554"] });
    const src = "cat >> src/x.ts <<'EOF'\nconst r = die(`adb shell ${args}`);\nadb shell input tap 1 1\nEOF\ngrep -n x src/x.ts";
    expect(deny(bash(src), lone)).toBeUndefined();
    expect(deny(bash("python3 - <<'EOF'\nprint('adb shell ls')\nEOF"), lone)).toBeUndefined();
  });

  test("a heredoc fed to a shell is still code", () => {
    const lone = () => ({ ios: [], android: ["emulator-5554"] });
    expect(deny(bash("bash <<'EOF'\nadb shell input keyevent 3\nEOF"), lone)).toBeDefined();
    expect(deny(bash("ssh host sh -s <<EOF\nadb shell ls\nEOF"), lone)).toBeDefined();
  });

  test("a data heredoc naming their device explicitly is still refused", () => {
    expect(deny(bash("python3 - <<'EOF'\nsubprocess.run(['adb','-s','emulator-5554','shell','ls'])\nEOF"))).toBeDefined();
  });

  test("serve-sim must name its simulator when others hold one", () => {
    expect(deny(bash(`npx -y serve-sim@0.1.47 gesture '[{"type":"begin","x":0.5,"y":0.5}]'`))).toContain("serve-sim");
    expect(deny(bash(`serve-sim button home -d ${MY_SIM}`))).toBeUndefined();
    expect(deny(bash(`serve-sim type hello -d ${THEIR_SIM}`))).toBeDefined();
    expect(deny(bash(`serve-sim --list`))).toBeUndefined();
  });

  test("MCP tool inputs are scanned for ids", () => {
    expect(deny({ tool_name: "mcp__mobile__mobile_use_device", tool_input: { device: "emulator-5554" } })).toBeDefined();
    expect(deny({ tool_name: "mcp__mobile__mobile_use_device", tool_input: { device: "emulator-5556" } })).toBeUndefined();
  });

  test("only device-related MCP tools are judged: a chat or tracker message naming an id is not refused", () => {
    expect(deny({ tool_name: "mcp__slack__slack_send_message", tool_input: { text: "emulator-5554 is flaky, see adb logcat" } })).toBeUndefined();
    expect(deny({ tool_name: "mcp__atlassian__createJiraIssue", tool_input: { summary: `Crash on ${THEIR_SIM}`, description: "simctl boot fails" } })).toBeUndefined();
    expect(deny({ tool_name: "mcp__mobile-mcp__mobile_click_on_screen_at_coordinates", tool_input: { device: "emulator-5554", x: 1, y: 1 } })).toContain("claimed by");
    expect(deny({ tool_name: "mcp__ios-simulator__ui_tap", tool_input: { udid: THEIR_SIM, x: 1, y: 1 } })).toContain("claimed by");
    expect(deny({ tool_name: "mcp__maestro__run_flow", tool_input: { device_id: "emulator-5554" } })).toBeDefined();
  });

  test("a claim whose agent exited does not block", () => {
    const s = state();
    s.claims["emulator-5554"].owner = dead;
    expect(deny(bash(`adb -s emulator-5554 shell ls`), allBooted, s)).toBeUndefined();
  });

  test("a user takeover blocks the agent, and says so", () => {
    const s = state();
    claim(s, MY_SIM, humanOwner(), { force: true });
    expect(deny(bash(`xcrun simctl launch ${MY_SIM} x`), allBooted, s)).toContain("the user");
  });

  test("unrelated commands are not inspected at all", () => {
    let called = false;
    judge(bash("git status && ls -la"), state(), me, () => { called = true; return allBooted(); });
    expect(called).toBe(false);
  });

  test("an id inside a quoted string of an unrelated command is prose, not a target", () => {
    expect(deny(bash(`echo "Stop emulator-5554? It is idle; nobody used it"`))).toBeUndefined();
    expect(deny(bash(`git commit -m "fix black screenshots on emulator-5554 and ${THEIR_SIM}"`))).toBeUndefined();
    expect(deny(bash(`printf 'checking emulator-5554 | next one'`))).toBeUndefined();
    // Quoted text that reads as device code (names adb, simctl, --device…) still counts: better a refusal than a hijack.
    expect(deny(bash(`python3 -c 'import os; os.system("adb -s emulator-5554 shell ls")'`))).toBeDefined();
    // …but not as an argument to a host-only command: echo only prints the text.
    expect(deny(bash(`echo 'run adb -s emulator-5554 shell ls'`))).toBeUndefined();
  });

  test("an id still counts when the command acts on a device", () => {
    expect(deny(bash(`./run-tests.sh emulator-5554`))).toBeDefined();
    expect(deny(bash(`python3 -c "import subprocess; subprocess.run(['adb','-s','emulator-5554','shell','ls'])"`))).toBeDefined();
    expect(deny(bash(`adb -s "emulator-5554" shell ls`))).toBeDefined();
    expect(deny(bash(`maestro --device "${THEIR_SIM}" test flow.yaml`))).toBeDefined();
  });

  test("reading host files named after a claimed device is never refused (regression)", () => {
    const exact = `LD="\${TMPDIR:-/tmp}/slimdev"; ls -lat "$LD"; for f in emulator-5554 emulator-5558; do rg -n -i 'error' "$LD/$f.log"; done; jq '.claims' ~/.cache/slimdev/state.json`;
    expect(deny(bash(exact))).toBeUndefined();
    // The same with the claimed device as emulator-5558 (the incident's id).
    const s = state();
    s.devices["emulator-5558"] = { ...s.devices["emulator-5556"], id: "emulator-5558" };
    claim(s, "emulator-5558", other);
    expect(judge(bash(exact), s, me, allBooted)).toEqual({ touched: [] });
    for (const cmd of [
      `tail -50 "$TMPDIR/slimdev/emulator-5554.log"`,
      `rg -n error /tmp/slimdev/emulator-5554.log | head`,
      `grep emulator-5554 ~/.cache/slimdev/state.json`,
      `jq '.claims["emulator-5554"]' ~/.cache/slimdev/state.json`,
      `cat ~/Library/Developer/CoreSimulator/Devices/${THEIR_SIM}/device.plist`,
      `ls -la ~/Library/Developer/CoreSimulator/Devices/${THEIR_SIM}`,
      `stat /tmp/shots/emulator-5554.png && file /tmp/shots/emulator-5554.png && wc -c /tmp/x/emulator-5554.json`,
      `echo emulator-5554; printf '%s\n' ${THEIR_SIM}`,
      `less /tmp/slimdev/emulator-5554.log`,
      `for id in emulator-5554 ${THEIR_SIM}; do echo "$id"; done`,
      `if grep -q emulator-5554 /tmp/x; then echo yes; fi`,
      `python3 scripts/plot.py /tmp/slimdev/emulator-5554.log`,
    ]) expect([cmd, deny(bash(cmd))]).toEqual([cmd, undefined]);
    // File tools and non-device tool calls naming a log are not device actions either.
    expect(deny({ tool_name: "Read", tool_input: { file_path: "/tmp/slimdev/emulator-5554.log" } })).toBeUndefined();
    expect(deny({ tool_name: "Grep", tool_input: { pattern: "emulator-5554", path: "/tmp/slimdev" } })).toBeUndefined();
    // Reading a log names no device: no attribution either.
    expect(judge(bash(`cat /tmp/slimdev/emulator-5556.log`), state(), me, allBooted).touched).toEqual([]);
  });

  test("real device commands to a claimed id are still refused", () => {
    for (const cmd of [
      `adb -s emulator-5554 shell input tap 1 1`,
      `for f in emulator-5554; do adb -s $f shell ls; done`,
      `ID=emulator-5554; adb -s "$ID" install app.apk`,
      `LD=/tmp/slimdev; rg error "$LD/emulator-5556.log"; adb -s emulator-5554 logcat -d > /tmp/emulator-5554.txt`,
      `if adb -s emulator-5554 shell true; then echo up; fi`,
      `(cd app && adb -s emulator-5554 install x.apk)`,
      `xcrun simctl io ${THEIR_SIM} screenshot /tmp/a.png`,
      `simctl boot ${THEIR_SIM}`,
      `maestro --device emulator-5554 test flow.yaml`,
      `maestro test --udid ${THEIR_SIM} flow.yaml`,
      `idb ui tap --udid ${THEIR_SIM} 10 10`,
      `flutter run -d emulator-5554`,
      `ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest`,
      `export ANDROID_SERIAL=emulator-5554; ./gradlew installDebug`,
      `telnet localhost 5554`,
      `rm -rf ~/Library/Developer/CoreSimulator/Devices/${THEIR_SIM}`,
      `echo emulator-5554 | xargs -I{} adb -s {} reboot`,
    ]) expect([cmd, deny(bash(cmd))]).toEqual([cmd, expect.stringContaining("claimed by")]);
    expect(deny({ tool_name: "mcp__mobile__mobile_click", tool_input: { device: "emulator-5554", x: 1, y: 1 } })).toContain("claimed by");
  });

  test("a heredoc note mentioning an id is not refused; a script driving it is", () => {
    expect(deny(bash("cat > notes.md <<'EOF'\nemulator-5554 was slow today\nEOF"))).toBeUndefined();
    expect(deny(bash("cat > run.sh <<'EOF'\nadb -s emulator-5554 shell ls\nEOF"))).toBeDefined();
  });

  test("a UUID nobody knows (a scratchpad path) costs no device listing and no owner lookup", () => {
    let listed = false;
    const v = judge(bash("cat /tmp/claude/9F1C2D3E-1111-2222-3333-444455556666/scratchpad/x.md"), state(), () => { throw new Error("owner looked up"); }, () => { listed = true; return allBooted(); });
    expect(v).toEqual({ touched: [] });
    expect(listed).toBe(false);
    expect(worthJudging("cat /tmp/9F1C2D3E-1111-2222-3333-444455556666/x", state())).toBe(false);
    expect(worthJudging(`adb -s emulator-5556 shell ls`, state())).toBe(true);
    expect(worthJudging(`open ${MY_SIM.toLowerCase()}`, state())).toBe(true);
  });

  test("deviceText blanks quoted prose but keeps quoted device code", () => {
    expect(deviceText(`echo "emulator-5554"`)).toBe(`echo ""`);
    expect(deviceText(`foo "adb -s emulator-5554"`)).toContain("emulator-5554");
    expect(deviceText(`adb -s "emulator-5554" shell`)).toContain("emulator-5554");
  });

  test("touched devices are reported for attribution", () => {
    expect(judge(bash(`adb -s emulator-5556 shell ls`), state(), me, allBooted).touched).toEqual(["emulator-5556"]);
  });
});

describe("claims", () => {
  test("an agent cannot take another agent's device, even with force", () => {
    const s = state();
    expect(() => claim(s, "emulator-5554", me)).toThrow(ClaimConflict);
    expect(() => claim(s, "emulator-5554", me, { force: true })).toThrow(ClaimConflict);
  });

  test("a human can take a device back with force", () => {
    const s = state();
    expect(() => claim(s, "emulator-5554", humanOwner())).toThrow(ClaimConflict);
    expect(claim(s, "emulator-5554", humanOwner(), { force: true }).owner.kind).toBe("human");
  });

  test("the same process under a new session id (/clear) still owns its claim", () => {
    const s = state();
    const afterClear = { ...me, session: "session-after-clear" };
    expect(() => claim(s, MY_SIM, afterClear)).not.toThrow();
    expect(() => release(s, MY_SIM, afterClear)).not.toThrow();
  });

  test("dead claims are dropped and marked idle", () => {
    const s = state();
    s.claims["emulator-5554"].owner = dead;
    expect(dropDeadClaims(s)).toEqual(["emulator-5554"]);
    expect(s.idleSince["emulator-5554"]).toBeDefined();
  });
});

test("segments splits on shell separators", () => {
  expect(segments("a && b || c; d | e\nf $(g) `h`")).toEqual(["a", "b", "c", "d", "e", "f", "g)", "h"]);
});

test("segments keeps quoted separators, splits substitutions inside double quotes, drops comments", () => {
  expect(segments(`echo "a; b | c" && adb devices`)).toEqual([`echo "a; b | c"`, "adb devices"]);
  expect(segments(`echo 'x && y'`)).toEqual([`echo 'x && y'`]);
  expect(segments(`echo "now: $(adb -s emulator-5554 shell date)"`)[1]).toStartWith("adb -s emulator-5554");
  expect(segments("ls # don't adb shell\nadb devices")).toEqual(["ls", "adb devices"]);
});
