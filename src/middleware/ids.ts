import type { NextFunction, Request, Response, Router } from 'express';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * A malformed id is answered exactly like a missing record or another patient's record (rule 4):
 * 404 with the standard error shape. The id never reaches the database, so no driver text can leak.
 */
export function sendIdNotFound(res: Response, code = 'NOT_FOUND', message = 'Not found'): void {
  res.status(404).json({ error: { code, message } });
}

/**
 * Registers a param check on `router` for each path parameter name: anything that is not a UUID
 * gets the 404 above before any handler runs. Call it once per router, before the routes.
 */
export function requireUuidParams(
  router: Router,
  names: readonly string[],
  notFound?: { code: string; message: string },
): void {
  for (const name of names) {
    router.param(name, (_req: Request, res: Response, next: NextFunction, value: string) => {
      if (!isUuid(value)) {
        sendIdNotFound(res, notFound?.code, notFound?.message);
        return;
      }
      next();
    });
  }
}
