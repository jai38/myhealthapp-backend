import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { sendAccountInactive } from '../../middleware/auth.js';
import type { AccountLifecycle } from './lifecycle.js';

/** These calls take no body. Any key, `patientProfileId` included, is a 400 (rule 3). */
const EmptyBodySchema = z.object({}).strict();

/**
 * Mounted at /account (Plan v2 Phase 10 D2, D3, D5). Identity is the token's; the calls carry no identifiers.
 * A deactivated or pending-deletion account never reaches these: the auth middleware answers 401 ACCOUNT_INACTIVE first.
 */
export function createAccountRouter(
  lifecycle: AccountLifecycle,
  authMiddleware: RequestHandler,
  patientGuard: RequestHandler[],
): Router {
  const router = Router();

  const noBody = (req: Request, res: Response): boolean => {
    const parsed = EmptyBodySchema.safeParse(req.body ?? {});
    if (parsed.success) return true;
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(parsed.error) } });
    return false;
  };

  // D2: pause the account. Nothing is deleted.
  router.post('/deactivate', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!noBody(req, res)) return;
      const done = await lifecycle.deactivate(req.authContext!.userId);
      if (!done.ok) return sendAccountInactive(res);
      res.status(200).json({ data: { accountState: 'DEACTIVATED' } });
    } catch (err) {
      next(err);
    }
  });

  // D3: delete with a 30-day restore window.
  router.post('/deletion', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!noBody(req, res)) return;
      const done = await lifecycle.requestDeletion(req.authContext!.userId);
      if (!done.ok) return sendAccountInactive(res);
      res.status(200).json({ data: { accountState: 'PENDING_DELETION', purgeAfter: done.purgeAfter.toISOString() } });
    } catch (err) {
      next(err);
    }
  });

  // D3: "Cancel Deletion" on the "Deletion waiting for your file" banner.
  router.post('/deletion/cancel-waiting', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!noBody(req, res)) return;
      await lifecycle.cancelWaiting(req.authContext!.userId);
      res.status(200).json({ data: { cancelled: true } });
    } catch (err) {
      next(err);
    }
  });

  // D5: the closed pauses, so Medicines and History can say "Account paused 1–20 Dec".
  router.get('/pauses', ...patientGuard, async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ data: await lifecycle.pauses(req.authContext!.patientProfileId) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
