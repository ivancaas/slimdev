// The dashboard: every simulator and emulator on this Mac, who holds it, what it costs, and a
// live view you can drive once you have taken the device.
//
// Bound to 127.0.0.1 only. The page itself, every API call and every socket need the per-launch
// token (the page is opened as /?k=<token>, read from the owner-only dash.json), and the Origin
// must be this server, so neither a web page in another tab nor another local user can drive a device.
// The dashboard always acts as the human: it strips agent env vars, so claims it makes are yours.
import type { ServerWebSocket } from "bun";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as android from "../android";
import { claim, liveClaim, release } from "../claims";
import { viewAllAsync, type DeviceView } from "../devices";
import { EmulatorClient, type Frame } from "../grpc";
import * as ios from "../ios";
import * as servesim from "../servesim";
import { humanOwner, sameOwner } from "../owner";
import { gcPlan } from "../commands";
import { markUsed, readState, STATE_FILE, USE_WRITE_MS, withState } from "../state";
import { CpuWatch, stillsDelay } from "./policy";
import { ADB, env, log, nowIso, runAsync, selfCmd, SlimError } from "../util";
import pageHtml from "./index.html" with { type: "text" };
// `type: "text"` yields a string, but bun-types types every .html import as an HTMLBundle.
const page = pageHtml as unknown as string;

const me = humanOwner();
const token = randomBytes(18).toString("base64url");

// ---------------------------------------------------------------- device snapshot
//
// Nothing here may block the event loop: it carries every frame. The snapshot is read with
// async subprocesses (viewAllAsync), the memory sweep is async too, gc runs in a child slimdev, and all of it follows
// attention: every 2.5 s while a dashboard window is open, every 15 s otherwise (the menu-bar
// app's status item). Measured before this: a child `slimdev ls` every 2.5 s kept ~23% of a core
// busy around the clock with two devices booted, window or no window.

let devices: DeviceView[] = [];
const memory = new Map<string, number | undefined>();
const disk = new Map<string, number | undefined>();
let hostFreePct: number | undefined;
/** Upper-cased udid → "170/170 slim", filled by the memory sweep ("" = asked, no answer). */
const slimCache = new Map<string, string>();
/** Disk sizes change slowly and cost a `du`: re-read every 10 min (or when a device is new). */
const DISK_TTL = 600_000;
const avdDisk = new Map<string, { bytes?: number; at: number }>();
let simDiskAt = 0;

const self = selfCmd();
const slimdev = (args: string[], timeoutMs = 60_000) => runAsync([...self, ...args], timeoutMs);

/** When the dashboard page last asked for devices. The menu-bar app's polls do not count. */
let pageSeenAt = 0;
const watched = () => screens.size > 0 || Date.now() - pageSeenAt < 10_000;
let refreshedAt = 0;

const usedAt = new Map<string, number>();
function noteUse(id: string) {
  if (Date.now() - (usedAt.get(id) ?? 0) < USE_WRITE_MS) return;
  usedAt.set(id, Date.now());
  withState((s) => markUsed(s, id));
}

let refreshing: Promise<void> | undefined;
/** One snapshot in flight at a time; callers that need fresh data await the same one. */
function refresh(): Promise<void> {
  return (refreshing ??= (async () => {
    try {
      const s = readState();
      devices = await viewAllAsync(s, slimCache);
      refreshedAt = Date.now();
      // A screen whose device has gone (stopped, crashed) stops capturing: its gRPC reconnects or
      // screenshot spawns would otherwise run until the last viewer closes, which may be never.
      const ids = new Set(devices.map((d) => d.id));
      for (const [key, sc] of screens) {
        if (ids.has(sc.id) || refreshedAt - sc.openedAt < 5_000) continue;
        for (const ws of sc.viewers) notice(ws, "The device is no longer running.");
        shutScreen(key, sc);
      }
      // Persist "busy now", so a device reads as used up to the moment a long test run ended.
      const due = devices.filter((d) => d.busy && !(Date.now() - Date.parse(s.lastUsed?.[d.id] ?? "") < USE_WRITE_MS)).map((d) => d.id);
      if (due.length) withState((st) => { for (const id of due) markUsed(st, id); });
      // A sim the sweep has not seen yet (just booted): sweep now rather than at the next tick.
      if (devices.some((d) => d.platform === "ios" && !slimCache.has(d.id.toUpperCase()))) refreshMemory();
    } catch (e) { log(`refresh: ${(e as Error).message}`); }
    finally { refreshing = undefined; }
  })());
}
let measuring: Promise<void> | undefined;
/**
 * Memory, slim status and disk for every device. All sims come from one simslim call
 * (phys_footprint and managed-daemon count, plus a `du` when disk is due); each emulator is a
 * `footprint` of its qemu plus a cached `du` of its AVD. One sweep in flight at a time.
 */
function refreshMemory(): Promise<void> {
  return (measuring ??= (async () => {
    try {
      const emus = devices.filter((d) => d.platform === "android");
      const sims = devices.filter((d) => d.platform === "ios");
      const withDisk = Date.now() - simDiskAt > DISK_TTL || sims.some((d) => !disk.has(d.id));
      const [fleet, pressure, emuMem] = await Promise.all([
        sims.length ? ios.fleetAsync(withDisk) : Promise.resolve(new Map<string, ios.FleetSim>()),
        runAsync(["memory_pressure", "-Q"], 10_000),
        Promise.all(emus.map(async (d) => [d.id, d.pid ? await android.footprintMb(d.pid) : undefined] as const)),
      ]);
      for (const d of emus) {
        const c = avdDisk.get(d.name);
        if (!c || Date.now() - c.at > DISK_TTL) avdDisk.set(d.name, { bytes: await android.avdDiskBytes(d.name), at: Date.now() });
      }
      if (withDisk && sims.length) simDiskAt = Date.now();
      memory.clear();
      const ids = new Set(devices.map((d) => d.id));
      for (const id of disk.keys()) if (!ids.has(id)) disk.delete(id);
      for (const [id, mb] of emuMem) memory.set(id, mb);
      for (const d of emus) disk.set(d.id, avdDisk.get(d.name)?.bytes);
      for (const d of sims) {
        const f = fleet.get(d.id.toUpperCase());
        memory.set(d.id, f?.memMb);
        if (withDisk) disk.set(d.id, f?.diskBytes);
        slimCache.set(d.id.toUpperCase(), f?.slimInfo ?? "");
      }
      hostFreePct = Number(pressure.stdout.match(/(\d+)%/)?.[1]) || undefined;
    } catch (e) { log(`memory sweep: ${(e as Error).message}`); }
    finally { measuring = undefined; }
  })());
}

/**
 * Run `fn` every `activeMs` while watched, every `idleMs` otherwise (a function: the idle period
 * can depend on the snapshot). `wake`, checked every second, runs it early.
 */
function cadence(fn: () => Promise<unknown>, activeMs: number, idleMs: number | (() => number), wake?: () => boolean) {
  let last = 0;
  const tick = async () => {
    const period = watched() ? activeMs : typeof idleMs === "function" ? idleMs() : idleMs;
    if (Date.now() - last >= period || wake?.()) { last = Date.now(); await fn().catch(() => {}); }
    setTimeout(tick, 1000);
  };
  tick();
}

/** True once each time state.json changes (a boot, a claim, a stop): cheaper than polling simctl. */
let stateMtime = 0;
function stateChanged(): boolean {
  let m = 0;
  try { m = statSync(STATE_FILE).mtimeMs; } catch { /* no state yet */ }
  if (m === stateMtime) return false;
  const first = stateMtime === 0;
  stateMtime = m;
  return !first;
}

/**
 * gc in-process from the snapshot the dashboard already holds, instead of a 60 MB child
 * `slimdev gc` repeating the same simctl / ps / adb calls. Only stopping a device (seconds of
 * waiting) goes to a child, and only when there is one to stop.
 */
async function gcTick() {
  if (Date.now() - refreshedAt > 30_000) await refresh();
  const snap = {
    sims: new Set(devices.filter((d) => d.platform === "ios").map((d) => d.id)),
    emus: new Map(devices.filter((d) => d.platform === "android").map((d) => [d.id, { pid: d.pid, avd: d.name, slimLaunch: d.slimLaunch, grpcPort: d.grpcPort }] as const)),
    busy: new Set(devices.filter((d) => d.busy).map((d) => d.id)),
  };
  for (const { id, why } of gcPlan(snap, { quiet: true })) {
    log(`gc: stopping ${id}: ${why}`);
    await slimdev(["down", id, "--force"], 120_000);
  }
}

// ---------------------------------------------------------------- screens

interface SockData {
  id: string;
  /** Screen key: the device id, plus "#h264" for an iOS viewer that decodes H.264. */
  key: string;
  codec: "h264" | "mjpeg";
  /** H.264 viewer that fell behind: gets nothing until the next keyframe. */
  stalled?: boolean;
  downAt?: { x: number; y: number; t: number };
  touching?: boolean;
  /** Keys waiting for adb while an earlier batch is being typed (emulators without gRPC). */
  keys?: string[];
  lastNotice?: { text: string; at: number };
  /** Frames per second this viewer wants: ~5 for a card in the grid, 30 for the one in use. */
  fps: number;
  lastSent: number;
  /** The newest frame not yet sent; a paced viewer always ends on the latest picture. */
  pending?: RawFrame;
  /** Frames actually sent, for /api/stats. */
  sent: number;
  /** The socket closed (possibly while its screen was being set up). */
  closed?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
type Sock = ServerWebSocket<SockData>;

interface Screen {
  id: string;
  openedAt: number;
  /** Set once the screen is stopped: a capture still being set up must not start after this. */
  closed?: boolean;
  viewers: Set<Sock>;
  /** The emulator only sends on change, so a viewer joining a still screen gets this one. */
  last?: RawFrame;
  stop: () => void;
  size?: { w: number; h: number };
  client?: EmulatorClient;
  /** iOS: the serve-sim input socket. */
  sim?: servesim.HelperSocket;
  /** iOS over H.264: what a viewer joining mid-stream needs before it can decode. */
  h264?: { jpeg?: Uint8Array; desc?: Uint8Array; gop: Uint8Array[]; restart: () => void; restartedAt: number };
  /** Android: the width frames are requested at, and how to re-request at another. */
  streamW?: number;
  restart?: () => void;
}
const screens = new Map<string, Screen>();
/** Frames sent to viewers that have since closed (plus live ones, in /api/stats). */
let totalSent = 0;

/** Android frame widths: a grid card is ~250 CSS px, so 180 is plenty; 360 for the one in use. */
const GRID_W = 180, FULL_W = 360;

/** Ask the emulator for the frame size the viewers need: 4× fewer bytes while all are on the grid. */
function retune(sc: Screen) {
  if (!sc.restart) return;
  const want = [...sc.viewers].some((ws) => ws.data.fps >= MAX_FPS) ? FULL_W : GRID_W;
  if (want !== sc.streamW) { sc.streamW = want; sc.restart(); }
}
const GRID_FPS = 5, MAX_FPS = 30;
/** Past this much unsent data a viewer is not keeping up: hold the frame until it drains. */
const BACKLOG = 1024 * 1024;

/** A frame as it came off the device. Framed for the wire only when a viewer is due one. */
interface RawFrame { kind: number; payload: Uint8Array; w: number; h: number }

const encode = ({ kind, payload, w, h }: RawFrame) => {
  const msg = new Uint8Array(5 + payload.length);
  const dv = new DataView(msg.buffer);
  dv.setUint8(0, kind); dv.setUint16(1, w); dv.setUint16(3, h);
  msg.set(payload, 5);
  return msg;
};

/** Send at the viewer's rate. Frames in between are replaced, never queued, and the last one lands. */
function pace(ws: Sock, msg: RawFrame) {
  ws.data.pending = msg;
  if (ws.data.timer) return;
  const interval = 1000 / ws.data.fps;
  const due = ws.data.lastSent + interval - Date.now();
  const flush = () => {
    ws.data.timer = undefined;
    const m = ws.data.pending;
    if (!m) return;
    if (ws.getBufferedAmount() > BACKLOG) { ws.data.timer = setTimeout(flush, 50); return; }
    ws.data.pending = undefined;
    ws.data.lastSent = Date.now();
    ws.data.sent++;
    ws.sendBinary(encode(m));
  };
  if (due <= 0) flush(); else ws.data.timer = setTimeout(flush, due);
}

function broadcast(sc: Screen, kind: number, payload: Uint8Array, w = 0, h = 0) {
  const msg: RawFrame = { kind, payload, w, h };
  sc.last = msg;
  for (const ws of sc.viewers) pace(ws, msg);
}
/** A status line under the screen. The same text is sent at most every 3 s per viewer. */
function notice(ws: Sock, text: string) {
  if (ws.data.lastNotice?.text === text && Date.now() - ws.data.lastNotice.at < 3000) return;
  ws.data.lastNotice = { text, at: Date.now() };
  ws.send(JSON.stringify({ t: "notice", text }));
}

/** Stop a screen's capture for good and forget it. Safe to call twice, and before setup ends. */
function shutScreen(key: string, sc: Screen) {
  sc.closed = true;
  try { sc.stop(); } catch { /* already down */ }
  if (screens.get(key) === sc) screens.delete(key);
}

/**
 * Poll a still image every `everyMs` (for sims, and emulators started without -grpc). Failed
 * grabs back off to 30 s, and the loop ends when the screen is shut (the refresh shuts screens
 * of devices that are gone).
 */
function pollStills(sc: Screen, grab: (file: string) => Promise<boolean>, kind: number, everyMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "slimdev-shot-"));
  const file = join(dir, kind === 2 ? "s.jpg" : "s.png");
  let live = true, failures = 0;
  (async () => {
    while (live && !sc.closed) {
      const t0 = Date.now();
      let ok = false;
      try { ok = await grab(file); if (ok) broadcast(sc, kind, readFileSync(file)); } catch { ok = false; }
      failures = ok ? 0 : failures + 1;
      if (failures === 3) for (const ws of sc.viewers) notice(ws, "Screenshots are failing; retrying less often.");
      await Bun.sleep(stillsDelay(everyMs, failures, Date.now() - t0));
    }
    rmSync(dir, { recursive: true, force: true });
  })();
  return () => { live = false; };
}

/**
 * The screen for `key`, set up on first use. Setup awaits (screen size, the serve-sim helper:
 * up to minutes), and the viewer that asked can close meanwhile: `sc.closed` is checked after
 * every await, so a screen shut during setup never starts a capture nobody can stop.
 */
async function openScreen(id: string, key: string, codec: "h264" | "mjpeg"): Promise<Screen> {
  const existing = screens.get(key);
  if (existing) return existing;
  if (!devices.some((d) => d.id === id)) await refresh(); // a socket can beat the first snapshot
  const again = screens.get(key); // another viewer may have set it up during that await
  if (again) return again;
  const v = devices.find((d) => d.id === id);
  const sc: Screen = { id, openedAt: Date.now(), viewers: new Set(), stop: () => {} };
  if (!v) { sc.closed = true; return sc; } // not booted: nothing to capture, nothing to register
  screens.set(key, sc);
  if (v?.platform === "android") {
    sc.size = await android.screenSize(id);
    if (sc.closed) return sc;
    if (v.grpcPort && sc.size) {
      const client = new EmulatorClient(v.grpcPort, v.grpcToken ? android.discovery(v.pid).grpcToken : undefined);
      sc.client = client;
      const size = sc.size;
      let cancel = () => {};
      let live = true, gen = 0;
      const start = () => {
        const mine = ++gen; // a cancelled stream must not schedule its own restart
        const w = sc.streamW ?? GRID_W, h = Math.round((w * size.h) / size.w);
        cancel = client.streamScreenshot(w, h, (f: Frame) => broadcast(sc, 1, f.rgb, f.width, f.height), (err) => {
          if (!live || mine !== gen) return;
          if (err) for (const ws of sc.viewers) notice(ws, `stream ended: ${err.message}`);
          setTimeout(() => live && mine === gen && start(), 1500);
        });
      };
      sc.streamW = GRID_W;
      sc.restart = () => { cancel(); start(); };
      start();
      sc.stop = () => { live = false; gen++; cancel(); client.close(); };
    } else {
      sc.stop = pollStills(sc, async (file) => {
        const r = Bun.spawn([ADB, "-s", id, "exec-out", "screencap", "-p"], { stdout: Bun.file(file) });
        return (await r.exited) === 0;
      }, 3, 1200);
    }
  } else if (!id.startsWith("emulator-")) {
    // serve-sim: live MJPEG and HID input. Without it, a screenshot every 1.5 s.
    const helper = await servesim.ensureHelper(id).catch(() => undefined);
    if (sc.closed) return sc;
    if (helper && codec === "h264") {
      sc.sim = new servesim.HelperSocket(helper.wsUrl);
      startH264(sc, servesim.avccUrl(helper));
    } else if (helper) {
      sc.sim = new servesim.HelperSocket(helper.wsUrl);
      let live = true, cancel = () => {};
      const start = () => {
        cancel = servesim.readMjpeg(helper.streamUrl, (jpeg) => broadcast(sc, 2, jpeg), (err) => {
          if (!live) return;
          if (err) for (const ws of sc.viewers) notice(ws, `stream ended: ${err.message}`);
          setTimeout(() => live && start(), 1500);
        });
      };
      start();
      sc.stop = () => { live = false; cancel(); sc.sim?.close(); };
    } else {
      sc.stop = pollStills(sc, (file) => ios.screenshotSim(id, file), 2, 1500);
    }
  }
  return sc;
}

// ---------------------------------------------------------------- iOS over H.264
//
// Delta frames cannot be dropped the way JPEGs can, so H.264 viewers get every frame, in order
// (~6.5 KB each), and the page decides what to draw. A viewer that falls behind is parked until
// the next keyframe; since serve-sim sends one keyframe per subscription, getting one means
// re-subscribing upstream, rate-limited. A viewer joining mid-stream is replayed the decoder
// description and the frames since the last keyframe.

const H264 = { desc: 4, key: 5, delta: 6 } as const;
/** Past this many frames since the last keyframe, re-subscribe instead of keeping them for joiners. */
const MAX_GOP = 600;

function sendNow(ws: Sock, msg: Uint8Array) { ws.data.sent++; ws.sendBinary(msg); }

function startH264(sc: Screen, url: string) {
  let live = true, cancel = () => {};
  const state = { gop: [] as Uint8Array[], restartedAt: 0, restart: () => {} } as NonNullable<Screen["h264"]>;
  sc.h264 = state;
  const onMessage = (type: number, payload: Uint8Array) => {
    if (type === servesim.AVCC.jpeg) {
      state.jpeg = payload;
      const msg = encode({ kind: 2, payload, w: 0, h: 0 });
      for (const ws of sc.viewers) sendNow(ws, msg);
    } else if (type === servesim.AVCC.description) {
      state.desc = payload;
      state.gop = [];
      const msg = encode({ kind: H264.desc, payload, w: 0, h: 0 });
      for (const ws of sc.viewers) sendNow(ws, msg);
    } else if (type === servesim.AVCC.key || type === servesim.AVCC.delta) {
      const key = type === servesim.AVCC.key;
      const msg = encode({ kind: key ? H264.key : H264.delta, payload, w: 0, h: 0 });
      if (key) state.gop = [msg];
      else if (state.gop.length) state.gop.push(msg);
      if (state.gop.length > MAX_GOP) { state.gop = []; state.restart(); }
      for (const ws of sc.viewers) {
        if (key) ws.data.stalled = false;
        if (ws.data.stalled) continue;
        if (ws.getBufferedAmount() > 2 * BACKLOG) { ws.data.stalled = true; state.restart(); continue; }
        sendNow(ws, msg);
      }
    }
  };
  const start = () => {
    cancel = servesim.readAvcc(url, onMessage, (err) => {
      if (!live) return;
      if (err) for (const ws of sc.viewers) notice(ws, `stream ended: ${err.message}`);
      setTimeout(() => live && start(), 1500);
    });
  };
  state.restart = () => {
    if (Date.now() - state.restartedAt < 3000) return;
    state.restartedAt = Date.now();
    cancel(); start(); // a fresh subscription opens with a JPEG, the description and a keyframe
  };
  start();
  sc.stop = () => { live = false; cancel(); sc.sim?.close(); };
}

function joinH264(sc: Screen, ws: Sock) {
  const st = sc.h264!;
  if (st.jpeg) sendNow(ws, encode({ kind: 2, payload: st.jpeg, w: 0, h: 0 }));
  if (st.desc) sendNow(ws, encode({ kind: H264.desc, payload: st.desc, w: 0, h: 0 }));
  for (const m of st.gop) sendNow(ws, m);
}

function closeViewer(ws: Sock) {
  ws.data.closed = true;
  if (ws.data.timer) clearTimeout(ws.data.timer);
  const sc = screens.get(ws.data.key);
  if (!sc) return;
  if (sc.viewers.delete(ws)) totalSent += ws.data.sent;
  retune(sc);
  // Nobody watching: stop the upstream capture (gRPC stream, MJPEG reader) too. This also runs
  // when the socket closed while its screen was still being set up (it was never a viewer).
  if (!sc.viewers.size) shutScreen(ws.data.key, sc);
}


/**
 * Keys without the gRPC bridge go through `adb shell input`, ~0.3 s a call: one batch at a time,
 * so they land in order, and the keys that piled up meanwhile go together as the next batch.
 */
async function adbKeys(ws: Sock, key: string) {
  if (ws.data.keys) { ws.data.keys.push(key); return; }
  const queue = ws.data.keys = [key];
  try {
    while (queue.length) {
      for (const args of android.adbKeyCommands(queue.splice(0))) {
        const r = await runAsync([ADB, "-s", ws.data.id, "shell", "input", ...args]);
        if (r.code !== 0) notice(ws, `adb input ${args[0]} failed: ${r.stderr.trim()}`);
      }
    }
  } finally { ws.data.keys = undefined; }
}

async function input(ws: Sock, msg: any) {
  const id = ws.data.id;
  if (msg.t === "rate") {
    ws.data.fps = Math.max(1, Math.min(MAX_FPS, Number(msg.fps) || GRID_FPS));
    const sc = screens.get(ws.data.key);
    if (sc) retune(sc);
    if (ws.data.fps === MAX_FPS && sc?.last) pace(ws, sc.last);
    return;
  }
  const c = liveClaim(readState(), id);
  if (!c || !sameOwner(c.owner, me)) return notice(ws, "Take control of this device first.");
  noteUse(id);
  const v = devices.find((d) => d.id === id);
  const sc = screens.get(ws.data.key);
  if (v?.platform === "ios") {
    if (!sc?.sim) return notice(ws, "No serve-sim helper for this simulator; the view is read-only.");
    try {
      if (msg.t === "touch") {
        const phase = !msg.down ? "end" : ws.data.touching ? "move" : "begin";
        ws.data.touching = !!msg.down;
        await sc.sim.send(servesim.touchPacket(phase, msg.x, msg.y));
      } else if (msg.t === "key") {
        const usage = servesim.hidUsage(String(msg.code));
        if (usage) await sc.sim.send(servesim.keyPacket(msg.phase === "up" ? "up" : "down", usage));
      } else if (msg.t === "button" && ["home", "lock", "siri"].includes(msg.name)) {
        await sc.sim.send(servesim.buttonPacket(msg.name));
      }
    } catch (e) { notice(ws, (e as Error).message); }
    return;
  }
  try {
    if (msg.t === "touch" && sc?.client && sc.size) {
      await sc.client.touch(msg.x * sc.size.w, msg.y * sc.size.h, !!msg.down);
    } else if (msg.t === "touch" && sc?.size) {
      // No gRPC bridge: replay the press as one adb tap or swipe when the finger lifts.
      const px = (n: number, span: number) => String(Math.round(n * span));
      if (msg.down) { ws.data.downAt = { x: msg.x, y: msg.y, t: Date.now() }; return; }
      const from = ws.data.downAt ?? { x: msg.x, y: msg.y, t: Date.now() };
      ws.data.downAt = undefined;
      const moved = Math.hypot(msg.x - from.x, msg.y - from.y) > 0.01;
      await runAsync(moved
        ? [ADB, "-s", id, "shell", "input", "swipe", px(from.x, sc.size.w), px(from.y, sc.size.h), px(msg.x, sc.size.w), px(msg.y, sc.size.h), String(Math.max(80, Date.now() - from.t))]
        : [ADB, "-s", id, "shell", "input", "tap", px(msg.x, sc.size.w), px(msg.y, sc.size.h)]);
    } else if (msg.t === "key" && msg.phase !== "up") {
      if (sc?.client) await sc.client.key({ key: String(msg.key) });
      else await adbKeys(ws, String(msg.key));
    } else if (msg.t === "button" && android.ANDROID_BUTTONS[msg.name]) {
      await runAsync([ADB, "-s", id, "shell", "input", "keyevent", android.ANDROID_BUTTONS[msg.name]]);
    }
  } catch (e) { notice(ws, (e as Error).message); }
}

// ---------------------------------------------------------------- CPU self-watchdog
//
// An idle server costs ~0% of a core. One measured spinning at 100% for days (a dead gRPC socket
// left in its event loop). If it ever burns more than SLIMDEV_CPU_WATCHDOG_PCT of a core for
// 5 min with no screen open, it logs and exits; the menu-bar app starts a fresh one.

function watchCpu() {
  const watch = new CpuWatch(env.cpuWatchdogPct);
  const timer = setInterval(() => {
    const u = process.cpuUsage();
    const pct = watch.sample(Date.now(), u.user + u.system, screens.size > 0);
    if (pct === undefined) return;
    log(`watchdog: ${pct.toFixed(0)}% of a core for 5 min with no screen open; exiting so the app restarts a clean server`);
    process.kill(process.pid, "SIGTERM"); // runs the dash.json cleanup in main.ts
    setTimeout(() => process.exit(0), 2000).unref();
  }, 30_000);
  timer.unref();
}

// ---------------------------------------------------------------- HTTP

const json = (body: unknown, status = 200) => Response.json(body, { status });
const failed = (e: unknown, status = 409) => json({ error: e instanceof SlimError ? e.message : String((e as Error)?.message ?? e) }, status);

/** SimSlim.app (github.com/mobai-app/simslim): clone, erase, delete — what slimdev leaves out. */
const simslimApp = () => ["/Applications/SimSlim.app", join(homedir(), "Applications", "SimSlim.app")].find((p) => existsSync(p));

/** Refused when another live session holds the device: taking it over is a separate, visible step. */
function heldByOther(id: string): string | undefined {
  const c = liveClaim(readState(), id);
  return c && !sameOwner(c.owner, me) ? c.owner.label : undefined;
}

/** The device's processes by memory, largest first; read-only, so it needs no claim. */
async function processes(id: string): Promise<Response> {
  const v = devices.find((d) => d.id === id);
  if (!v) return json({ error: "no such device" }, 404);
  try {
    const procs = v.platform === "ios" ? await ios.processesAsync(id) : await android.processesAsync(id);
    return json({
      platform: v.platform,
      // iOS: phys_footprint, which sums to the sim's cost. Android: guest RSS, which ranks but double-counts.
      metric: v.platform === "ios" ? "footprint" : "rss",
      count: procs.length,
      totalBytes: procs.reduce((n, p) => n + p.bytes, 0),
      processes: procs.slice(0, 40),
    });
  } catch (e) { return failed(e, 500); }
}

async function diskPlan(id: string): Promise<Response> {
  if (!devices.some((d) => d.id === id && d.platform === "ios")) return json({ error: "disk cleanup is for iOS simulators" }, 400);
  try { return json(await ios.diskPlanAsync(id)); } catch (e) { return failed(e, 500); }
}

/** simslim shuts the sim down, deletes the chosen data and boots it again. */
async function diskClean(id: string, categories: string[]): Promise<Response> {
  const v = devices.find((d) => d.id === id);
  if (v?.platform !== "ios") return json({ error: "disk cleanup is for iOS simulators" }, 400);
  const other = heldByOther(id);
  if (other) return json({ error: `${other} holds ${v.name}: take it over first` }, 409);
  // While it is shut down gc would otherwise forget the device, and its claim with it.
  withState((s) => { if (s.devices[id]) s.devices[id].maintenance = nowIso(); });
  try {
    const result = await ios.diskCleanAsync(id, categories);
    return json(result);
  } catch (e) { return failed(e, 500); }
  finally {
    withState((s) => { if (s.devices[id]) delete s.devices[id].maintenance; });
    simDiskAt = 0; // the card should show the smaller size now, not in 10 min
    refresh().then(refreshMemory);
  }
}

function authorized(req: Request, url: URL, port: number): boolean {
  const origin = req.headers.get("origin");
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return false;
  return (req.headers.get("x-slimdev-token") ?? url.searchParams.get("token")) === token;
}

function spawnUp(args: string[]) {
  const p = Bun.spawn([...self, ...args], { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: process.env });
  p.unref();
}

async function action(id: string, verb: string): Promise<Response> {
  try {
    switch (verb) {
      case "claim": withState((s) => claim(s, id, me)); break;
      case "takeover": withState((s) => claim(s, id, me, { force: true, note: "taken over from the dashboard" })); break;
      case "release": withState((s) => release(s, id, me, { force: true })); break;
      case "stop": {
        // Stopping waits for the device to exit (seconds): off the event loop.
        const r = await slimdev(["down", id, "--force"], 90_000);
        if (r.code !== 0) return json({ error: r.stderr.replace(/^slimdev: /gm, "").trim() }, 409);
        break;
      }
      default: return json({ error: `unknown action ${verb}` }, 400);
    }
  } catch (e) {
    return json({ error: e instanceof SlimError ? e.message : String(e) }, 409);
  }
  refresh();
  return json({ ok: true });
}

/** The token as the page URL carries it: `/?k=<token>`. Pure over its inputs, for tests. */
export const pageAuthorized = (url: URL, want: string) => url.searchParams.get("k") === want;

/** Bun.serve, retried on a free port when `port` is taken (7474 is also Neo4j's). */
function listen<T>(port: number, make: (port: number) => T): T {
  try { return make(port); }
  catch (e) {
    if (port === 0 || (e as { code?: string })?.code !== "EADDRINUSE") throw e;
    log(`port ${port} is in use: picking a free one (SLIMDEV_DASH_PORT sets another)`);
    return make(0);
  }
}

export function serve(port: number) {
  // With no device booted and no window open there is nothing to watch: every 60 s, plus at
  // once whenever state.json changes (every boot and stop through slimdev writes it).
  cadence(refresh, 2_500, () => (devices.length ? 15_000 : 60_000), stateChanged);
  // A sweep is one simslim call (~1.2 CPU-s per sim, more when disk is due); memory moves slowly.
  cadence(refreshMemory, 60_000, 120_000);
  cadence(gcTick, 60_000, 120_000);
  watchCpu();

  const server = listen(port, (p) => Bun.serve<SockData, never>({
    hostname: "127.0.0.1",
    port: p,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const port = srv.port ?? p; // the port actually bound (p may be 0)
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json({ error: "forbidden" }, 403); // DNS rebinding
      if (url.pathname === "/" || url.pathname === "/index.html") {
        // The page embeds the token: it is served only to whoever already has it (dash.json is 0600).
        if (!pageAuthorized(url, token)) {
          return new Response("slimdev dashboard: open it with `slimdev dash` (the page needs the token from ~/.cache/slimdev/dash.json).\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
        }
        return new Response(page.replace("__SLIMDEV_TOKEN__", token), {
          headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*", "cache-control": "no-store" },
        });
      }
      if (!authorized(req, url, port)) return json({ error: "forbidden" }, 403);
      if (url.pathname.startsWith("/ws/")) {
        const id = decodeURIComponent(url.pathname.slice(4));
        const codec = url.searchParams.get("codec") === "h264" && !id.startsWith("emulator-") ? "h264" : "mjpeg";
        const key = codec === "h264" ? `${id}#h264` : id;
        return srv.upgrade(req, { data: { id, key, codec, fps: GRID_FPS, lastSent: 0, sent: 0 } }) ? undefined : json({ error: "upgrade failed" }, 400);
      }
      if (url.pathname === "/api/stats") {
        const sent: Record<string, number> = {};
        for (const [key, sc] of screens) for (const ws of sc.viewers) sent[key] = (sent[key] ?? 0) + ws.data.sent; // "<udid>#h264" = H.264 viewers
        return json({ sent, frames: totalSent + Object.values(sent).reduce((a, b) => a + b, 0) });
      }
      if (url.pathname === "/api/devices") {
        if (req.headers.get("x-slimdev-client") !== "bar") {
          const wasIdle = !watched();
          pageSeenAt = Date.now();
          if (wasIdle && Date.now() - refreshedAt > 2_500) await refresh(); // the window just opened
        }
        return json({
          me: { key: me.key, label: me.label },
          hostFreePct,
          inactiveMin: env.inactiveMin,
          simslimApp: !!simslimApp(),
          devices: devices.map((d) => ({ ...d, memMb: memory.get(d.id), diskBytes: disk.get(d.id) })),
        });
      }
      const m = url.pathname.match(/^\/api\/devices\/([^/]+)\/(\w+)$/);
      if (m && req.method === "GET" && m[2] === "procs") return processes(decodeURIComponent(m[1]));
      if (m && req.method === "GET" && m[2] === "diskplan") return diskPlan(decodeURIComponent(m[1]));
      if (m && req.method === "POST" && m[2] === "diskclean") {
        const body = (await req.json().catch(() => ({}))) as { categories?: unknown };
        const cats = Array.isArray(body.categories) ? body.categories.map(String) : [];
        return diskClean(decodeURIComponent(m[1]), cats);
      }
      if (m && req.method === "POST") return action(decodeURIComponent(m[1]), m[2]);
      if (url.pathname === "/api/simslim" && req.method === "POST") {
        const app = simslimApp();
        if (!app) return json({ error: "SimSlim.app is not installed" }, 404);
        await runAsync(["open", app], 10_000);
        return json({ ok: true });
      }
      if (url.pathname === "/api/up" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { platform?: string; webview?: boolean; push?: boolean };
        if (body.platform === "ios") spawnUp(["ios", "up", ...(body.push ? ["--push"] : [])]);
        else if (body.platform === "android") spawnUp(["android", "up", ...(body.webview ? ["--webview"] : [])]);
        else return json({ error: "platform must be ios or android" }, 400);
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    },
    websocket: {
      async open(ws) {
        let sc = await openScreen(ws.data.id, ws.data.key, ws.data.codec);
        // Closed during setup: never add a dead socket; shut the screen if nobody else watches.
        if (ws.data.closed || ws.readyState !== 1) {
          if (!sc.viewers.size) shutScreen(ws.data.key, sc);
          return;
        }
        // Its screen was shut during setup (another viewer came and went): set up a fresh one.
        if (sc.closed) sc = await openScreen(ws.data.id, ws.data.key, ws.data.codec);
        if (ws.data.closed || ws.readyState !== 1 || sc.closed) {
          if (!sc.viewers.size) shutScreen(ws.data.key, sc);
          if (!ws.data.closed && ws.readyState === 1) notice(ws, "This device is not running.");
          return;
        }
        sc.viewers.add(ws);
        if (sc.h264) joinH264(sc, ws);
        else if (sc.last) pace(ws, sc.last);
        const v = devices.find((d) => d.id === ws.data.id);
        if (v?.displayNote) notice(ws, v.displayNote);
      },
      message(ws, raw) {
        if (typeof raw !== "string") return;
        try { input(ws, JSON.parse(raw)); } catch { /* ignore junk */ }
      },
      close(ws) { closeViewer(ws); },
    },
  }));
  log(`dashboard on http://127.0.0.1:${server.port}`);
  return { server, token };
}

