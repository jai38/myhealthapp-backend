import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { MedicineError, type MedicineService } from '../medicines/service.js';
import { isExpoPushToken } from './push.js';
import { NotificationError, type NotificationService, type Viewer } from './service.js';

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

/** Runs a handler; a known error becomes its status, anything else goes to the error handler. */
function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof NotificationError || err instanceof MedicineError) {
        const fields = err.fields;
        res.status(err.status).json({ error: { code: err.code, message: err.message, ...(fields ? { fields } : {}) } });
        return;
      }
      next(err);
    }
  };
}

const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });
/** Phase 12: on a profile managed through a grant, read and dismissed marks are the viewer's own. */
const viewerOf = (req: Request): Viewer => ({ userId: req.authContext!.userId, managed: req.authContext!.access !== undefined && req.authContext!.access !== 'OWNER' });
const noBody = (req: Request, res: Response): boolean => {
  if (req.body && Object.keys(req.body).length > 0) {
    invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No fields are accepted' }]));
    return false;
  }
  return true;
};

/** /notifications, behind the access guard: identity is the token's, another patient's item is a 404 (rule 4). */
export function createNotificationRouter(service: NotificationService, medicines: MedicineService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Notification not found' });

  router.get('/', handle(async (req, res) => {
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.feed(userId, pid, viewerOf(req)) });
  }));

  router.post('/read-all', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.readAll(userId, pid, viewerOf(req)) });
  }));

  router.post('/:id/read', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    res.status(200).json({ data: await service.markRead(who(req).pid, String(req.params.id), viewerOf(req)) });
  }));

  router.post('/:id/dismiss', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.dismiss(userId, pid, String(req.params.id), viewerOf(req)) });
  }));

  router.post('/:id/undo-dismiss', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.undoDismiss(userId, pid, String(req.params.id), viewerOf(req)) });
  }));

  router.post('/:id/this-was-me', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.thisWasMe(userId, pid, String(req.params.id), viewerOf(req)) });
  }));

  router.post('/:id/finish-course', handle(async (req, res) => {
    if (!noBody(req, res)) return;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.finishCourse(medicines, userId, pid, String(req.params.id)) });
  }));

  return router;
}

const CheckReminderSchema = z.object({ at: z.string().datetime({ offset: true }).transform((s) => new Date(s)) }).strict();

/** `PUT` and `DELETE /records/:id/check-reminder` (D13). Mounted inside the records router. */
export function createCheckReminderRouter(service: NotificationService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Record not found' });

  router.put('/:id/check-reminder', handle(async (req, res) => {
    const parsed = CheckReminderSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.setCheckReminder(userId, pid, String(req.params.id), parsed.data.at) });
  }));

  router.delete('/:id/check-reminder', handle(async (req, res) => {
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.clearCheckReminder(userId, pid, String(req.params.id)) });
  }));

  return router;
}

const PushTokenSchema = z
  .object({ token: z.string().max(300).refine(isExpoPushToken, 'Not an Expo push token'), platform: z.enum(['ios', 'android']).optional() })
  .strict();
const RemindersSchema = z.union([z.object({ enabled: z.boolean() }).strict(), z.object({ useDefault: z.literal(true) }).strict()]);

/**
 * `/auth/devices/current/*`: this phone's push token and "Reminders on this phone". Phone sessions only (token
 * required, no patient scope): the device is the one in the token, never one named by the client.
 */
export function createDeviceSettingsRouter(
  service: NotificationService,
  authMiddleware: (req: Request, res: Response, next: NextFunction) => void,
): Router {
  const router = Router();
  const phoneOnly: RequestHandler = (req, res, next) => {
    if (req.authContext?.authMethod !== 'phone' || !req.authContext.deviceId) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    next();
  };
  const me = (req: Request) => ({ userId: req.authContext!.userId, deviceId: req.authContext!.deviceId! });

  router.put('/push-token', authMiddleware, phoneOnly, handle(async (req, res) => {
    const parsed = PushTokenSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, deviceId } = me(req);
    await service.registerPushToken(userId, deviceId, parsed.data.token, parsed.data.platform ?? null);
    res.status(200).json({ data: { registered: true } });
  }));

  router.delete('/push-token', authMiddleware, phoneOnly, handle(async (req, res) => {
    const { userId, deviceId } = me(req);
    await service.removePushToken(userId, deviceId);
    res.status(200).json({ data: { registered: false } });
  }));

  router.get('/reminders', authMiddleware, phoneOnly, handle(async (req, res) => {
    const { userId, deviceId } = me(req);
    res.status(200).json({ data: await service.reminders(userId, deviceId) });
  }));

  router.put('/lock-screen-names', authMiddleware, phoneOnly, handle(async (req, res) => {
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, deviceId } = me(req);
    res.status(200).json({ data: await service.setLockScreenNames(userId, deviceId, parsed.data.enabled) });
  }));

  router.put('/reminders', authMiddleware, phoneOnly, handle(async (req, res) => {
    const parsed = RemindersSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, deviceId } = me(req);
    res.status(200).json({ data: await service.setReminders(userId, deviceId, parsed.data) });
  }));

  return router;
}
