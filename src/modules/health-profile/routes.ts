import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import type { HealthProfileService } from './service.js';

const oneDecimal = (n: number) => Number.isFinite(n) && Math.round(n * 10) / 10 === n;
const measuredValue = z.number().positive().refine(oneDecimal, 'At most one decimal place');

const ProfileSchema = z
  .object({
    height: z.object({ value: measuredValue, unit: z.enum(['cm', 'in']) }).strict().nullable().optional(),
    weight: z.object({ value: measuredValue, unit: z.enum(['kg', 'lb']) }).strict().nullable().optional(),
    bloodGroup: z.enum(['A_POS', 'A_NEG', 'B_POS', 'B_NEG', 'AB_POS', 'AB_NEG', 'O_POS', 'O_NEG', 'UNKNOWN']).nullable().optional(),
    allergyStatus: z.enum(['HAS_ALLERGIES', 'NONE_KNOWN', 'NOT_SURE']).nullable().optional(),
  })
  .strict();

const allergyFields = {
  allergenAsTyped: z.string().trim().min(1).max(100),
  matchedName: z.string().max(100).nullable().optional(),
  category: z.enum(['MEDICINE', 'FOOD', 'ENVIRONMENT']).nullable().optional(),
  reaction: z.string().max(200).nullable().optional(),
  severity: z.enum(['MILD', 'MODERATE', 'SEVERE', 'NOT_SURE']).nullable().optional(),
};
const NewAllergySchema = z.object(allergyFields).strict();
const EditAllergySchema = z.object({ ...allergyFields, allergenAsTyped: allergyFields.allergenAsTyped.optional() }).strict();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function send(res: Response, result: { ok: false; status: number; code: string; message: string; fields?: unknown[] }): void {
  res.status(result.status).json({ error: { code: result.code, message: result.message, ...(result.fields ? { fields: result.fields } : {}) } });
}

/**
 * Mounted at /patient behind the access guard: the patient is always the token's, never a client id.
 */
export function createHealthProfileRouter(service: HealthProfileService): Router {
  const router = Router();
  const ids = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

  router.get('/health-profile', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, pid } = ids(req);
      res.status(200).json({ data: await service.view(userId, pid) });
    } catch (err) {
      next(err);
    }
  });

  router.put('/health-profile', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ProfileSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const { userId, pid } = ids(req);
      const result = await service.update(userId, pid, parsed.data);
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.get('/allergies/suggestions', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 50) : '';
    res.status(200).json({ data: { suggestions: service.suggestions(q) } });
  });

  router.post('/allergies', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = NewAllergySchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.addAllergy(ids(req).pid, parsed.data);
      if (!result.ok) return send(res, result);
      res.status(201).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/allergies/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id ?? '');
      if (!UUID.test(id)) {
        res.status(400).json({ error: { code: 'INVALID_ID', message: 'Allergy id must be a UUID' } });
        return;
      }
      const parsed = EditAllergySchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.editAllergy(ids(req).pid, id, parsed.data);
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/allergies/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id ?? '');
      if (!UUID.test(id)) {
        res.status(400).json({ error: { code: 'INVALID_ID', message: 'Allergy id must be a UUID' } });
        return;
      }
      // Another patient's allergy, or one already removed, is "not found" (rule 4).
      if (!(await service.removeAllergy(ids(req).pid, id))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Allergy not found' } });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
