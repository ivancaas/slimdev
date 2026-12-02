// Who is calling slimdev, and whether a recorded owner is still alive.
//
// An agent owner is identified by its agent *process* (pid + start time), not by session id:
// `/clear` and `--resume` mint a new session id inside the same process, and subagents share
// their parent's process, so keying on the process keeps the device with the work. The session
// id is recorded for display and for the hook, which only sees the session id. When the agent
// process cannot be found, the session id alone keys the owner: an agent never becomes "human".
import { basename } from "node:path";
import { userInfo } from "node:os";
import { run } from "./util";

export type OwnerKind = "claude" | "codex" | "human";

export interface Owner {
  kind: OwnerKind;
  /**
   * Stable identity: `claude:<pid>:<start>`, `codex:<pid>:<start>`, `claude:session:<id>` (agent
   * process not found) or `human:<user>`.
   */
  key: string;
  pid?: number;
  pidStart?: string;
  session?: string;
  cwd: string;
  /** Short human label, e.g. "Claude · my-app · 2162186f". */
  label: string;
}

export interface Proc { pid: number; ppid: number; command: string }

/** `ps -axo pid=,ppid=,command=` as a table. Pure, for tests. */
export function parseProcTable(out: string): Map<number, Proc> {
  const m = new Map<number, Proc>();
  for (const line of out.split("\n")) {
    const hit = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (hit) m.set(+hit[1], { pid: +hit[1], ppid: +hit[2], command: hit[3].trim() });
  }
  return m;
}

/**
 * Claude Code's process, by its full command: the native build runs as
 * `~/.local/share/claude/versions/<version>` (its basename is only a version number), an npm
 * install as `node …/@anthropic-ai/claude-code/cli.js`, and either may be started as `claude`.
 */
export const isClaudeCommand = (cmd: string) =>
  /\/claude\/versions\/|@anthropic-ai\/claude-code\/|(?:^|[\s/])claude(?:\s|$)/.test(cmd);
/** Codex's process: `codex`, `codex-cli`, or its npm package. */
export const isCodexCommand = (cmd: string) => /@openai\/codex\/|(?:^|[\s/])codex(?:-cli)?(?:\s|$)/.test(cmd);

/** Nearest ancestor of `from` (not `from` itself) whose command matches. Pure, for tests. */
export function ancestorIn(table: Map<number, Proc>, match: (cmd: string) => boolean, from: number): number | undefined {
  let cur = table.get(from);
  for (let hops = 0; cur && hops < 40; hops++) {
    if (cur.pid !== from && match(cur.command)) return cur.pid;
    cur = table.get(cur.ppid);
  }
  return undefined;
}

export function findAncestor(match: (cmd: string) => boolean, from = process.pid): number | undefined {
  return ancestorIn(parseProcTable(run(["ps", "-axo", "pid=,ppid=,command="]).stdout), match, from);
}

export function pidStart(pid: number): string | undefined {
  const r = run(["ps", "-o", "lstart=", "-p", String(pid)]);
  const s = r.stdout.trim();
  return r.code === 0 && s ? s : undefined;
}

/** pid → start time, for every process, from one `ps -axo pid=,lstart=`. */
export function parseStarts(out: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of out.split("\n")) {
    const hit = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (hit) m.set(+hit[1], hit[2]);
  }
  return m;
}

type Liveness = Pick<Owner, "kind" | "key" | "pid" | "pidStart">;

/**
 * An agent known only by its session id (its process was not found). Its liveness cannot be
 * checked: it counts as alive until its SessionEnd hook releases it or the claimed-idle TTL does.
 */
export const sessionKeyed = (o: Pick<Owner, "kind" | "key" | "pid">) => o.kind !== "human" && !o.pid && /^\w+:session:/.test(o.key ?? "");

/** isAlive against a process table read once, instead of one `ps` per owner. */
export const aliveIn = (starts: Map<number, string>) => (o: Liveness): boolean =>
  o.kind === "human" || sessionKeyed(o) || (!!o.pid && !!o.pidStart && starts.get(o.pid) === o.pidStart);

/** A pid is alive only if it still runs *and* started at the recorded time (pids get reused). */
export function isAlive(o: Liveness): boolean {
  if (o.kind === "human" || sessionKeyed(o)) return true;
  if (!o.pid || !o.pidStart) return false;
  try { process.kill(o.pid, 0); } catch (e: any) { if (e?.code !== "EPERM") return false; }
  return pidStart(o.pid) === o.pidStart;
}

const shortId = (s?: string) => (s ? s.slice(0, 8) : "");

function agentOwner(kind: "claude" | "codex", pid: number, session: string | undefined, cwd: string): Owner {
  const start = pidStart(pid) ?? "";
  const name = kind === "claude" ? "Claude" : "Codex";
  return {
    kind, pid, pidStart: start, session, cwd,
    key: `${kind}:${pid}:${start}`,
    label: [name, basename(cwd), shortId(session)].filter(Boolean).join(" · "),
  };
}

/** An agent whose process was not found: keyed on its session id, never on the user. */
export function sessionOwner(kind: "claude" | "codex", session: string | undefined, cwd: string): Owner {
  const name = kind === "claude" ? "Claude" : "Codex";
  return {
    kind, session, cwd,
    key: `${kind}:session:${session || "unknown"}`,
    label: [name, basename(cwd), shortId(session)].filter(Boolean).join(" · "),
  };
}

export function humanOwner(cwd = process.cwd()): Owner {
  const user = userInfo().username;
  return { kind: "human", key: `human:${user}`, cwd, label: `You (${user})` };
}

export interface OwnerInputs {
  session?: string;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Finds the agent's process; called only when an agent is detected. */
  ancestor: (match: (cmd: string) => boolean) => number | undefined;
}

/**
 * Who the caller is, from its environment. Pure over its inputs, for tests: an agent is detected
 * by Claude Code's or Codex's variables (or the hook payload's session id) and keyed on its
 * process when found, else on its session id. Only a caller with none of them is the human.
 */
export function resolveOwner(i: OwnerInputs, make = { agentOwner, sessionOwner, humanOwner }): Owner {
  const claudeSession = i.session ?? i.env.CLAUDE_CODE_SESSION_ID;
  const envPid = Number(i.env.CLAUDE_PID) || undefined;
  if (claudeSession || envPid || i.env.CLAUDECODE) {
    const pid = envPid ?? i.ancestor(isClaudeCommand);
    return pid ? make.agentOwner("claude", pid, claudeSession, i.cwd) : make.sessionOwner("claude", claudeSession, i.cwd);
  }
  const codexThread = i.env.CODEX_THREAD_ID;
  if (codexThread) {
    const pid = i.ancestor(isCodexCommand);
    return pid ? make.agentOwner("codex", pid, codexThread, i.cwd) : make.sessionOwner("codex", codexThread, i.cwd);
  }
  return make.humanOwner(i.cwd);
}

/**
 * The caller of this slimdev process. Inside Claude Code's Bash tool CLAUDE_PID and
 * CLAUDE_CODE_SESSION_ID are set; in a hook, pass the session id from the hook payload.
 */
export function currentOwner(opts: { session?: string; cwd?: string } = {}): Owner {
  return resolveOwner({ session: opts.session, cwd: opts.cwd ?? process.cwd(), env: process.env, ancestor: (m) => findAncestor(m) });
}

/** Same owner? Agents match on process, or on session id when one side only knows the session. */
export function sameOwner(a: Owner, b: Owner): boolean {
  if (a.key === b.key) return true;
  return !!a.session && a.session === b.session;
}
