import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { MAX_IMAGE_PAGES, MAX_TITLE_LENGTH, type RecordService } from './records.js';

const CreateRecordSchema = z
  .object({ documentIds: z.array(z.string().uuid()).min(1).max(MAX_IMAGE_PAGES) })
  .strict();
const RenameRecordSchema = z.object({ title: z.string().trim().min(1).max(MAX_TITLE_LENGTH) }).strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function fail(res: Response, r: { status: number; code: string; message: string }): void {
  res.status(r.status).json({ error: { code: r.code, message: r.message } });
}

/** Mounted at /records behind the access guard. Identity is the token's; a malformed or foreign id is a 404. */
export function createRecordRouter(service: RecordService): Router {
  const router = Router();
  requireUuidParams(router, ['id', 'pageId'], { code: 'NOT_FOUND', message: 'Record not found' });
  const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = CreateRecordSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = who(req);
      const r = await service.create(userId, pid, parsed.data.documentIds);
      if (!r.ok) return fail(res, r);
      res.status(201).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ data: await service.list(who(req).pid) });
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
      const r = await service.rename(userId, pid, String(req.params.id), parsed.data.title);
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

  router.get('/:id/pages/:pageId/signed-url', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const r = await service.pageSignedUrl(who(req).pid, String(req.params.id), String(req.params.pageId));
      if (!r.ok) return fail(res, r);
      res.status(200).json({ data: r.value });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
