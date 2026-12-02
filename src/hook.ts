// Claude Code hooks.
//
//   PreToolUse   — refuse a tool call that would act on a device another live session holds,
//                  and attribute an unclaimed slimdev device to the session that touches it.
//   SessionEnd   — release this session's claims and stop the devices it started.
//
// It runs before every Bash call, so the common case (no device mentioned) must exit fast and
// silent. It never blocks on its own failure: a broken hook must not break every session.
import { claim, heldByOther, liveClaim, reapNotice, releaseAllOf } from "./claims";
import { currentOwner, sameOwner, type Owner } from "./owner";
import { markUsed, readState, USE_WRITE_MS, withState, type State } from "./state";
import { ago, log } from "./util";

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  reason?: string;
}

const UDID = /\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/gi;
const SERIAL = /\bemulator-\d{4,5}\b/g;
/** Worth loading the state for at all. */
const INTERESTING = /emulator|[0-9A-F]{8}-[0-9A-F]{4}-|\bsimctl\b|\badb\b|\bmaestro\b|\bmobile|qemu|Simulator|launchd_sim|serve-sim|gradle|xcodebuild|\b(?:telnet|nc|ncat)\s+(?:-\S+\s+)*(?:localhost|127\.0\.0\.1)\s+55\d\d/i;

/** Start of a simple command: optional `VAR=value` assignments, `env`, `exec`, `time`. */
const LEAD = String.raw`^\s*(?:(?:env|exec|time|command)\s+)*(?:\w+=\S*\s+)*`;

/**
 * Commands that act on a device when they name one: device ids in their arguments, quoted or
 * not, count. For any other command an id inside a quoted string is prose (a commit message, a
 * note, `echo "… emulator-5556 …"`), not a target, and is ignored.
 */
const DEVICE_TOOL = /^\s*(?:(?:env|exec|time|command|sudo)\s+)*(?:\w+=\S*\s+)*(?:\S*\/)?(?:adb|emulator|xcrun|simctl|maestro|gradlew?|xcodebuild|serve-sim|npx\s+(?:-y\s+)?serve-sim\S*|idb|scrcpy|flutter|appium|detox|fastlane|ios-deploy)(?![\w.-])/;
/** Words that make a quoted string or a heredoc body code that drives a device. */
const DEVICE_WORD = /\b(?:adb|simctl|maestro|xcodebuild|serve-sim|idb|scrcpy|appium|detox|uiautomator|screencap|ANDROID_SERIAL|udid|-destination)\b|--device\b/i;

/** The text of `part` with every quoted string that does not look like device code blanked out. */
export function deviceText(part: string): string {
  if (DEVICE_TOOL.test(part)) return part;
  return part.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => (DEVICE_WORD.test(q) ? q : '""'));
}

/** Segments that only read the device list, never act on a device. */
const READ_ONLY = /^\s*(?:xcrun\s+)?simctl\s+list\b|^\s*adb\s+devices\b/;

/**
 * Commands that read, list or print host files and text: a device id in their arguments is a log
 * name (`$TMPDIR/slimdev/emulator-5558.log`), a pattern or prose, never a device they act on.
 */
const HOST_ONLY = /^\s*(?:(?:env|exec|time|command|sudo|nice)\s+)*(?:\w+=\S*\s+)*(?:\S*\/)?(?:rg|grep|egrep|fgrep|cat|bat|tail|head|less|more|ls|eza|tree|jq|yq|stat|file|wc|echo|printf|sed|awk|sort|uniq|cut|tr|column|find|fd|du|df|diff|cd|pushd|test|\[|basename|dirname|realpath|readlink|mkdir|touch|tee|open|code|cursor|md5|shasum|xxd|strings)(?![\w.-])/;

/** Shell keywords that can open a simple command: `for …; do adb …`, `if adb …; then …`, `(cd x`. */
const KEYWORDS = /^\s*(?:(?:do|then|else|elif|if|while|until)\s+|[!{(]\s*)+/;
export const stripKeywords = (part: string) => part.replace(KEYWORDS, "");

/** A device id that is part of a file name or path: `…/emulator-5558.log`, `/Devices/<udid>/data`. */
const IN_PATH = /(?<=\/)(?:[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|emulator-\d{4,5})|(?:[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|emulator-\d{4,5})(?=\.[A-Za-z][\w]{0,5}\b)/gi;
/** `text` with ids inside file paths and names blanked: they name files, not devices. */
export const maskPaths = (text: string) => text.replace(IN_PATH, "");

/** Deleting or moving a simulator's own data directory acts on the device, path or not. */
const SIM_DATA = /^\s*(?:sudo\s+)?(?:rm|mv|rsync|ditto)\b.*CoreSimulator\/Devices\//;

/** slimdev verbs that act on a device (slimdev enforces their claims itself). */
const SLIMDEV_ACT = /^\s*(?:\S*\/)?slimdev\s+(?:tap|swipe|type|button|shot|window|claim|down|release|adopt|android\s+(?:slim|unslim))\b/;

/** The emulator console: `telnet localhost 5554` / `nc localhost 5554` act on emulator-5554. */
const CONSOLE = /^\s*(?:telnet|nc|ncat)\s+(?:-\S+\s+)*(?:localhost|127\.0\.0\.1)\s+(\d{4,5})\b/;

/**
 * MCP and other non-Bash tools are judged only when their name says they drive a device
 * (mobile-mcp, an iOS simulator or Android server, Maestro, Appium, Xcode). A Slack, Jira or docs
 * tool whose text merely mentions a device id is not acting on it.
 */
export const DEVICE_MCP = /(?:^|[_\-.])(?:ios|adb)(?:$|[_\-.])|mobile|simulator|emulator|android|maestro|appium|xcode|device/i;

/** File tools never act on a device, whatever ids their paths or patterns contain. */
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "NotebookRead", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "TodoWrite"]);

/**
 * True when a simple command acts on a device: a device tool runs (adb, simctl, maestro, Gradle,
 * flutter, …), a quoted or inline script calls one, ANDROID_SERIAL pins one, the emulator console
 * opens, or a slimdev device verb runs. Readers of host files (rg, cat, ls, jq …) never do.
 */
export function actsOnDevice(part: string): boolean {
  const p = stripKeywords(part);
  if (SLIMDEV_ACT.test(p)) return true;
  if (/^\s*(?:\S*\/)?slimdev\b/.test(p) || HOST_ONLY.test(p) || READ_ONLY.test(p)) return false;
  if (DEVICE_TOOL.test(p) || DEVICE_WORD.test(deviceText(p)) || CONSOLE.test(p) || SIM_DATA.test(p)) return true;
  // Any other program handed a device id as an argument (`./run-tests.sh emulator-5554`) is taken
  // to act on it; a loop list or a plain assignment only does through a later device command.
  return !NOT_A_COMMAND.test(p) && refsIn(maskPaths(deviceText(p))).length > 0;
}

/** Segments that run no program: loop headers and assignments. */
const NOT_A_COMMAND = /^\s*(?:for|case|select|export|local|declare|readonly|typeset)\b|^\s*(?:\w+=\S*\s*)+$/;

export interface Verdict { deny?: string; touched: string[] }

/** Split a shell command into simple commands (good enough: we only need to find verbs). */
export function segments(cmd: string): string[] {
  // Quote-aware: a ";" or "|" inside a quoted string is text, not a separator. A substitution
  // ($(…) or backticks) still runs inside double quotes, so it starts a segment there too.
  const out: string[] = [];
  let cur = "", q: "'" | '"' | undefined;
  const push = () => { out.push(cur); cur = ""; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], two = cmd.slice(i, i + 2);
    if (q === "'") { cur += c; if (c === "'") q = undefined; continue; }
    if (c === "\\" && i + 1 < cmd.length) { cur += c + cmd[i + 1]; i++; continue; }
    if (q === '"') {
      if (c === '"') { q = undefined; cur += c; }
      else if (two === "$(") { push(); i++; }
      else if (c === "`") push();
      else cur += c;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]))) { while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (two === "&&" || two === "||" || two === "$(") { push(); i++; continue; }
    if (c === ";" || c === "|" || c === "\n" || c === "`") { push(); continue; }
    cur += c;
  }
  push();
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Pull heredoc bodies out of a command. A body fed to a shell (`bash <<EOF`) is code and stays;
 * any other body (`cat > f.ts <<EOF`, `python3 - <<EOF`) is data — source code that merely
 * mentions `adb shell` must not read as an adb call — and is returned separately so it is only
 * checked for explicit device ids.
 */
export function splitHeredocs(cmd: string): { code: string; data: string } {
  const lines = cmd.split("\n");
  const code: string[] = [], data: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    code.push(line);
    const m = line.match(/<<-?\s*(['"]?)(\w+)\1/);
    if (!m) continue;
    const shell = /(?:^|[\s;&|(])(?:\S*\/)?(?:ba|z|da|k)?sh\b(?!\S)/.test(line.slice(0, m.index));
    const end = lines.findIndex((l, j) => j > i && l.trim() === m[2]);
    if (end < 0) continue;
    (shell ? code : data).push(...lines.slice(i + 1, end));
    code.push(lines[end]);
    i = end;
  }
  return { code: code.join("\n"), data: data.join("\n") };
}

const refsIn = (text: string) => [
  ...new Set([...(text.match(UDID) ?? []).map((u) => u.toUpperCase()), ...(text.match(SERIAL) ?? [])]),
];

export interface Booted { ios: string[]; android: string[] }

/** Pure decision, so it can be tested without a session. `booted` is only called when needed. */
export function judge(input: HookInput, s: State, meIn: Owner | (() => Owner), bootedFn: () => Booted): Verdict {
  let cache: Booted | undefined;
  const booted = () => (cache ??= bootedFn());
  // Who is asking costs a process-tree walk when CLAUDE_PID is unset: only when a claim is at stake.
  let meCache: Owner | undefined;
  const me = () => (meCache ??= typeof meIn === "function" ? meIn() : meIn);
  const isBash = input.tool_name === "Bash";
  if (FILE_TOOLS.has(input.tool_name ?? "")) return { touched: [] };
  if (!isBash && !DEVICE_MCP.test(input.tool_name ?? "")) return { touched: [] };
  const text = isBash ? String(input.tool_input?.command ?? "") : JSON.stringify(input.tool_input ?? {});
  if (!INTERESTING.test(text)) return { touched: [] };

  const foreign = (id: string) => (s.claims[id] ? heldByOther(s, id, me()) : undefined);
  const describe = (id: string) => {
    const c = foreign(id)!;
    const who = c.owner.kind === "human" ? "the user (taken over from the dashboard)" : c.owner.label;
    return `${id} is claimed by ${who} for ${ago(c.since)}.`;
  };
  const advice = "Boot your own with `slimdev ios up` / `slimdev android up` (it prints the id to use), or pick one from `slimdev ls` that is idle.";
  const touched: string[] = [];

  const { code, data } = isBash ? splitHeredocs(text) : { code: text, data: "" };
  // A data heredoc is code that drives a device only if it says so (a script calling adb); a
  // note or a doc that mentions an id is not.
  if (DEVICE_WORD.test(data)) for (const id of refsIn(data)) {
    if (foreign(id)) return { deny: `${describe(id)} ${advice}`, touched };
  }
  // Only ids this machine knows count as devices: anything else is a UUID in a path or a log.
  const known = (id: string) => !!s.devices[id] || !!s.claims[id] || booted().ios.includes(id) || booted().android.includes(id);
  const parts = isBash ? segments(code).map(stripKeywords) : [code];
  // `export ANDROID_SERIAL=…` in an earlier segment pins every later adb and Gradle call.
  const serialPinned = /\bANDROID_SERIAL=\S/.test(code);
  // Ids count only in a command that acts on a device somewhere: then an id in a variable or a
  // loop list (`ID=emulator-5554; adb -s $ID …`) is a target. In a command that only reads host
  // files (`for f in emulator-5554; do rg error "$LD/$f.log"; done`) no id is a target.
  const acts = !isBash || parts.some(actsOnDevice);
  // `echo emulator-5554 | xargs -I{} adb -s {} …`: what a reader prints becomes a device target.
  const fedToDevice = isBash && /\|\s*(?:xargs|parallel)\b[^;&|]*?\b(?:adb|simctl|maestro|idb|flutter|xcodebuild)\b/.test(code);
  for (const part of parts) {
    // slimdev enforces claims itself.
    if (/^\s*(?:\S*\/)?slimdev\b/.test(part)) continue;
    const consolePort = isBash ? part.match(CONSOLE)?.[1] : undefined;
    const raw = [
      ...refsIn(SIM_DATA.test(part) ? part : maskPaths(isBash ? deviceText(part) : part)),
      ...(consolePort ? [`emulator-${Number(consolePort) - (Number(consolePort) % 2)}`] : []),
    ];
    const reader = isBash && !fedToDevice && (READ_ONLY.test(part) || HOST_ONLY.test(part));
    if (raw.length && (reader || !acts)) continue;
    // Claimed ids decide at once; an unknown id costs a look at what is booted only when the
    // command is a device tool (a UUID in a scratchpad path must not cost a simctl call).
    const refs = raw.filter((id) => s.claims[id] || s.devices[id] || ((!isBash || DEVICE_TOOL.test(part)) && known(id)));
    for (const id of refs) {
      if (foreign(id)) return { deny: `${describe(id)} ${advice}`, touched };
      touched.push(id);
    }
    // The ATD image draws no frames: a screenshot of it is a black PNG that reads as a broken app.
    const shooting = isBash ? /\bscreencap\b|\bscreenshot\b|\bscreenrecord\b/.test(part) : /screenshot|screen_?record/i.test(input.tool_name ?? "");
    const atd = shooting && refs.find((id) => s.devices[id]?.profile === "atd");
    if (atd) return { deny: `${atd} runs the google_atd image, which draws no frames: this would capture a black screen. Boot one with \`slimdev android up --webview\` for screenshots.`, touched };
    if (!isBash) continue;
    // Implicit targets: commands that pick "the" device for you.
    if (new RegExp(`${LEAD}(?:xcrun\\s+)?simctl\\s+(?!list\\b)\\S+.*\\bbooted\\b`).test(part)) {
      const taken = booted().ios.filter(foreign);
      if (taken.length) return { deny: `\`booted\` can land on ${taken.join(", ")}, which another session holds. ${describe(taken[0])} Name your own UDID instead of \`booted\`.`, touched };
    }
    // Machine-wide stops take everyone's devices down with yours.
    if (new RegExp(`${LEAD}(?:xcrun\\s+)?simctl\\s+(shutdown|erase|delete)\\s+all\\b`).test(part)
      || new RegExp(`${LEAD}(?:sudo\\s+)?(pkill|killall)\\b.*\\b(qemu|emulator|Simulator|launchd_sim)`).test(part)) {
      const taken = [...booted().ios, ...booted().android].filter(foreign);
      if (taken.length) return { deny: `That stops every device on the Mac, including ${taken.join(", ")} held by other sessions. ${describe(taken[0])} Stop your own with \`slimdev down\`.`, touched };
    }
    // kill-server drops every session's adb connection, not just yours.
    if (new RegExp(`${LEAD}(?:\\S*/)?adb\\s+(?:-\\w+\\s+\\S+\\s+)*kill-server\\b`).test(part)) {
      const taken = booted().android.filter(foreign);
      if (taken.length) return { deny: `\`adb kill-server\` disconnects every emulator on the Mac, including ${taken.join(", ")} held by other sessions. ${describe(taken[0])} Leave the server running; if adb is stuck, \`adb -s <your id> reconnect\`.`, touched };
    }
    // Gradle install and connected-test tasks deploy to every connected device unless ANDROID_SERIAL names one.
    if (new RegExp(`${LEAD}(?:\\S*/)?gradlew?\\b`).test(part) && !serialPinned
      && /(?:^|[\s:])(?:connected\w*(?:AndroidTest|Check)|install(?!Dist\b)[A-Z]\w*)\b/.test(part)) {
      const taken = booted().android.filter(foreign);
      if (taken.length) return { deny: `This Gradle task installs on every connected device, including ${taken.join(", ")} held by other sessions. ${describe(taken[0])} Prefix it with \`ANDROID_SERIAL=<your id>\`.`, touched };
    }
    // xcodebuild test picks a simulator by name or OS unless the destination names a UDID.
    if (new RegExp(`${LEAD}(?:xcrun\\s+)?xcodebuild\\b`).test(part) && /\btest(?:-without-building)?\b/.test(part)
      && /-destination\b/.test(part) && !/-destination\s+(?:'[^']*|"[^"]*|\S*)\bid=/.test(part)) {
      const taken = booted().ios.filter(foreign);
      if (taken.length) return { deny: `This xcodebuild destination picks a simulator by name or OS and can land on ${taken.join(", ")}, which another session holds. ${describe(taken[0])} Use \`-destination id=<your udid>\`.`, touched };
    }
    // adb with no serial (or -e) talks to the only emulator; with several it refuses by itself.
    if (new RegExp(`${LEAD}(?:\\S*/)?adb\\b`).test(part) && !serialPinned && !/\s-s\s+\S+/.test(part)
      && !/\badb\s+(devices|version|help|start-server|kill-server)\b/.test(part)
      && booted().android.length === 1 && foreign(booted().android[0])) {
      const only = booted().android[0];
      return { deny: `This adb call names no device, and the only running emulator is ${only}. ${describe(only)} ${advice}`, touched };
    }
    // serve-sim without -d acts on whichever simulator is booted.
    if (new RegExp(`${LEAD}(?:npx\\s+(?:-y\\s+)?)?(?:\\S*/)?serve-sim(?:@\\S+)?\\s+(gesture|button|type|rotate|tap|camera|ca-debug|memory-warning|repair-input|fold)\\b`).test(part)
      && !/\s(-d|--device)\s+\S+/.test(part)) {
      const taken = booted().ios.filter(foreign);
      if (taken.length) return { deny: `serve-sim without -d can land on ${taken.join(", ")}, which another session holds. ${describe(taken[0])} Use \`slimdev tap|swipe|type|button <your id>\`, or pass -d <your udid>.`, touched };
    }
    if (new RegExp(`${LEAD}(?:\\S*/)?maestro\\s+(test|studio|record|hierarchy)\\b`).test(part) && !/--(device|udid)\b/.test(part)) {
      const all = [...booted().ios, ...booted().android];
      const taken = all.filter(foreign);
      if (taken.length) return { deny: `maestro without --device picks any booted device, and ${taken.join(", ")} belongs to another session. ${describe(taken[0])} Pass --device <your id>.`, touched };
    }
  }
  return { touched };
}

async function readInput(): Promise<HookInput> {
  const raw = await Bun.stdin.text();
  return raw.trim() ? JSON.parse(raw) : {};
}

/** The hook's answer: a refusal, or extra context for the model (a reap notice), or nothing. */
export function hookOutput(deny: string | undefined, notice: { text: string; hit: boolean } | undefined): object | undefined {
  if (deny) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `slimdev: ${deny}${notice ? ` Also: ${notice.text}` : ""}` } };
  if (notice?.hit) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `slimdev: ${notice.text}` } };
  if (notice) return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `slimdev: ${notice.text}` } };
  return undefined;
}

export async function preToolUse() {
  let input: HookInput;
  try { input = await readInput(); } catch { return; }
  const text = JSON.stringify(input.tool_input ?? {});
  if (!INTERESTING.test(text)) return;
  const s = readState();
  let owner: Owner | undefined;
  const me = () => (owner ??= currentOwner({ session: input.session_id, cwd: input.cwd }));
  // A device of this session that gc stopped for being unused: tell it once, on its next device command.
  const notice = Object.keys(s.reaped ?? {}).length ? reapNotice(s, me(), refsIn(text)) : undefined;
  if (notice) withState((st) => { for (const id of notice.ids) if (st.reaped?.[id] && sameOwner(st.reaped[id].owner, me())) delete st.reaped[id]; });
  const answer = (deny?: string) => { const o = hookOutput(deny, notice); if (o) process.stdout.write(JSON.stringify(o) + "\n"); };
  if (!Object.keys(s.claims).length && !Object.keys(s.devices).length) return answer();
  if (!worthJudging(text, s)) return answer();
  const { bootedSims } = await import("./ios");
  const { adbSerials } = await import("./android");
  const v = judge(input, s, me, () => ({ ios: bootedSims().map((d) => d.udid), android: adbSerials() }));
  answer(v.deny);
  if (v.deny || notice?.hit) return;
  // Attribution: a device slimdev started that nobody holds becomes yours when you touch it.
  const adoptable = v.touched.filter((id) => s.devices[id] && !s.devices[id].stopping && !liveClaim(s, id));
  const used = v.touched.filter((id) => !(Date.now() - Date.parse(s.lastUsed?.[id] ?? "") < USE_WRITE_MS));
  if (adoptable.length || used.length) {
    withState((st) => {
      for (const id of adoptable) if (!liveClaim(st, id)) claim(st, id, me());
      for (const id of used) markUsed(st, id);
    });
  }
}

/** Tools that pick a device for you (no id needed to land on someone else's). */
const IMPLICIT = /\b(?:simctl|adb|gradlew?|xcodebuild|serve-sim|maestro|pkill|killall)\b/;

/**
 * The hook's fast path: a call is worth judging only if it names a device this state knows,
 * or runs a tool that picks one implicitly. A UUID in a path (a scratchpad dir, a build id) is
 * neither, and costs no owner lookup, no booted-device listing and no state write.
 */
export function worthJudging(text: string, s: State): boolean {
  if (IMPLICIT.test(text) || /\b(?:telnet|nc|ncat)\s+(?:-\S+\s+)*(?:localhost|127\.0\.0\.1)\s+\d{4,5}\b/.test(text)) return true;
  return refsIn(text).some((id) => !!s.devices[id] || !!s.claims[id]);
}


export async function sessionEnd() {
  let input: HookInput;
  try { input = await readInput(); } catch { return; }
  // `/clear` keeps the process, and the claim is keyed on the process: nothing to hand over.
  if (input.reason === "clear") return;
  const me = currentOwner({ session: input.session_id, cwd: input.cwd });
  const released = withState((s) => releaseAllOf(s, me));
  if (!released.length) return;
  // Stop the devices this session started once nobody else holds them; others just go idle.
  const { stopStartedBy } = await import("./commands");
  stopStartedBy(me, released);
}

export function logHookFailure(e: unknown) {
  log(`hook error (ignored): ${e instanceof Error ? e.message : String(e)}`);
}
