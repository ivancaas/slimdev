// Who the caller is (owner.ts), slimdev setup's edits to settings.json, and dash.json trust.
import { describe, expect, test } from "bun:test";
import { claim, dropDeadClaims, liveClaim } from "../src/claims";
import { dashTrusted, dashUrl } from "../src/dashfile";
import { pageAuthorized } from "../src/dash/server";
import { ancestorIn, isAlive, isClaudeCommand, isCodexCommand, parseProcTable, resolveOwner, sameOwner, type OwnerInputs } from "../src/owner";
import { isOurs, parseSettings, removeHook, shellQuote, upsertHook } from "../src/setup";
import type { State } from "../src/state";

describe("agent process detection", () => {
  test("Claude Code by its full command: native build, npm install, plain claude", () => {
    expect(isClaudeCommand("/Users/a/.local/share/claude/versions/2.1.334 --resume")).toBe(true);
    expect(isClaudeCommand("node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js")).toBe(true);
    expect(isClaudeCommand("claude")).toBe(true);
    expect(isClaudeCommand("/usr/local/bin/claude -c")).toBe(true);
    expect(isClaudeCommand("/bin/zsh -c cd /work/claude-notes && make")).toBe(false);
    expect(isClaudeCommand("node server.js")).toBe(false);
  });

  test("Codex by its command", () => {
    expect(isCodexCommand("/opt/homebrew/bin/codex exec")).toBe(true);
    expect(isCodexCommand("node /x/node_modules/@openai/codex/bin/codex.js")).toBe(true);
    expect(isCodexCommand("codex-cli")).toBe(true);
    expect(isCodexCommand("/bin/zsh")).toBe(false);
  });

  test("the nearest matching ancestor, never the process itself", () => {
    const table = parseProcTable([
      "  1     0 /sbin/launchd",
      " 50     1 /Users/a/.local/share/claude/versions/2.1.334",
      " 60    50 /bin/zsh -c slimdev ls",
      " 70    60 /Users/a/.local/bin/slimdev ls",
    ].join("\n"));
    expect(ancestorIn(table, isClaudeCommand, 70)).toBe(50);
    expect(ancestorIn(table, isCodexCommand, 70)).toBeUndefined();
    expect(ancestorIn(table, (c) => c.includes("slimdev"), 70)).toBe(60);
  });
});

describe("currentOwner logic (resolveOwner)", () => {
  const inputs = (env: Record<string, string>, pid?: number, session?: string): OwnerInputs => ({ env, session, cwd: "/work/my-app", ancestor: () => pid });
  const make = {
    agentOwner: (kind: "claude" | "codex", pid: number, session: string | undefined, cwd: string) => ({ kind, pid, pidStart: "T", session, cwd, key: `${kind}:${pid}:T`, label: kind }),
    sessionOwner: (kind: "claude" | "codex", session: string | undefined, cwd: string) => ({ kind, session, cwd, key: `${kind}:session:${session || "unknown"}`, label: kind }),
    humanOwner: (cwd = "/") => ({ kind: "human" as const, key: "human:me", cwd, label: "You" }),
  };

  test("CLAUDE_PID keys the owner on that process", () => {
    expect(resolveOwner(inputs({ CLAUDE_PID: "4242", CLAUDE_CODE_SESSION_ID: "abc" }), make).key).toBe("claude:4242:T");
  });

  test("without CLAUDE_PID the Claude ancestor is found by command", () => {
    expect(resolveOwner(inputs({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc" }, 50), make).key).toBe("claude:50:T");
  });

  test("a known session with no process found stays an agent, keyed on the session: never the human", () => {
    const o = resolveOwner(inputs({ CLAUDE_CODE_SESSION_ID: "abc" }), make);
    expect(o).toMatchObject({ kind: "claude", key: "claude:session:abc" });
    // The hook passes the payload's session id.
    expect(resolveOwner(inputs({}, undefined, "from-hook"), make)).toMatchObject({ kind: "claude", key: "claude:session:from-hook" });
    expect(resolveOwner(inputs({ CLAUDECODE: "1" }), make).kind).toBe("claude");
    expect(resolveOwner(inputs({ CODEX_THREAD_ID: "t1" }), make)).toMatchObject({ kind: "codex", key: "codex:session:t1" });
  });

  test("no agent variables: the human", () => {
    expect(resolveOwner(inputs({ HOME: "/Users/a" }, 50), make).kind).toBe("human");
  });

  test("a session-keyed owner counts as alive (its claim is not dropped) and matches its own session", () => {
    const owner = { kind: "claude" as const, session: "abc", cwd: "/w", key: "claude:session:abc", label: "Claude" };
    expect(isAlive(owner)).toBe(true);
    const s: State = { version: 2, devices: {}, claims: {}, idleSince: {} };
    claim(s, "dev-1", owner);
    expect(dropDeadClaims(s)).toEqual([]);
    expect(liveClaim(s, "dev-1")).toBeDefined();
    expect(sameOwner(owner, { ...owner, pid: 99, pidStart: "x", key: "claude:99:x" })).toBe(true);
    // An agent with a pid but no start time is still judged by its process.
    expect(isAlive({ kind: "claude", key: "claude:999999:", pid: 999_999, pidStart: "" })).toBe(false);
  });
});

describe("setup: settings.json edits", () => {
  const bin = "/Users/Jane Doe/.local/bin/slimdev";

  test("shellQuote leaves plain paths alone and single-quotes the rest", () => {
    expect(shellQuote("/opt/homebrew/bin/slimdev")).toBe("/opt/homebrew/bin/slimdev");
    expect(shellQuote(bin)).toBe(`'/Users/Jane Doe/.local/bin/slimdev'`);
    expect(shellQuote("/Users/o'brien/bin/slimdev")).toBe(`'/Users/o'\\''brien/bin/slimdev'`);
  });

  test("a quoted binary path round-trips: upsert, recognised as ours, removed", () => {
    for (const path of [bin, "/Users/o'brien/bin/slimdev", "/opt/homebrew/bin/slimdev"]) {
      const s: any = {};
      upsertHook(s, "PreToolUse", "Bash|mcp__.*", `${shellQuote(path)} hook pretooluse`, 10);
      expect(isOurs(s.hooks.PreToolUse[0].hooks[0])).toBe(true);
      removeHook(s, "PreToolUse");
      expect(s).toEqual({});
    }
  });

  test("upsert replaces only slimdev's entry and keeps everything else", () => {
    const other = { matcher: "Bash", hooks: [{ type: "command", command: "my-linter --check", timeout: 5 }] };
    const s: any = { model: "x", hooks: { PreToolUse: [structuredClone(other)], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
    upsertHook(s, "PreToolUse", "Bash|mcp__.*", "/old/slimdev hook pretooluse", 10);
    upsertHook(s, "PreToolUse", "Bash|mcp__.*", `${shellQuote(bin)} hook pretooluse`, 10);
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.PreToolUse[0]).toEqual(other);
    expect(s.hooks.PreToolUse[1].hooks[0].command).toBe(`'/Users/Jane Doe/.local/bin/slimdev' hook pretooluse`);
    removeHook(s, "PreToolUse");
    expect(s).toEqual({ model: "x", hooks: { PreToolUse: [other], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  });

  test("a hook that only mentions slimdev is not ours", () => {
    expect(isOurs({ command: "echo slimdev is great" })).toBe(false);
    expect(isOurs({ command: "/x/slimdev hook session-end" })).toBe(true);
  });

  test("malformed settings.json is a friendly error, not a stack trace", () => {
    expect(() => parseSettings("{ \"hooks\": ", "/x/settings.json")).toThrow(/not valid JSON.*not changed/);
    expect(() => parseSettings("[]", "/x/settings.json")).toThrow(/JSON object/);
    expect(parseSettings("{\"a\":1}", "/x/settings.json")).toEqual({ a: 1 });
  });
});

describe("dashboard trust", () => {
  const d = { pid: 4242, port: 7474, token: "t0k", start: "Wed Dec  2 13:19:00 2026" };

  test("dash.json is trusted only when its pid runs and started at the recorded time", () => {
    const never = () => { throw new Error("no HTTP when a start time is recorded"); };
    expect(dashTrusted(d, true, d.start, never)).toBe(true);
    expect(dashTrusted(d, true, "Thu Dec  3 08:00:00 2026", never)).toBe(false); // pid reused after a reboot
    expect(dashTrusted(d, false, undefined, never)).toBe(false);
  });

  test("a file without a start time (older slimdev) needs an authenticated answer", async () => {
    const old = { pid: 4242, port: 7474, token: "t0k" };
    expect(await dashTrusted(old, true, "whatever", async () => true)).toBe(true);
    expect(await dashTrusted(old, true, "whatever", async () => false)).toBe(false);
  });

  test("the page needs the token: /?k=<token>", () => {
    expect(dashUrl(d)).toBe("http://127.0.0.1:7474/?k=t0k");
    expect(pageAuthorized(new URL(dashUrl(d)), "t0k")).toBe(true);
    expect(pageAuthorized(new URL("http://127.0.0.1:7474/"), "t0k")).toBe(false);
    expect(pageAuthorized(new URL("http://127.0.0.1:7474/?k=wrong"), "t0k")).toBe(false);
  });
});
