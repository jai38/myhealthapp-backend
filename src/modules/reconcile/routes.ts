import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { DATE, ScheduleSchema } from '../medicines/routes.js';
import type { ConfirmBody, Out, ReconcileService } from './service.js';

const reason = z.string().trim().max(500).nullable().optional();
const basis = z.string().min(8).max(64);
const common = { lineId: z.string().uuid(), currentUse: z.enum(['yes', 'no', 'not_sure']).optional(), checkedWithDoctor: z.boolean().optional() };
const none = (decision: 'keep_existing' | 'record_only' | 'decide_later') => z.object({ ...common, decision: z.literal(decision), basis: z.string().max(64).optional() }).strict();

/** One decision for one line. Nothing is preselected and nothing is inferred: a track or change carries the times the person chose. */
const DecisionSchema = z.discriminatedUnion('decision', [
  none('keep_existing'),
  none('record_only'),
  none('decide_later'),
  z.object({ ...common, decision: z.literal('link'), basis, courseId: z.string().uuid() }).strict(),
  z.object({ ...common, decision: z.literal('track'), basis, schedule: ScheduleSchema, withLineIds: z.array(z.string().uuid()).min(1).max(5).optional() }).strict(),
  z.object({ ...common, decision: z.literal('change'), basis, courseId: z.string().uuid(), schedule: ScheduleSchema }).strict(),
  z.object({ ...common, decision: z.literal('restart'), basis, courseId: z.string().uuid(), schedule: ScheduleSchema }).strict(),
  z.object({ ...common, decision: z.literal('new_course'), basis, courseId: z.string().uuid().optional(), schedule: ScheduleSchema }).strict(),
  z.object({ ...common, decision: z.literal('stop'), basis, courseId: z.string().uuid().optional(), fromDate: DATE.optional(), reason }).strict(),
  z.object({ ...common, decision: z.literal('pause'), basis, courseId: z.string().uuid().optional(), reason }).strict(),
  z.object({ ...common, decision: z.literal('add_to_plan'), basis: z.string().max(64).optional(), aroundDate: DATE.optional(), reminder: z.boolean().optional() }).strict(),
]);

const ConfirmSchema = z
  .object({
    idempotencyKey: z.string().min(8).max(128).regex(/^[A-Za-z0-9._:-]+$/, 'Letters, digits and . _ : - only'),
    decisions: z.array(DecisionSchema).min(1).max(100),
  })
  .strict();

const CompareQuery = z.object({ lineId: z.string().uuid(), courseId: z.string().uuid() }).strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function send<T>(res: Response, r: Out<T>): void {
  if (!r.ok) {
    res.status(r.status).json({ error: { code: r.code, message: r.message, ...(r.details !== undefined ? { details: r.details } : {}) } });
    return;
  }
  res.status(200).json({ data: r.value });
}

const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

/**
 * Mounted at /records beside the record routes, behind the access guard. Identity is the token's: no body field
 * names a patient (unknown keys are a 400). Another patient's record or line is a 404 (rule 4).
 */
export function createReconcileRouter(service: ReconcileService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Record not found' });

  router.get('/:id/reconcile', async (req: Request, res: Response, next: NextFunction) => {
    try {
      send(res, await service.get(who(req).pid, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/reconcile/compare', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const q = CompareQuery.safeParse(req.query);
      if (!q.success) return invalid(res, q.error);
      send(res, await service.compare(who(req).pid, String(req.params.id), q.data.lineId, q.data.courseId));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reconcile/confirm', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ConfirmSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await service.confirm(userId, pid, String(req.params.id), parsed.data as unknown as ConfirmBody));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/tasks', async (req: Request, res: Response, next: NextFunction) => {
    try {
      send(res, await service.listTasks(who(req).pid, { recordId: String(req.params.id) }));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** Mounted at /tasks: the person's planned tests and follow-ups. Planned only: nothing here is booked or done. */
export function createTaskRouter(service: ReconcileService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Task not found' });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (Object.keys(req.query).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No query parameters are accepted' }]));
      send(res, await service.listTasks(who(req).pid, {}));
    } catch (err) {
      next(err);
    }
  });

  // Takes a task off the plan. The history stays; nothing is deleted.
  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      if (!(await service.cancelTask(userId, pid, String(req.params.id)))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Task not found' } });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
