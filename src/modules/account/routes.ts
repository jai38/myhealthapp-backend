import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { sendAccountInactive } from '../../middleware/auth.js';
import type { AccountLifecycle } from './lifecycle.js';
import { ExportError, type ExportService } from './export/service.js';

/** These calls take no body. Any key, `patientProfileId` included, is a 400 (rule 3). */
const EmptyBodySchema = z.object({}).strict();
/** D8: unknown keys, `patientProfileId` included, are a 400. */
const ExportRequestSchema = z.object({ includeGenetic: z.boolean(), forDeletion: z.boolean().optional() }).strict();

/**
 * Mounted at /account (Plan v2 Phase 10 D2, D3, D5). Identity is the token's; the calls carry no identifiers.
 * A deactivated or pending-deletion account never reaches these: the auth middleware answers 401 ACCOUNT_INACTIVE first.
 */
export function createAccountRouter(
  lifecycle: AccountLifecycle,
  authMiddleware: RequestHandler,
  patientGuard: RequestHandler[],
  exportService?: ExportService,
  /**
   * Phase 12: the guard of the export routes. It answers who may export the acting profile (the owner, or a guardian of a
   * dependent) before the access level, so an adult manager gets 404 at any level. Default: the plain patient guard.
   */
  exportGuard: RequestHandler[] = patientGuard,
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

  if (exportService) {
    const fail = (err: unknown, res: Response, next: NextFunction) => {
      if (err instanceof ExportError) {
        res.status(err.status).json({ error: { code: err.code, message: err.message } });
        return;
      }
      next(err);
    };

    // D8: "About 180 MB · Wi-Fi recommended", and how many genetic records the switch would add.
    router.get('/export/estimate', ...exportGuard, async (req: Request, res: Response, next: NextFunction) => {
      try {
        res.status(200).json({ data: await exportService.estimate(req.authContext!.patientProfileId) });
      } catch (err) {
        fail(err, res, next);
      }
    });

    router.post('/exports', ...exportGuard, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = ExportRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(parsed.error) } });
          return;
        }
        // A file asked for on the way to deleting an account is the owner's own; it is never set from a managed profile.
        const forDeletion = parsed.data.forDeletion === true && req.authContext!.access === 'OWNER';
        const view = await exportService.request(req.authContext!.userId, req.authContext!.patientProfileId, { ...parsed.data, forDeletion });
        res.status(202).json({ data: view });
      } catch (err) {
        fail(err, res, next);
      }
    });

    router.get('/exports/latest', ...exportGuard, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const view = await exportService.latest(req.authContext!.patientProfileId);
        if (!view) {
          res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
          return;
        }
        res.status(200).json({ data: view });
      } catch (err) {
        fail(err, res, next);
      }
    });

    // A fresh link on every Save, signed for at most 900 seconds (rule 6). Never stored on the phone.
    router.get('/exports/:id/download-url', ...exportGuard, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = await exportService.downloadUrl(req.authContext!.userId, req.authContext!.patientProfileId, String(req.params.id));
        res.set('Cache-Control', 'no-store');
        res.status(200).json({ data: out });
      } catch (err) {
        fail(err, res, next);
      }
    });
  }

  return router;
}
