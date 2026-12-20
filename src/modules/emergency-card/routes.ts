import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { EmergencyCardError, type EmergencyCardService } from './service.js';
import { readIfMatch } from '../../middleware/if-match.js';

const invalid = (res: Response, error: z.ZodError): void => {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
};

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof EmergencyCardError) {
        res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) } });
        return;
      }
      next(err);
    }
  };
}

const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

// Ids are plain strings here: a malformed or foreign one is a 404 in the service (rule 4), never a 400 that tells them apart.
const idList = z.array(z.string().max(100)).max(200);
const SettingsSchema = z
  .object({ showGender: z.boolean().optional(), includeNotSureConditions: z.boolean().optional(), hiddenCourseIds: idList.optional(), hiddenConditionIds: idList.optional(), hiddenImplantIds: idList.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field' });
const NoBody = z.object({}).strict();
const NoQuery = z.object({}).strict();

/** Mounted at /patient/emergency-card behind the access guard. Identity is the token's; unknown keys, `patientProfileId` included, are 400. */
export function createEmergencyCardRouter(service: EmergencyCardService, onShared?: (who: { pid: string; userId: string; access: string | undefined }) => Promise<void>): Router {
  const router = Router();

  router.get('/', handle(async (req, res) => {
    const q = NoQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.get(userId, pid) });
  }));

  router.put('/settings', handle(async (req, res) => {
    const p = SettingsSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.updateSettings(userId, pid, p.data, readIfMatch(req)) });
  }));

  router.post('/reviewed', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.markReviewed(userId, pid) });
  }));

  // Share Card: the app tells the server a card was shared, so a manager's share is recorded in the owner's Activity and the
  // owner hears about it. Open to View-only managers (the card can be shared in an emergency). The owner's own share is a no-op.
  router.post('/share', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    const access = req.authContext!.access;
    const byManager = access !== undefined && access !== 'OWNER';
    if (byManager && onShared) await onShared({ pid, userId, access });
    res.status(200).json({ data: { recorded: byManager } });
  }));

  return router;
}
