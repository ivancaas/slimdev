/**
 * An append-at-the-end, consume-from-the-front byte buffer with amortized O(1) appends.
 *
 * Frame streams arrive in 16–64 KB network chunks while one frame is 216 KB (iOS JPEG) to 864 KB
 * (Android RGB). Concatenating the whole buffer on every chunk copies each frame dozens of times —
 * measured at ~24% of a core for four devices — so this grows by doubling and compacts lazily.
 */
export class ByteQueue {
  private buf = new Uint8Array(256 * 1024);
  private start = 0;
  private end = 0;

  get length() { return this.end - this.start; }

  push(chunk: Uint8Array) {
    if (this.end + chunk.length > this.buf.length) {
      const live = this.length;
      if (live + chunk.length <= this.buf.length / 2) {
        this.buf.copyWithin(0, this.start, this.end); // enough room once the consumed front is dropped
      } else {
        let cap = this.buf.length;
        while (cap < (live + chunk.length) * 2) cap *= 2;
        const next = new Uint8Array(cap);
        next.set(this.buf.subarray(this.start, this.end));
        this.buf = next;
      }
      this.start = 0;
      this.end = live;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
  }

  /** A view of the unread bytes. Valid until the next push. */
  view(from = 0, to = this.length) { return this.buf.subarray(this.start + from, this.start + Math.min(to, this.length)); }

  /** Copy out `n` bytes at `from` (a frame must outlive the buffer's next compaction). */
  take(from: number, n: number) { return this.buf.slice(this.start + from, this.start + from + n); }

  byte(i: number) { return this.buf[this.start + i]; }
  uint32be(i: number) { const b = this.buf, o = this.start + i; return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }

  skip(n: number) {
    this.start += Math.min(n, this.length);
    if (this.start === this.end) this.start = this.end = 0;
  }

  /** Index of `needle` in the unread bytes, searching at most `limit` bytes; -1 if absent. */
  indexOf(needle: Uint8Array, limit = this.length): number {
    const max = Math.min(this.length, limit) - needle.length;
    outer: for (let i = 0; i <= max; i++) {
      for (let j = 0; j < needle.length; j++) if (this.buf[this.start + i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }
}
