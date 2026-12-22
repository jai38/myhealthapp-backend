import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import type { HealthProfileService } from './service.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { readIfMatch } from '../../middleware/if-match.js';
import { matchAllergies, mostSevere, type AllergyFacts } from './allergy-matcher.js';
import { indiaDate } from '../family/service.js';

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

const severity = z.enum(['MILD', 'MODERATE', 'SEVERE', 'NOT_SURE']);
const reactionFields = {
  whatHappened: z.string().trim().max(200).nullable().optional(),
  severity: severity.nullable().optional(),
  when: z
    .object({ year: z.number().int().min(1900).max(2200).nullable().optional(), month: z.number().int().min(1).max(12).nullable().optional() })
    .strict()
    .refine((w) => w.month == null || w.year != null, 'A month needs a year')
    // T1-10: the same rule as conditions. The month is India's.
    .refine((w) => {
      if (w.year == null) return true;
      const [year, month] = indiaDate(new Date()).split('-').map(Number) as [number, number];
      return w.year < year || (w.year === year && (w.month ?? 0) <= month);
    }, 'The date can’t be in the future')
    .nullable()
    .optional(),
  whatWasDone: z.enum(['STOPPED_IT', 'TREATED_BY_DOCTOR', 'HOSPITAL_VISIT', 'NOTHING', 'OTHER']).nullable().optional(),
  whatWasDoneNote: z.string().trim().max(200).nullable().optional(),
};
const hasContent = (r: { whatHappened?: string | null; severity?: unknown; when?: unknown; whatWasDone?: unknown }) =>
  Boolean(r.whatHappened) || r.severity != null || r.when != null || r.whatWasDone != null;
const NewReactionSchema = z.object(reactionFields).strict().refine(hasContent, 'Say what happened, how bad, when or what was done');
const EditReactionSchema = z.object(reactionFields).strict().refine((r) => Object.keys(r).length > 0, 'Nothing to change');

const allergyFields = {
  allergenAsTyped: z.string().trim().min(1).max(100),
  matchedName: z.string().max(100).nullable().optional(),
  category: z.enum(['MEDICINE', 'FOOD', 'ENVIRONMENT']).nullable().optional(),
  reaction: z.string().max(200).nullable().optional(),
  severity: severity.nullable().optional(),
  kind: z.enum(['ALLERGY', 'SIDE_EFFECT', 'NOT_SURE']).optional(),
  certainty: z.enum(['SUSPECTED', 'CONFIRMED']).optional(),
  notes: z.string().max(1000).nullable().optional(),
};
const NewAllergySchema = z
  .object({
    ...allergyFields,
    reactions: z.array(z.object(reactionFields).strict().refine(hasContent, 'Say what happened, how bad, when or what was done')).max(20).optional(),
    sourceRecordId: z.string().uuid().optional(),
    mergeIntoExisting: z.boolean().optional(),
  })
  .strict();
const EditAllergySchema = z.object({ ...allergyFields, allergenAsTyped: allergyFields.allergenAsTyped.optional() }).strict();
const RemoveSchema = z.object({ reason: z.enum(['ADDED_BY_MISTAKE', 'RULED_OUT', 'OTHER']).optional() }).strict();

const MatchQuerySchema = z.object({ name: z.string().trim().min(1).max(200) }).strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function send(res: Response, result: { ok: false; status: number; code: string; message: string; fields?: unknown[]; details?: unknown }): void {
  res.status(result.status).json({ error: { code: result.code, message: result.message, ...(result.fields ? { fields: result.fields } : {}), ...(result.details !== undefined ? { details: result.details } : {}) } });
}

/**
 * Mounted at /patient behind the access guard: the patient is always the token's, never a client id.
 */
export function createHealthProfileRouter(
  service: HealthProfileService,
  courseNames: (pid: string) => Promise<Array<{ courseId: string; nameAsWritten: string; status: string }>> = async () => [],
  allergyFacts: (pid: string) => Promise<AllergyFacts[]> = async () => [],
): Router {
  const router = Router();
  requireUuidParams(router, ['id', 'reactionId'], { code: 'NOT_FOUND', message: 'Allergy not found' });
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
      const result = await service.update(userId, pid, parsed.data, readIfMatch(req));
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

  // Information only: the same matcher as courses and reconcile, over the caller's own active entries. Writes nothing, audits nothing, logs nothing.
  router.get('/allergies/match', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MatchQuerySchema.safeParse(req.query);
      if (!parsed.success) return invalid(res, parsed.error);
      const entries = matchAllergies(parsed.data.name, await allergyFacts(ids(req).pid));
      res.status(200).json({
        data: {
          matches: entries.map((a) => ({
            allergyId: a.id, allergenAsTyped: a.allergenAsTyped, kind: a.kind, certainty: a.certainty, howSureAnswered: a.certaintySet, mostSevere: mostSevere(a),
          })),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/allergies/removed', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ data: await service.listRemoved(ids(req).pid) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/allergies', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = NewAllergySchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.addAllergy(ids(req).userId, ids(req).pid, parsed.data);
      if (!result.ok) return send(res, result);
      // Added to an entry that was already listed: 200, the entry with its new reaction.
      res.status(result.created === false ? 200 : 201).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.get('/allergies/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await service.getAllergy(ids(req).pid, String(req.params.id ?? ''), courseNames);
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/allergies/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id ?? '');
      const parsed = EditAllergySchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.editAllergy(ids(req).userId, ids(req).pid, id, parsed.data, readIfMatch(req));
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/allergies/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id ?? '');
      const parsed = RemoveSchema.safeParse(req.body ?? {});
      if (!parsed.success) return invalid(res, parsed.error);
      // Another patient's allergy, or one already removed, is "not found" (rule 4).
      if (!(await service.removeAllergy(ids(req).userId, ids(req).pid, id, parsed.data.reason ?? null))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Allergy not found' } });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.post('/allergies/:id/restore', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.body && Object.keys(req.body).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No fields are accepted' }]));
      const result = await service.restoreAllergy(ids(req).userId, ids(req).pid, String(req.params.id ?? ''));
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.post('/allergies/:id/reactions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = NewReactionSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.addReaction(ids(req).userId, ids(req).pid, String(req.params.id ?? ''), parsed.data);
      if (!result.ok) return send(res, result);
      res.status(201).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/allergies/:id/reactions/:reactionId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EditReactionSchema.safeParse(req.body);
      if (!parsed.success) return invalid(res, parsed.error);
      const result = await service.editReaction(ids(req).userId, ids(req).pid, String(req.params.id ?? ''), String(req.params.reactionId ?? ''), parsed.data);
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/allergies/:id/reactions/:reactionId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await service.deleteReaction(ids(req).userId, ids(req).pid, String(req.params.id ?? ''), String(req.params.reactionId ?? ''));
      if (!result.ok) return send(res, result);
      res.status(200).json({ data: result.value });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
