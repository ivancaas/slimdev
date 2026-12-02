// Small pure policies of the dashboard server, kept apart so tests need not start it.

/**
 * Delay before the next still-image grab: the normal period while grabs work, then 1.5 s,
 * 3 s, 6 s … up to 30 s after consecutive failures (a dead device must not cost a spawn every
 * 200 ms forever).
 */
export function stillsDelay(everyMs: number, failures: number, elapsedMs = 0): number {
  if (failures <= 0) return Math.max(200, everyMs - elapsedMs);
  return Math.min(30_000, 1500 * 2 ** (failures - 1));
}

/**
 * The server's CPU self-watchdog. Fed process.cpuUsage() totals; fires when the process has used
 * more than `limitPct` of one core over a full `windowMs` during which no screen was open. Any
 * sample with a screen open restarts the window: streaming legitimately costs CPU.
 */
export class CpuWatch {
  private samples: { t: number; cpuUs: number }[] = [];
  constructor(private readonly limitPct: number, private readonly windowMs = 5 * 60_000) {}

  /** Returns the average % of a core over the window when it should fire, else undefined. */
  sample(t: number, cpuUs: number, screensOpen: boolean): number | undefined {
    if (!(this.limitPct > 0)) return undefined;
    if (screensOpen) { this.samples = [{ t, cpuUs }]; return undefined; }
    this.samples.push({ t, cpuUs });
    while (this.samples.length > 2 && t - this.samples[1].t >= this.windowMs) this.samples.shift();
    const first = this.samples[0];
    const span = t - first.t;
    if (span < this.windowMs) return undefined;
    const pct = ((cpuUs - first.cpuUs) / 1000 / span) * 100;
    return pct > this.limitPct ? pct : undefined;
  }
}
