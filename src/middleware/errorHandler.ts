import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { ChangedElsewhere, IfMatchInvalid } from './if-match.js';
import { isBusy, ServiceBusyError } from './busy.js';

/**
 * Errors from express.json() (body-parser) carry a 4xx `status` and a `type`. Their messages can
 * quote part of the body, so the reply uses fixed text and never echoes them.
 */
function bodyParserError(err: unknown): { status: number; code: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { status?: unknown; type?: unknown };
  if (typeof e.type !== 'string' || typeof e.status !== 'number' || e.status < 400 || e.status >= 500) {
    return null;
  }
  switch (e.type) {
    case 'entity.parse.failed':
      return { status: 400, code: 'INVALID_JSON', message: 'The request body is not valid JSON' };
    case 'entity.too.large':
      return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'The request body is larger than 1 MB' };
    default:
      return { status: e.status, code: 'BAD_REQUEST', message: 'The request body could not be read' };
  }
}

/**
 * Prisma failures that come from the caller's input, not from a fault in the server. The reply
 * never carries the driver text: it can hold the query and its values.
 */
function prismaInputError(err: unknown): { status: number; code: string; message: string } | null {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case 'P2023': // inconsistent column data, such as a malformed UUID
      case 'P2025': // the record the operation needs does not exist
        return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
      case 'P2000': // value too long for the column
        return { status: 400, code: 'VALIDATION_ERROR', message: 'A value in the request is not valid' };
      case 'P2010': // raw query failed: the scope lock or the NUL-byte case; anything else is a fault
        if (scopeDenied(err.meta) || scopeDenied(err.message)) return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
        return invalidText(err.meta?.code) ? validationError() : null;
      default:
        return null;
    }
  }
  if (err instanceof Prisma.PrismaClientUnknownRequestError) {
    if (scopeDenied(err.message)) return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
    return invalidText(err.message) ? validationError() : null;
  }
  return null;
}

/**
 * Phase 12: app_set_scope refused the request's patient/user pair, because the user's access ended after the guard
 * checked it (a revoke committed mid-request). That is the same answer as no access: 404 (rule 4).
 */
function scopeDenied(value: unknown): boolean {
  return /app_set_scope_denied/.test(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
}

function validationError() {
  return { status: 400, code: 'VALIDATION_ERROR', message: 'A value in the request is not valid' };
}

/** Postgres 22021 (invalid byte sequence, such as a NUL byte) and 22P05 (untranslatable character). */
function invalidText(value: unknown): boolean {
  return typeof value === 'string' && /22021|22P05|0x00|invalid byte sequence/i.test(value);
}

/** The log line holds the request id, the error class and any code, and nothing from the message. */
function logUnexpected(err: unknown, req: Request, event = 'unexpected_error'): void {
  const e = err as { name?: unknown; code?: unknown } | null;
  console.error(
    JSON.stringify({
      level: 'error',
      event,
      requestId: req.requestId ?? null,
      errorName: typeof e?.name === 'string' ? e.name : 'NonError',
      errorCode: typeof e?.code === 'string' ? e.code : null,
    }),
  );
}

export const errorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void => {
  // Never leak PHI, stack traces, driver or SQL text to the client, in any environment.
  // Phase 10 D15: a covered edit whose If-Match is stale, or not a timestamp. Nothing was written.
  if (err instanceof ChangedElsewhere) {
    res.status(409).json({ error: { code: 'CHANGED_ELSEWHERE', message: err.message, details: { updatedAt: err.updatedAt } } });
    return;
  }
  if (err instanceof IfMatchInvalid) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: [{ path: 'If-Match', message: err.message }] } });
    return;
  }

  const bodyError = bodyParserError(err);
  if (bodyError) {
    res.status(bodyError.status).json({ error: { code: bodyError.code, message: bodyError.message } });
    return;
  }

  if (isBusy(err)) {
    // Logged like any fault (ids and codes only): the earliest sign that the task is full.
    logUnexpected(err, req, 'service_busy');
    res.setHeader('Retry-After', String(err instanceof ServiceBusyError ? err.retryAfterSeconds : 2));
    res.status(503).json({ error: { code: 'BUSY', message: 'The server is busy. Please try again in a moment' } });
    return;
  }

  const inputError = prismaInputError(err);
  if (inputError) {
    res.status(inputError.status).json({ error: { code: inputError.code, message: inputError.message } });
    return;
  }

  // Every route validates client input itself and answers 400 VALIDATION_ERROR. Anything else that
  // reaches here, a ZodError included, is a server fault: a generic 500 with no field paths.
  logUnexpected(err, req);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
};
