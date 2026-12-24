import type { NextFunction, Request, Response } from 'express';

export interface WriteLimits {
  /** Writes one account may send in a minute, dose recording apart. */
  writes: number;
  /** Dose recording and corrections: `/courses/:id/intakes` and `/intakes/:id`. */
  doseWrites: number;
}

const WINDOW_MS = 60_000;
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const DOSE_PATH = /\/(courses\/[^/]+\/intakes|intakes\/[^/]+)\/?$/i;

/**
 * T14-02: a per-account brake on writes, run after sign-in is verified. The account is the verified token's user,
 * never anything the client names (rule 3). Counts are held in memory, so each API task counts on its own; the
 * shared gateway throttle still sits in front. Nothing is logged.
 */
export function createWriteLimiter(limits: WriteLimits, now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  let sweptAt = now();

  return (req: Request, res: Response, next: NextFunction): void => {
    const userId = req.authContext?.userId;
    if (!userId || READS.has(req.method)) return next();
    const t = now();
    if (t - sweptAt >= WINDOW_MS) {
      for (const [key, w] of windows) if (t - w.start >= WINDOW_MS) windows.delete(key);
      sweptAt = t;
    }
    const dose = DOSE_PATH.test(req.originalUrl.split('?', 1)[0] ?? '');
    const key = `${dose ? 'dose' : 'write'}:${userId}`;
    let window = windows.get(key);
    if (!window || t - window.start >= WINDOW_MS) {
      window = { start: t, count: 0 };
      windows.set(key, window);
    }
    if (window.count >= (dose ? limits.doseWrites : limits.writes)) {
      const retryAfterSeconds = Math.max(1, Math.ceil((window.start + WINDOW_MS - t) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many changes. Try again shortly.', details: { retryAfterSeconds } } });
      return;
    }
    window.count += 1;
    next();
  };
}
