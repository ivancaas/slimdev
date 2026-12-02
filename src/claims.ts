import { isAlive, sameOwner, type Owner } from "./owner";
import { markUsed, type Claim, type State } from "./state";
import { ago, nowIso, SlimError } from "./util";

export class ClaimConflict extends SlimError {
  constructor(readonly id: string, readonly holder: Claim) {
    super(`${id} is claimed by ${holder.owner.label} (${ago(holder.since)} ago)`, 3);
  }
}

/** The claim on `id`, if its owner is still alive. Dead claims read as none. */
export function liveClaim(s: State, id: string, alive: (o: Owner) => boolean = isAlive): Claim | undefined {
  const c = s.claims[id];
  return c && alive(c.owner) ? c : undefined;
}

export function heldByOther(s: State, id: string, me: Owner): Claim | undefined {
  const c = liveClaim(s, id);
  return c && !sameOwner(c.owner, me) ? c : undefined;
}

/**
 * Claim `id` for `me`. Another live owner's claim wins unless `force`, which only a human may
 * pass: the person at the keyboard can take a device back from an agent, never the reverse.
 */
export function claim(s: State, id: string, me: Owner, opts: { force?: boolean; note?: string } = {}): Claim {
  const other = heldByOther(s, id, me);
  if (other && !(opts.force && me.kind === "human")) throw new ClaimConflict(id, other);
  const prev = s.claims[id];
  const c: Claim = {
    owner: me,
    since: prev && sameOwner(prev.owner, me) ? prev.since : nowIso(),
    ...(opts.note ? { note: opts.note } : {}),
  };
  s.claims[id] = c;
  delete s.idleSince[id];
  markUsed(s, id);
  return c;
}

export function release(s: State, id: string, me: Owner, opts: { force?: boolean } = {}): boolean {
  const c = s.claims[id];
  if (!c) return false;
  if (!sameOwner(c.owner, me) && isAlive(c.owner) && !(opts.force && me.kind === "human")) {
    throw new ClaimConflict(id, c);
  }
  delete s.claims[id];
  s.idleSince[id] = nowIso();
  return true;
}

export function releaseAllOf(s: State, me: Owner): string[] {
  const ids = Object.entries(s.claims).filter(([, c]) => sameOwner(c.owner, me)).map(([id]) => id);
  for (const id of ids) { delete s.claims[id]; s.idleSince[id] = nowIso(); }
  return ids;
}

/** Drop claims whose owner has exited. Returns the ids that became free. */
export function dropDeadClaims(s: State): string[] {
  const freed: string[] = [];
  for (const [id, c] of Object.entries(s.claims)) {
    if (!isAlive(c.owner)) { delete s.claims[id]; s.idleSince[id] = nowIso(); freed.push(id); }
  }
  return freed;
}

/** 240 → "4h", 90 → "1h30m", 45 → "45 min". */
export function durationText(min: number): string {
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)}h${min % 60 ? `${min % 60}m` : ""}`;
}

/**
 * The once-only notice for `me` about claimed devices gc stopped: the text, the ids it covers
 * (to drop from state once shown), and whether `refs` (the ids the command names) hit one that
 * is gone, so the call would fail anyway. Pure, for the hook and tests.
 */
export function reapNotice(s: State, me: Owner, refs: string[] = []): { text: string; ids: string[]; hit: boolean } | undefined {
  const mine = Object.values(s.reaped ?? {}).filter((r) => sameOwner(r.owner, me));
  if (!mine.length) return undefined;
  const text = mine.map((r) => `${r.id} was ${r.reason} (claimed by this session); boot a new one with \`slimdev ${r.platform} up\``
    + (r.platform === "android" ? " (--snapshot boots in seconds)" : "") + ".").join(" ");
  const hit = refs.some((id) => mine.some((r) => r.id === id) && !s.devices[id]);
  return { text, ids: mine.map((r) => r.id), hit };
}

