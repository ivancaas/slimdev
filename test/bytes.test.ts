import { expect, test } from "bun:test";
import { ByteQueue } from "../src/bytes";

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

test("frames split across many chunks come out byte-identical", () => {
  const q = new ByteQueue();
  const frames = [bytes(900_000, 1), bytes(216_000, 2), bytes(5, 3), bytes(400_000, 4)];
  const stream = new Uint8Array(frames.reduce((n, f) => n + 5 + f.length, 0));
  let at = 0;
  for (const f of frames) {
    new DataView(stream.buffer).setUint32(at + 1, f.length);
    stream.set(f, at + 5);
    at += 5 + f.length;
  }
  const out: Uint8Array[] = [];
  for (let i = 0; i < stream.length; i += 16_384) {
    q.push(stream.subarray(i, i + 16_384));
    while (q.length >= 5) {
      const len = q.uint32be(1);
      if (q.length < 5 + len) break;
      out.push(q.take(5, len));
      q.skip(5 + len);
    }
  }
  expect(out.length).toBe(frames.length);
  out.forEach((f, i) => expect(Buffer.from(f).equals(Buffer.from(frames[i]))).toBe(true));
  expect(q.length).toBe(0);
});

test("indexOf finds a needle that straddles pushes, within the limit", () => {
  const q = new ByteQueue();
  const enc = new TextEncoder();
  q.push(enc.encode("--frame\r\nContent-Length: 3\r"));
  expect(q.indexOf(enc.encode("\r\n\r\n"))).toBe(-1);
  q.push(enc.encode("\n\r\nabc"));
  const at = q.indexOf(enc.encode("\r\n\r\n"));
  expect(new TextDecoder().decode(q.view(at + 4))).toBe("abc");
  expect(q.indexOf(enc.encode("abc"), 10)).toBe(-1);
});

test("taken frames survive later pushes and compaction", () => {
  const q = new ByteQueue();
  q.push(bytes(200_000, 7));
  const kept = q.take(0, 200_000);
  q.skip(200_000);
  for (let i = 0; i < 20; i++) q.push(bytes(100_000, i));
  expect(Buffer.from(kept).equals(Buffer.from(bytes(200_000, 7)))).toBe(true);
});
