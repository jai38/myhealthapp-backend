import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import type { ImplantService } from './implants.js';
import type { ImplantSuggestionService } from './implant-suggestions.js';
import type { EmergencyContactService } from './emergency-contact.js';
import { readIfMatch } from '../../middleware/if-match.js';

/** Trimmed text; an empty string is "not given", stored as missing (rule 13). */
const optText = (max: number) =>
  z.string().max(max * 2).trim().max(max).transform((s) => (s === '' ? null : s)).nullable().optional();

const implantFields = {
  kind: z.enum(['PACEMAKER', 'STENT', 'JOINT_REPLACEMENT', 'EYE_LENS', 'OTHER']).nullable().optional(),
  bodyLocation: optText(100),
  placedYear: z.number().int().min(1900).max(2200).nullable().optional(),
  placedMonth: z.number().int().min(1).max(12).nullable().optional(),
  hospital: optText(100),
  brandModel: optText(100),
  serialNumber: optText(60),
  notes: optText(500),
};
const NewImplantSchema = z.object({ name: z.string().trim().min(1).max(100), ...implantFields }).strict();
const EditImplantSchema = z.object({ name: z.string().trim().min(1).max(100).optional(), ...implantFields }).strict();
const RemoveImplantSchema = z
  .object({
    reason: z.enum(['ADDED_BY_MISTAKE', 'TAKEN_OUT', 'OTHER']).nullable().optional(),
    // D16: "When was it taken out?" Only with TAKEN_OUT; checked in the service.
    removedYear: z.number().int().min(1900).max(2200).nullable().optional(),
    removedMonth: z.number().int().min(1).max(12).nullable().optional(),
  })
  .strict();
const NoBody = z.object({}).strict();

const EmergencyContactSchema = z.object({ name: optText(100), relationship: optText(50), phone: optText(32) }).strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function send(res: Response, result: { status: number; code: string; message: string; fields?: unknown[] }): void {
  res.status(result.status).json({ error: { code: result.code, message: result.message, ...(result.fields ? { fields: result.fields } : {}) } });
}

const ids = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

/** Mounted at /patient behind the access guard. Identity is the token's; a malformed or foreign id is a 404. */
export function createImplantRouter(service: ImplantService, suggestions: ImplantSuggestionService): Router {
  const router = Router();
  requireUuidParams(router, ['id', 'itemId'], { code: 'NOT_FOUND', message: 'Implant not found' });

  router.get('/implants', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ data: await service.list(ids(req).pid) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/implants', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = NewImplantSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await service.add(userId, pid, parsed.data);
      if (!result.ok) return send(res, result);
      res.status(201).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/implants/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EditImplantSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await service.edit(userId, pid, String(req.params.id ?? ''), parsed.data);
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/implants/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RemoveImplantSchema.safeParse(req.body ?? {});
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await service.remove(userId, pid, String(req.params.id ?? ''), parsed.data);
      if (!result.ok) return send(res, result);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // D16: suggestions from checked hospital record notes. Reading them writes nothing; an implant exists only after Add.
  router.get('/implants/suggestions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (Object.keys(req.query).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No query is accepted' }]));
      res.status(200).json({ data: await suggestions.list(ids(req).pid) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/implants/suggestions/:itemId/add', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = NewImplantSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await suggestions.add(userId, pid, String(req.params.itemId ?? ''), parsed.data);
      if (!result.ok) return send(res, result);
      res.status(201).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  for (const action of ['dismiss', 'restore'] as const) {
    router.post(`/implants/suggestions/:itemId/${action}`, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = NoBody.safeParse(req.body ?? {});
        if (!parsed.success) return invalid(res, parsed.error);
        const { userId, pid } = ids(req);
        const result = await suggestions.setDismissed(userId, pid, String(req.params.itemId ?? ''), action === 'dismiss');
        if (!result.ok) return send(res, result);
        res.status(200).json({ data: result.value });
      } catch (err) {
        next(err);
      }
    });
  }

  router.post('/implants/:id/restore', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = ids(req);
      const result = await service.restore(userId, pid, String(req.params.id ?? ''));
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function createEmergencyContactRouter(service: EmergencyContactService): Router {
  const router = Router();

  router.get('/emergency-contact', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ data: await service.view(ids(req).pid) });
    } catch (err) {
      next(err);
    }
  });

  router.put('/emergency-contact', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EmergencyContactSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await service.save(userId, pid, parsed.data, readIfMatch(req));
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/emergency-contact', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = ids(req);
      if (!(await service.remove(userId, pid))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Emergency contact not found' } });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
