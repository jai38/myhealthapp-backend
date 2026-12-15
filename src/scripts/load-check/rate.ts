import type { Sample } from './stats.js';

export interface RateResult {
  samples: Sample[];
  /** Calls the client could not start because too many were already in flight. */
  skipped: number;
  /** Rate actually achieved, requests started per second. */
  achievedRps: number;
}

/**
 * Open loop: starts `rps` calls a second for `seconds`, whether or not earlier ones have finished, so a slow
 * server shows up as latency and not as a lower rate. Waits for the stragglers at the end.
 */
export async function runAtRate(rps: number, seconds: number, fire: (i: number) => Promise<Sample>, maxInFlight = 2000): Promise<RateResult> {
  const samples: Sample[] = [];
  const pending = new Set<Promise<void>>();
  let started = 0;
  let skipped = 0;
  const t0 = performance.now();
  const target = rps * seconds;

  await new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      const elapsed = (performance.now() - t0) / 1000;
      const due = Math.min(target, Math.floor(elapsed * rps));
      while (started < due) {
        const i = started;
        started += 1;
        if (pending.size >= maxInFlight) {
          skipped += 1;
          continue;
        }
        const p: Promise<void> = fire(i)
          .then((s) => {
            samples.push(s);
          })
          .catch(() => {
            samples.push({ status: 0, ms: 0, label: 'client_error' });
          })
          .finally(() => {
            pending.delete(p);
          });
        pending.add(p);
      }
      if (started >= target) {
        clearInterval(tick);
        resolve();
      }
    }, 10);
  });
  await Promise.all(pending);
  const wall = (performance.now() - t0) / 1000;
  return { samples, skipped, achievedRps: Math.round(((started - skipped) / wall) * 10) / 10 };
}
