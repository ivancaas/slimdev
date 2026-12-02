// serve-sim (github.com/EvanBacon/serve-sim, Apache-2.0): a per-simulator helper that captures
// the framebuffer as MJPEG and injects HID input over a WebSocket. slimdev uses it for the iOS
// live view and for iOS taps/swipes/keys, which simctl cannot do.
//
// Pinned, and installed once into slimdev's cache so each call is a node start, not an npx
// resolution. A helper already running for a device — ours, or one another tool started — is reused:
// two helpers injecting HID into one simulator would fight.
//
// Wire protocol (0.1.47): binary frames, byte 0 = kind, rest = JSON.
//   3 touch  {type: "begin"|"move"|"end", x, y}    normalized 0..1
//   4 button {button: "home"|"lock"|"siri"|…}
//   6 key    {type: "down"|"up", usage}            USB HID keyboard usage (Shift = 225)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ByteQueue } from "./bytes";
import { CACHE_DIR, die, has, log, run, runAsync, sleep } from "./util";

export const SERVE_SIM = "serve-sim@0.1.47";
const PREFIX = join(CACHE_DIR, "serve-sim");
const ENTRY = join(PREFIX, "node_modules", "serve-sim", "dist", "serve-sim.js");
/** serve-sim's own state files (it writes them under the temp dir). */
const STATE_DIR = join(tmpdir(), "serve-sim");

export interface Helper { pid: number; streamUrl: string; wsUrl: string; source: "slimdev" | "external" | "serve-sim" }

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

export const installed = () => existsSync(ENTRY);

/** Install the pinned serve-sim into slimdev's cache (once, ~30 s). */
export function install(): boolean {
  if (installed()) return true;
  if (!has("npm")) { log("serve-sim: npm not found; the iOS live view falls back to screenshots"); return false; }
  log(`installing ${SERVE_SIM} into ${PREFIX}`);
  const r = run(["npm", "install", "--prefix", PREFIX, SERVE_SIM, "--no-audit", "--no-fund", "--loglevel=error"], { timeoutMs: 300_000 });
  if (r.code !== 0) { log(`serve-sim install failed: ${r.stderr.trim().split("\n").pop()}`); return false; }
  return installed();
}

const cli = () => (installed() ? ["node", ENTRY] : ["npx", "-y", SERVE_SIM]);

/** A helper already streaming this simulator, from serve-sim's own state files or a running serve-sim-bin. */
export function findHelper(udid: string): Helper | undefined {
  try {
    for (const f of readdirSync(STATE_DIR)) {
      if (f !== `server-${udid}.json`) continue;
      const d = JSON.parse(readFileSync(join(STATE_DIR, f), "utf8"));
      if (d.device === udid && alive(d.pid)) return { pid: d.pid, streamUrl: d.streamUrl, wsUrl: d.wsUrl, source: "serve-sim" };
    }
  } catch { /* no state dir yet */ }
  // Some tools bundle the serve-sim-bin helper and run it as `serve-sim-bin <udid> --port N`.
  for (const line of run(["ps", "-axo", "pid=,command="]).stdout.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+.*serve-sim-bin\s+([0-9A-F-]{36})\s+--port\s+(\d+)/i);
    if (m && m[2].toUpperCase() === udid.toUpperCase()) {
      return { pid: +m[1], streamUrl: `http://127.0.0.1:${m[3]}/stream.mjpeg`, wsUrl: `ws://127.0.0.1:${m[3]}/ws`, source: "external" };
    }
  }
  return undefined;
}

/** The helper for `udid`, starting one if none runs. It exits by itself when the sim shuts down. */
export async function ensureHelper(udid: string): Promise<Helper | undefined> {
  const found = findHelper(udid);
  if (found) return found;
  if (!installed() && !install() && !has("npx")) return undefined;
  const r = await runAsync([...cli(), "--detach", "-q", udid], 120_000);
  const line = r.stdout.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  if (r.code !== 0 || !line) { log(`serve-sim did not start for ${udid}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`); return undefined; }
  const d = JSON.parse(line);
  return { pid: d.pid ?? 0, streamUrl: d.streamUrl, wsUrl: d.wsUrl, source: "slimdev" };
}

// ---------------------------------------------------------------- input

const packet = (kind: number, body: unknown) => {
  const json = new TextEncoder().encode(JSON.stringify(body));
  const p = new Uint8Array(1 + json.length);
  p[0] = kind; p.set(json, 1);
  return p;
};
export const touchPacket = (type: "begin" | "move" | "end", x: number, y: number) => packet(3, { type, x, y });
export const buttonPacket = (button: string) => packet(4, { button });
export const keyPacket = (type: "down" | "up", usage: number) => packet(6, { type, usage });

/** A long-lived input channel to one helper (the dashboard keeps one per device). */
export class HelperSocket {
  private ws?: WebSocket;
  private ready?: Promise<WebSocket>;
  constructor(private readonly url: string) {}
  private open(): Promise<WebSocket> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    return (this.ready ??= new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => { this.ws = ws; this.ready = undefined; resolve(ws); };
      ws.onerror = () => { this.ready = undefined; reject(new Error(`serve-sim socket failed: ${this.url}`)); };
      ws.onclose = () => { if (this.ws === ws) this.ws = undefined; };
    }));
  }
  async send(p: Uint8Array<ArrayBuffer>) { (await this.open()).send(p); }
  close() { this.ws?.close(); this.ws = undefined; }
}

/** Send packets over a short-lived socket, `gapMs` apart (the helper replays at ~17 ms). */
export async function sendAll(udid: string, packets: Uint8Array<ArrayBuffer>[], gapMs = 16) {
  const h = (await ensureHelper(udid)) ?? die(`no serve-sim helper for ${udid}`);
  const s = new HelperSocket(h.wsUrl);
  try {
    for (const p of packets) { await s.send(p); if (gapMs) await sleep(gapMs); }
    await sleep(60);
  } finally { s.close(); }
}

/** A drag from a to b over `ms`, as begin + moves + end. The helper dedupes identical points. */
export function swipePackets(x1: number, y1: number, x2: number, y2: number, ms: number): Uint8Array<ArrayBuffer>[] {
  const steps = Math.max(2, Math.min(80, Math.round(ms / 16)));
  const out = [touchPacket("begin", x1, y1)];
  for (let i = 1; i < steps; i++) out.push(touchPacket("move", x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps));
  out.push(touchPacket("end", x2, y2));
  return out;
}

/** Type text through serve-sim's own keyboard map (US layout, ASCII). */
export async function typeText(udid: string, text: string) {
  const r = await runAsync([...cli(), "type", text, "-d", udid], 60_000);
  if (r.code !== 0) die(`serve-sim type failed: ${(r.stderr || r.stdout).trim()}`);
}

// ---------------------------------------------------------------- DOM KeyboardEvent.code → HID usage

const HID: Record<string, number> = {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44, Minus: 45, Equal: 46, BracketLeft: 47,
  BracketRight: 48, Backslash: 49, Semicolon: 51, Quote: 52, Backquote: 53, Comma: 54, Period: 55,
  Slash: 56, CapsLock: 57, ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82, Delete: 76,
  Home: 74, End: 77, PageUp: 75, PageDown: 78,
  ControlLeft: 224, ShiftLeft: 225, AltLeft: 226, MetaLeft: 227,
  ControlRight: 228, ShiftRight: 229, AltRight: 230, MetaRight: 231,
};
export function hidUsage(code: string): number | undefined {
  if (HID[code]) return HID[code];
  let m = code.match(/^Key([A-Z])$/);
  if (m) return 4 + m[1].charCodeAt(0) - 65;
  m = code.match(/^Digit(\d)$/);
  if (m) return m[1] === "0" ? 39 : 29 + Number(m[1]);
  return undefined;
}

// ---------------------------------------------------------------- MJPEG

/**
 * Read an MJPEG (multipart/x-mixed-replace) stream and call `onJpeg` per frame.
 * Returns a function that ends it; `onEnd` fires once when the stream stops.
 */
export function readMjpeg(url: string, onJpeg: (jpeg: Uint8Array) => void, onEnd: (err?: Error) => void): () => void {
  const ctl = new AbortController();
  (async () => {
    try {
      const res = await fetch(url, { signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`MJPEG ${res.status}`);
      const reader = res.body.getReader();
      const q = new ByteQueue();
      const BLANK = new TextEncoder().encode("\r\n\r\n");
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        q.push(value);
        for (;;) {
          // Part headers end at the first blank line; Content-Length says how much JPEG follows.
          const end = q.indexOf(BLANK, 1024);
          if (end < 0) break;
          const head = dec.decode(q.view(0, end));
          const len = Number(head.match(/Content-Length:\s*(\d+)/i)?.[1]);
          if (!len) { q.skip(end + 4); continue; }
          if (q.length < end + 4 + len) break;
          onJpeg(q.take(end + 4, len));
          q.skip(end + 4 + len);
        }
      }
      onEnd();
    } catch (e) {
      onEnd(ctl.signal.aborted ? undefined : (e as Error));
    }
  })();
  return () => ctl.abort();
}

// ---------------------------------------------------------------- H.264 (stream.avcc)

/** Message types on stream.avcc, measured against 0.1.47. */
export const AVCC = { description: 1, key: 2, delta: 3, jpeg: 4 } as const;

/**
 * Read serve-sim's H.264 stream: `[uint32 BE length incl. type][type][payload]` repeated. It
 * opens with one JPEG (an instant first picture), then the avcC decoder description, a
 * keyframe, and delta frames of ~6.5 KB where the MJPEG stream sends ~216 KB per frame.
 */
export function readAvcc(url: string, onMessage: (type: number, payload: Uint8Array) => void, onEnd: (err?: Error) => void): () => void {
  const ctl = new AbortController();
  (async () => {
    try {
      const res = await fetch(url, { signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`avcc ${res.status}`);
      const reader = res.body.getReader();
      const q = new ByteQueue();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        q.push(value);
        while (q.length >= 5) {
          const len = q.uint32be(0);
          if (q.length < 4 + len) break;
          onMessage(q.byte(4), q.take(5, len - 1));
          q.skip(4 + len);
        }
      }
      onEnd();
    } catch (e) {
      onEnd(ctl.signal.aborted ? undefined : (e as Error));
    }
  })();
  return () => ctl.abort();
}

export const avccUrl = (h: Helper) => h.streamUrl.replace(/stream\.mjpeg$/, "stream.avcc");
