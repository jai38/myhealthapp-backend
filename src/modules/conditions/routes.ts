import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { readIfMatch } from '../../middleware/if-match.js';
import type { PrismaClient } from '@prisma/client';
import { ConditionError, type ConditionService } from './service.js';
import { recordsSummary } from './summary.js';
import { PrivateConditionsHidden } from '../persistence/database.js';

const invalid = (res: Response, error: z.ZodError): void => {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
};

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof PrivateConditionsHidden) {
        res.status(403).json({ error: { code: 'PRIVATE_NOT_SHARED', message: 'The owner has not shared private conditions with you' } });
        return;
      }
      if (err instanceof ConditionError) {
        res.status(err.status).json({
          error: { code: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}), ...(err.details ? { details: err.details } : {}) },
        });
        return;
      }
      next(err);
    }
  };
}

const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.string().max(max * 2).trim().max(max).transform((s) => (s === '' ? null : s)).nullable();
const yearMonth = z.object({ year: z.number().int().min(1900).max(2200), month: z.number().int().min(1).max(12).nullable().optional() }).strict().transform((v) => ({ year: v.year, month: v.month ?? null }));
const STATUS = z.enum(['CURRENT', 'PAST', 'NOT_SURE']);
const CERTAINTY = z.enum(['CONFIRMED', 'SUSPECTED']);

const fields = {
  nameAsTyped: text(200),
  matchedName: optText(200).optional(),
  status: STATUS,
  certainty: CERTAINTY,
  since: yearMonth.nullable().optional(),
  until: yearMonth.nullable().optional(),
  notes: optText(2000).optional(),
  isPrivate: z.boolean().optional(),
};
const CreateSchema = z.object({ ...fields, addAnyway: z.boolean().optional() }).strict();
const PatchSchema = z
  .object({ nameAsTyped: fields.nameAsTyped.optional(), matchedName: fields.matchedName, status: STATUS.optional(), certainty: CERTAINTY.optional(), since: fields.since, until: fields.until, notes: fields.notes, isPrivate: fields.isPrivate })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field' });
const RemoveSchema = z.object({ reason: z.enum(['ADDED_BY_MISTAKE', 'RULED_OUT', 'OTHER']).nullable().optional() }).strict();
const RecordLinkSchema = z.object({ recordId: z.string().uuid() }).strict();
const CourseLinkSchema = z.object({ courseId: z.string().uuid() }).strict();
const SuggestionLinkSchema = z.object({ conditionId: z.string().uuid() }).strict();
const DismissAllSchema = z.object({ recordId: z.string().uuid() }).strict();
const MergeSchema = z.object({ intoId: z.string().uuid(), keepCertainty: CERTAINTY.optional() }).strict();
const FirstMentionedQuery = z.object({ wording: text(300) }).strict();
const NoBody = z.object({}).strict();

/** /conditions, behind the access guard: identity is the token's; another patient's id or a malformed one is a 404. */
export function createConditionRouter(service: ConditionService): Router {
  const router = Router();
  requireUuidParams(router, ['id', 'itemId', 'recordId', 'courseId', 'mergeId'], { code: 'NOT_FOUND', message: 'Condition not found' });

  router.get('/', handle(async (req, res) => {
    res.status(200).json({ data: await service.list(who(req).pid) });
  }));

  router.post('/', handle(async (req, res) => {
    const p = CreateSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.create(userId, pid, p.data) });
  }));

  // Static paths first: they must not be read as an :id.
  router.get('/first-mentioned', handle(async (req, res) => {
    const q = FirstMentionedQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.firstMentionedFor(who(req).pid, q.data.wording) });
  }));

  router.get('/suggestions', handle(async (req, res) => {
    res.status(200).json({ data: await service.suggestions(who(req).pid) });
  }));

  router.post('/suggestions/dismiss-all', handle(async (req, res) => {
    const p = DismissAllSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.dismissAll(userId, pid, p.data.recordId) });
  }));

  router.post('/suggestions/:itemId/link', handle(async (req, res) => {
    const p = SuggestionLinkSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.linkSuggestion(userId, pid, String(req.params.itemId), p.data.conditionId) });
  }));

  router.post('/suggestions/:itemId/add', handle(async (req, res) => {
    const p = CreateSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.addFromSuggestion(userId, pid, String(req.params.itemId), p.data) });
  }));

  router.post('/suggestions/:itemId/dismiss', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.dismiss(userId, pid, String(req.params.itemId)) });
  }));

  router.post('/suggestions/:itemId/restore', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.restoreSuggestion(userId, pid, String(req.params.itemId)) });
  }));

  router.get('/:id', handle(async (req, res) => {
    res.status(200).json({ data: await service.get(who(req).pid, String(req.params.id)) });
  }));

  router.patch('/:id', handle(async (req, res) => {
    const p = PatchSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.update(userId, pid, String(req.params.id), p.data, readIfMatch(req)) });
  }));

  router.post('/:id/remove', handle(async (req, res) => {
    const p = RemoveSchema.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.remove(userId, pid, String(req.params.id), p.data.reason ?? null) });
  }));

  router.post('/:id/restore', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.restore(userId, pid, String(req.params.id)) });
  }));

  router.post('/:id/records', handle(async (req, res) => {
    const p = RecordLinkSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.linkRecord(userId, pid, String(req.params.id), p.data.recordId) });
  }));

  router.delete('/:id/records/:recordId', handle(async (req, res) => {
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.unlinkRecord(userId, pid, String(req.params.id), String(req.params.recordId)) });
  }));

  router.post('/:id/courses', handle(async (req, res) => {
    const p = CourseLinkSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.linkCourse(userId, pid, String(req.params.id), p.data.courseId) });
  }));

  router.delete('/:id/courses/:courseId', handle(async (req, res) => {
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.unlinkCourse(userId, pid, String(req.params.id), String(req.params.courseId)) });
  }));

  router.post('/:id/merge', handle(async (req, res) => {
    const p = MergeSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.merge(userId, pid, String(req.params.id), p.data.intoId, p.data.keepCertainty) });
  }));

  router.post('/:id/merges/:mergeId/undo', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.undoMerge(userId, pid, String(req.params.id), String(req.params.mergeId)) });
  }));

  return router;
}

/** `GET /records/summary`: mounted inside the records router BEFORE `/:id`, so "summary" is never read as an id. */
export function createRecordsSummaryRouter(prisma: PrismaClient, now: () => Date = () => new Date()): Router {
  const router = Router();
  router.get('/summary', handle(async (req, res) => {
    if (Object.keys(req.query).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No query is accepted' }]));
    res.status(200).json({ data: await recordsSummary(prisma, who(req).pid, now()) });
  }));
  return router;
}
