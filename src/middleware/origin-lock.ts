import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/** Constant-time comparison that is also safe when the lengths differ. */
export function secretsMatch(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '', 'utf8');
  const b = Buffer.from(expected, 'utf8');
  // Compare against a same-length buffer when sizes differ so timing does not reveal the length.
  const ok = a.length === b.length;
  const same = timingSafeEqual(ok ? a : b, b);
  return ok && same;
}

/**
 * Origin lock for the CloudFront + WAF edge: only requests that carry the secret header the edge adds are served.
 * Anything else (someone calling the API gateway address directly) gets a plain 404. `/healthz` stays open.
 * Off when no secret is set. The secret is never logged.
 */
export function originLock(secret: string | undefined) {
  const expected = secret?.trim();
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!expected || req.path === '/healthz') return next();
    const header = req.headers['x-origin-verify'];
    const given = Array.isArray(header) ? header[0] : header;
    if (secretsMatch(given, expected)) return next();
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  };
}
