import type { NextFunction, Request, Response } from 'express';

/** With the `u` flag a proper surrogate pair is one code point, so this matches only a lone half. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/**
 * T1-03: half of a surrogate pair (an emoji cut in two) passes JSON and schema checks and then fails in the database
 * as a 500. No text field can store it, so the whole body is refused with a 400 before any route sees it.
 */
export function rejectIllFormedText(req: Request, res: Response, next: NextFunction): void {
  const pending: unknown[] = [req.body];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (LONE_SURROGATE.test(value)) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'A value in the request is not valid' } });
        return;
      }
    } else if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
      for (const [key, child] of Object.entries(value)) pending.push(key, child);
    }
  }
  next();
}
