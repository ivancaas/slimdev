// `slimdev setup`: wire the hooks into every Claude Code config dir on this machine and
// install the skill. Idempotent: re-running replaces slimdev's own entries and nothing else.
// `slimdev setup --remove` takes out exactly those entries and the skill, leaving the rest as is.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, log, SlimError } from "./util";
import skill from "../skill/SKILL.md" with { type: "text" };

export function configDirs(): string[] {
  const dirs = [process.env.CLAUDE_CONFIG_DIR, join(HOME, ".claude")].filter(Boolean) as string[];
  return [...new Set(dirs)].filter((d) => existsSync(d));
}

/**
 * A settings.json, parsed. A file that is not valid JSON stops setup with a message instead of a
 * stack trace, and is never overwritten.
 */
export function parseSettings(text: string, file: string): any {
  let v: unknown;
  try { v = JSON.parse(text); }
  catch (e) { throw new SlimError(`${file} is not valid JSON (${(e as Error).message}): fix it, then run slimdev setup again (this file was not changed).`, 2); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new SlimError(`${file} does not hold a JSON object: fix it, then run slimdev setup again (this file was not changed).`, 2);
  return v;
}

/** A hook command slimdev wrote: `<bin> hook …`, the binary quoted or not (see shellQuote). */
export const isOurs = (h: any) => typeof h?.command === "string" && /slimdev(\.\w+)?'?\s+hook\b/.test(h.command);

/** Drop slimdev's hook entries from one event, and the event itself if nothing else is left. */
export function removeHook(settings: any, event: string) {
  const groups: any[] | undefined = settings.hooks?.[event];
  if (!Array.isArray(groups)) return;
  for (const g of groups) g.hooks = (g.hooks ?? []).filter((h: any) => !isOurs(h));
  settings.hooks[event] = groups.filter((g) => g.hooks.length);
  if (!settings.hooks[event].length) delete settings.hooks[event];
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
}

export function upsertHook(settings: any, event: string, matcher: string | undefined, command: string, timeout: number) {
  removeHook(settings, event);
  settings.hooks ??= {};
  (settings.hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout }] });
}

/** Claude Code hooks run under /bin/sh: quote the binary path so a home directory with spaces works. */
export const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export function remove(opts: { dryRun?: boolean } = {}) {
  for (const dir of configDirs()) {
    const file = join(dir, "settings.json");
    if (existsSync(file)) {
      const before = readFileSync(file, "utf8");
      const settings = parseSettings(before, file);
      removeHook(settings, "PreToolUse");
      removeHook(settings, "SessionEnd");
      const after = JSON.stringify(settings, null, 2) + "\n";
      if (after !== before && !opts.dryRun) writeFileSync(file, after);
      log(`${file}: ${after === before ? "no slimdev hooks" : opts.dryRun ? "would remove hooks" : "hooks removed"}`);
    }
    const skillDir = join(dir, "skills", "slim-devices");
    const skillFile = join(skillDir, "SKILL.md");
    // Only the copy setup wrote; a link to the shared skill belongs to user-level/install.sh.
    if (existsSync(skillFile) && !lstatSync(skillDir).isSymbolicLink() && readFileSync(skillFile, "utf8") === skill) {
      if (!opts.dryRun) rmSync(skillDir, { recursive: true, force: true });
      log(`${skillDir}: ${opts.dryRun ? "would remove" : "removed"}`);
    }
  }
}

export function setup(bin: string, opts: { dryRun?: boolean } = {}) {
  for (const dir of configDirs()) {
    const file = join(dir, "settings.json");
    const before = existsSync(file) ? readFileSync(file, "utf8") : "{}\n";
    const settings = parseSettings(before, file);
    upsertHook(settings, "PreToolUse", "Bash|mcp__.*", `${shellQuote(bin)} hook pretooluse`, 10);
    upsertHook(settings, "SessionEnd", undefined, `${shellQuote(bin)} hook session-end`, 30);
    const after = JSON.stringify(settings, null, 2) + "\n";
    if (after !== before && !opts.dryRun) {
      if (!existsSync(`${file}.pre-slimdev`)) copyFileSync(existsSync(file) ? file : "/dev/null", `${file}.pre-slimdev`);
      writeFileSync(file, after);
    }
    log(`${file}: ${after === before ? "hooks already current" : opts.dryRun ? "would add hooks" : "hooks installed"}`);

    const skillDir = join(dir, "skills", "slim-devices");
    const skillFile = join(skillDir, "SKILL.md");
    const old = existsSync(skillFile) ? readFileSync(skillFile, "utf8") : undefined;
    if (old !== skill && !opts.dryRun) {
      mkdirSync(skillDir, { recursive: true });
      if (old !== undefined && !existsSync(`${skillFile}.pre-slimdev`)) writeFileSync(`${skillFile}.pre-slimdev`, old);
      writeFileSync(skillFile, skill);
    }
    log(`${skillFile}: ${old === skill ? "current" : opts.dryRun ? "would update" : "installed"}`);
  }
}
