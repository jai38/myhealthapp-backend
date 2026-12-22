import express, { Router, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import type { PhoneAuthService } from './phone-auth-service.js';
import { DELETION_WINDOW_DAYS } from '../account/lifecycle.js';
import { clientIp, codeRequestBody, sendCodeFailure, sendLocked, validationError } from './routes.js';

/** The only browser origins that may call these routes (the website). A dev copy of the page can be added by env. */
export const WEB_DELETION_ORIGINS = ['https://ayoreni.com', 'https://www.ayoreni.com'] as const;

const uuid = z.string().uuid();
const RequestSchema = z.object({ phone: z.string().max(32), installId: uuid, channel: z.enum(['WHATSAPP', 'SMS']).optional() }).strict();
const VerifySchema = z.object({ requestId: uuid, code: z.string().regex(/^\d{6}$/, 'code must be 6 digits') }).strict();

/**
 * EG-11: public routes behind the web page `ayoreni.com/delete-account` (Google Play requires a web way to ask for deletion).
 * Mounted at /public/account-deletion, before the app-wide CORS. They carry their own CORS (the website only) and the
 * deletion token they hand out is useless anywhere else (`typ: web-deletion`, never accepted by the auth middleware).
 */
export function createWebDeletionRouter(service: PhoneAuthService, opts: { devOrigin?: string } = {}): Router {
  const router = Router();
  const allowed: string[] = [...WEB_DELETION_ORIGINS, ...(opts.devOrigin ? [opts.devOrigin] : [])];
  router.use(
    cors({
      origin: (origin, cb) => cb(null, origin !== undefined && allowed.includes(origin) ? origin : false),
      methods: ['POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'], // step 3 sends the deletion token
      credentials: false,
      maxAge: 600,
    }),
  );
  router.use(express.json({ limit: '4kb', inflate: false }));
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Step 1: a code to the number. Same rules, limits and channels as sign-in; the reply never depends on an account.
  router.post('/code', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RequestSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.requestWebDeletionCode({ ...parsed.data, ip: clientIp(req) });
      if (!result.ok) return sendCodeFailure(res, result);
      res.status(200).json({ data: codeRequestBody(result) });
    } catch (err) {
      next(err);
    }
  });

  // Step 2: the code. Returns a ten-minute token that can only be used for step 3.
  router.post('/verify', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = VerifySchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const out = await service.verifyWebDeletionCode(parsed.data);
      if (out.ok) {
        res.status(200).json({ data: { deletionToken: out.token, expiresInSeconds: out.expiresInSeconds } });
        return;
      }
      if (out.error === 'WRONG_CODE') {
        res.status(400).json({ error: { code: 'WRONG_CODE', message: 'That code is not right', details: { attemptsLeft: out.attemptsLeft } } });
        return;
      }
      if (out.error === 'LOCKED') return sendLocked(res, out.retryAfterSeconds);
      res.status(410).json({ error: { code: 'CODE_EXPIRED', message: 'This code has expired. Ask for a new one.' } });
    } catch (err) {
      next(err);
    }
  });

  // Step 3: ask for deletion. Same 30-day wait as in the app. The reply is the same whether or not the number has an account.
  router.post('/request', async (req: Request, res: Response, next: NextFunction) => {
    try {
      // The body is empty: the token says whose account it is.
      const body = z.object({}).strict().safeParse(req.body ?? {});
      if (!body.success) return validationError(res, body.error);
      const header = req.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      const out = token ? await service.requestWebDeletion(token) : ({ ok: false, error: 'TOKEN_EXPIRED' } as const);
      if (!out.ok) {
        res.status(401).json({ error: { code: 'TOKEN_EXPIRED', message: 'That step has expired. Start again.' } });
        return;
      }
      res.status(200).json({ data: { requested: true, waitingDays: DELETION_WINDOW_DAYS, purgeAfter: out.purgeAfter.toISOString() } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
