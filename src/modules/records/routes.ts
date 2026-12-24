import { auditUrlIssued } from '../audit/url-issued.js';
import { originalPurposeGuard } from '../access/acting-profile.js';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { readIfMatch } from '../../middleware/if-match.js';
import { MAX_TITLE_LENGTH, MAX_PAGE_SIZE, decodeRecordCursor, type RecordService } from './records.js';
import type { ReviewService, Out } from './review-service.js';
import { DOCUMENT_TYPES } from '../ai-extraction/document-types.js';

const CreateRecordSchema = z
  .object({ documentIds: z.array(z.string().uuid()).min(1), read: z.boolean().default(true) })
  .strict();
const RenameRecordSchema = z.object({ title: z.string().trim().min(1).max(MAX_TITLE_LENGTH) }).strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function fail(res: Response, r: { status: number; code: string; message: string; details?: unknown; fields?: Array<{ path: string; message: string }> }): void {
  res.status(r.status).json({
    error: { code: r.code, message: r.message, ...(r.fields ? { fields: r.fields } : {}), ...(r.details !== undefined ? { details: r.details } : {}) },
  });
}

const RenderQuerySchema = z.object({ page: z.coerce.number().int().min(1).max(1000) }).strict();
const ListQuerySchema = z
  .object({
    pending: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();
const ConfirmTypeSchema = z.object({ type: z.enum(DOCUMENT_TYPES), removeRestriction: z.boolean().optional() }).strict();
const RereadSchema = z.object({ discardChecked: z.boolean().optional() }).strict();
const SplitSchema = z
  .object({
    segments: z
      .array(z.object({ fromPage: z.number().int().min(1), toPage: z.number().int().min(1), type: z.enum(DOCUMENT_TYPES) }).strict())
      .min(2)
      .max(10),
  })
  .strict();
const FieldEditSchema = z.union([z.string().trim().min(1).max(2000), z.object({ notOnDocument: z.literal(true) }).strict()]);
const toEdits = (fields: Record<string, string | { notOnDocument: true }>) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' ? { value: v } : { notOnDocument: true }]));
const FieldsSchema = z.record(z.string().min(1).max(60), FieldEditSchema).refine((o) => Object.keys(o).length > 0, 'At least one field');
const EditItemSchema = z.object({ fields: FieldsSchema }).strict();
const ConfirmItemSchema = z.object({ fields: FieldsSchema.optional() }).strict();
const UnableSchema = z.object({ fields: z.array(z.string().min(1).max(60)).max(40).optional() }).strict();
const AddItemSchema = z
  .object({
    group: z.string().min(1).max(60),
    kind: z.string().min(1).max(60),
    fields: z.record(z.string().min(1).max(60), z.string().trim().min(1).max(2000)),
    sourcePage: z.number().int().min(1).max(1000).optional(),
    section: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
const GroupConfirmSchema = z.object({ decision: z.enum(['none', 'unable']).optional(), kind: z.string().min(1).max(50).optional() }).strict().refine((v) => v.kind === undefined || v.decision !== undefined, { message: 'A kind needs a decision', path: ['decision'] });
const SaveSchema = z
  .object({
    duplicate: z.object({ choice: z.enum(['updated_copy', 'different', 'open_saved']), recordId: z.string().uuid().optional() }).strict().optional(),
    nameDecision: z.literal('mine').optional(),
  })
  .strict();

/** Mounted at /records behind the access guard. Identity is the token's; a malformed or foreign id is a 404. */
export function createRecordRouter(service: RecordService, review: ReviewService): Router {
  const router = Router();
  requireUuidParams(router, ['id', 'pageId', 'itemId'], { code: 'NOT_FOUND', message: 'Record not found' });
  const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = CreateRecordSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      const r = await service.create(userId, pid, parsed.data.documentIds, { read: parsed.data.read });
      if (!r.ok) return fail(res, r);
      res.status(201).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const q = ListQuerySchema.safeParse(req.query);
      if (!q.success) return invalid(res, q.error);
      const after = q.data.cursor === undefined ? undefined : decodeRecordCursor(q.data.cursor);
      if (after === null) return fail(res, { status: 400, code: 'VALIDATION_ERROR', message: 'Invalid request', fields: [{ path: 'cursor', message: 'Not a valid cursor' }] });
      const paged = q.data.limit !== undefined || after !== undefined;
      const { records, nextCursor } = await service.list(who(req).pid, { pending: q.data.pending === 'true', limit: q.data.limit, after });
      // Without limit or cursor the body is what it was before paging existed.
      res.status(200).json(paged ? { data: records, nextCursor } : { data: records });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const r = await service.get(who(req).pid, String(req.params.id));
      if (!r.ok) return fail(res, r);
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RenameRecordSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      const r = await service.rename(userId, pid, String(req.params.id), parsed.data.title, readIfMatch(req));
      if (!r.ok) return fail(res, r);
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      const removed = await service.remove(userId, pid, String(req.params.id));
      if (!removed) return fail(res, { status: 404, code: 'NOT_FOUND', message: 'Record not found' });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/pages/:pageId/signed-url', originalPurposeGuard, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const r = await service.pageSignedUrl(who(req).pid, String(req.params.id), String(req.params.pageId));
      if (!r.ok) return fail(res, r);
      await auditUrlIssued({ userId: who(req).userId, patientProfileId: who(req).pid, resourceType: 'HEALTH_RECORD_PAGE', resourceId: String(req.params.pageId) });
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/pages/:pageId/render', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const q = RenderQuerySchema.safeParse(req.query);
      if (!q.success) return invalid(res, q.error);
      const r = await service.renderPage(who(req).pid, String(req.params.id), String(req.params.pageId), q.data.page);
      if (!r.ok) return fail(res, r);
      await auditUrlIssued({ userId: who(req).userId, patientProfileId: who(req).pid, resourceType: 'HEALTH_RECORD_PAGE', resourceId: String(req.params.pageId) });
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/restore', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      const r = await service.restore(userId, pid, String(req.params.id));
      if (!r.ok) return fail(res, r);
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  // ----------------------------------------------------------------------------------- Phase 5: reading

  const body = (req: Request) => (req.body && typeof req.body === 'object' ? req.body : {});
  const send = <T>(res: Response, r: Out<T>, status = 200, shape: (v: T) => object = (v) => ({ data: v })) => {
    if (!r.ok) return fail(res, r);
    res.status(status).json(shape(r.value));
  };
  // D15: `recordUpdatedAt` is the record's updatedAt after the change, to send as the next If-Match.
  const itemShape = (v: { item: unknown; reading: unknown; recordUpdatedAt: string }) => ({ data: v.item, reading: v.reading, recordUpdatedAt: v.recordUpdatedAt });

  router.get('/:id/reading', async (req: Request, res: Response, next: NextFunction) => {
    try {
      send(res, await review.getReading(who(req).pid, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/read', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RereadSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.reread(userId, pid, String(req.params.id), parsed.data.discardChecked === true), 202);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/type', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ConfirmTypeSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.confirmType(userId, pid, String(req.params.id), parsed.data));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/split', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = SplitSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.split(userId, pid, String(req.params.id), parsed.data.segments), 201, (records) => ({ data: { records } }));
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id/reading/items/:itemId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EditItemSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.editItem(userId, pid, String(req.params.id), String(req.params.itemId), toEdits(parsed.data.fields), readIfMatch(req)), 200, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/items/:itemId/confirm', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ConfirmItemSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      const edits = parsed.data.fields ? toEdits(parsed.data.fields) : undefined;
      send(res, await review.confirmItem(userId, pid, String(req.params.id), String(req.params.itemId), edits, readIfMatch(req)), 200, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/items/:itemId/unable', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = UnableSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.markUnable(userId, pid, String(req.params.id), String(req.params.itemId), parsed.data.fields, readIfMatch(req)), 200, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/items/:itemId/remove', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      send(res, await review.removeItem(userId, pid, String(req.params.id), String(req.params.itemId), readIfMatch(req)), 200, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/items/:itemId/restore', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      send(res, await review.restoreItem(userId, pid, String(req.params.id), String(req.params.itemId), readIfMatch(req)), 200, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/items', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = AddItemSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.addItem(userId, pid, String(req.params.id), parsed.data, readIfMatch(req)), 201, itemShape);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reading/groups/:group/confirm', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = GroupConfirmSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      const r = await review.confirmGroup(userId, pid, String(req.params.id), String(req.params.group), parsed.data.decision, parsed.data.kind, readIfMatch(req));
      send(res, r as Out<Record<string, unknown>>, 200, (v) => {
        const { reading, ...data } = v as { reading: unknown };
        return { data, reading };
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/save', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = SaveSchema.safeParse(body(req));
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      send(res, await review.save(userId, pid, String(req.params.id), parsed.data));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/not-mine', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = who(req);
      const ok = await review.notMine(userId, pid, String(req.params.id));
      if (!ok) return fail(res, { status: 404, code: 'NOT_FOUND', message: 'Record not found' });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
