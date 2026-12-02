// A minimal gRPC client for the Android emulator's EmulatorController
// ($ANDROID_HOME/emulator/lib/emulator_controller.proto), on node:http2 with a hand-rolled
// protobuf codec for the four messages we use. No dependencies: the dashboard ships as one
// binary, and the emulator's API is stable enough that Android Studio's embedded view uses it.
import http2 from "node:http2";
import { ByteQueue } from "./bytes";

const SERVICE = "/android.emulation.control.EmulatorController/";

// ---------------------------------------------------------------- protobuf, just enough

function varint(n: number, out: number[]) {
  let v = n >>> 0;
  if (n < 0) { // int32 negatives are sign-extended to 10 bytes on the wire
    let lo = n >>> 0, hi = 0xffffffff;
    for (let i = 0; i < 9; i++) { out.push((lo & 0x7f) | 0x80); lo = (lo >>> 7) | ((hi & 0x7f) << 25); hi >>>= 7; }
    out.push(1);
    return;
  }
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
}

export class Pb {
  private b: number[] = [];
  int(field: number, v: number | undefined) { if (v) { varint((field << 3) | 0, this.b); varint(v, this.b); } return this; }
  str(field: number, s: string | undefined) { if (s) this.bytes(field, new TextEncoder().encode(s)); return this; }
  msg(field: number, m: Pb) { return this.bytes(field, m.done()); }
  bytes(field: number, v: Uint8Array) { varint((field << 3) | 2, this.b); varint(v.length, this.b); for (const x of v) this.b.push(x); return this; }
  done() { return Uint8Array.from(this.b); }
}

/** Decode one level of a message: field number → last value (varint as number, length-delimited as bytes). */
export function decode(buf: Uint8Array): Map<number, number | Uint8Array> {
  const out = new Map<number, number | Uint8Array>();
  let i = 0;
  const read = () => { let r = 0, s = 0, x: number; do { x = buf[i++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (i < buf.length) {
    const tag = read(), field = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) out.set(field, read());
    else if (wire === 2) { const n = read(); out.set(field, buf.subarray(i, i + n)); i += n; }
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else break;
  }
  return out;
}

/** gRPC errors from the emulator echo the bearer token back; never pass that on. */
const redact = (m?: string) => decodeURIComponent(m ?? "").replace(/Bearer\s+\S+/g, "Bearer <redacted>");

const frame = (msg: Uint8Array) => {
  const f = new Uint8Array(5 + msg.length);
  new DataView(f.buffer).setUint32(1, msg.length);
  f.set(msg, 5);
  return f;
};

// ---------------------------------------------------------------- client

export interface Frame { width: number; height: number; rgb: Uint8Array; seq: number }

export class EmulatorClient {
  private session?: http2.ClientHttp2Session;
  constructor(readonly port: number, private readonly token?: string) {}

  private conn() {
    if (!this.session || this.session.closed || this.session.destroyed) {
      const session = http2.connect(`http://127.0.0.1:${this.port}`);
      // A dead peer (the emulator exited) must not leave its socket behind: a graceful close never
      // completes against it, and the half-closed socket kept the dashboard's event loop spinning
      // at 100% of a core. Destroy on every way a session can end.
      const drop = () => {
        if (!session.destroyed) session.destroy();
        if (this.session === session) this.session = undefined;
      };
      session.on("error", drop);
      session.on("goaway", drop);
      session.on("close", drop);
      session.unref();
      this.session = session;
    }
    return this.session;
  }

  private headers(method: string) {
    return {
      ":method": "POST", ":path": SERVICE + method, "content-type": "application/grpc", te: "trailers",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  /** One request, one response. Resolves with the response message bytes. */
  unary(method: string, msg: Uint8Array, timeoutMs = 5000): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const req = this.conn().request(this.headers(method));
      const chunks: Buffer[] = [];
      let status: string | undefined, message: string | undefined;
      const timer = setTimeout(() => { req.close(); reject(new Error(`${method}: timeout`)); }, timeoutMs);
      const grab = (h: http2.IncomingHttpHeaders) => { status ??= h["grpc-status"] as string; message ??= h["grpc-message"] as string; };
      req.on("response", grab);
      req.on("trailers", grab);
      req.on("data", (d: Buffer) => chunks.push(d));
      req.on("error", (e) => { clearTimeout(timer); reject(e); });
      req.on("close", () => {
        clearTimeout(timer);
        if (status && status !== "0") return reject(new Error(`${method}: grpc ${status} ${redact(message)}`));
        const all = Buffer.concat(chunks);
        resolve(all.length >= 5 ? all.subarray(5, 5 + all.readUInt32BE(1)) : new Uint8Array());
      });
      req.end(frame(msg));
    });
  }

  /**
   * Stream the screen as RGB888 scaled to `width`×`height`. The emulator sends a frame only
   * when the display changes. Returns a function that ends the stream.
   */
  streamScreenshot(width: number, height: number, onFrame: (f: Frame) => void, onEnd: (err?: Error) => void): () => void {
    const fmt = new Pb().int(1, 2 /* RGB888 */).int(3, width).int(4, height).done();
    const req = this.conn().request(this.headers("streamScreenshot"));
    const q = new ByteQueue();
    let ended = false, status: string | undefined, message: string | undefined;
    const finish = (err?: Error) => { if (!ended) { ended = true; onEnd(err); } };
    const grab = (h: http2.IncomingHttpHeaders) => { status ??= h["grpc-status"] as string; message ??= h["grpc-message"] as string; };
    req.on("response", grab);
    req.on("trailers", grab);
    req.on("data", (d: Buffer) => {
      q.push(d);
      while (q.length >= 5) {
        const len = q.uint32be(1);
        if (q.length < 5 + len) break;
        const img = decode(q.take(5, len)); // one copy per frame; the queue's memory is reused
        q.skip(5 + len);
        const f = img.get(1) instanceof Uint8Array ? decode(img.get(1) as Uint8Array) : new Map();
        const rgb = img.get(4);
        if (rgb instanceof Uint8Array) {
          onFrame({ width: Number(f.get(3) ?? width), height: Number(f.get(4) ?? height), rgb, seq: Number(img.get(5) ?? 0) });
        }
      }
    });
    req.on("error", (e) => finish(e));
    req.on("close", () => finish(status && status !== "0" ? new Error(`grpc ${status} ${redact(message)}`) : undefined));
    req.end(frame(fmt));
    return () => { if (!req.closed) req.close(http2.constants.NGHTTP2_CANCEL); };
  }

  /** A touch at device pixels; pressure 0 lifts the finger. */
  touch(x: number, y: number, down: boolean) {
    const t = new Pb().int(1, Math.round(x)).int(2, Math.round(y)).int(3, 0).int(4, down ? 1 : 0).int(5, down ? 10 : 0);
    return this.unary("sendTouch", new Pb().msg(1, t).done());
  }

  /** A key by its DOM `KeyboardEvent.key` name ("Enter", "Backspace", "a"), or free text. */
  key(opts: { key?: string; text?: string }) {
    const m = new Pb().int(2, 2 /* keypress */).str(4, opts.key).str(5, opts.text);
    return this.unary("sendKey", m.done());
  }

  close() {
    const s = this.session;
    this.session = undefined;
    if (s && !s.destroyed) s.destroy();
  }
}
