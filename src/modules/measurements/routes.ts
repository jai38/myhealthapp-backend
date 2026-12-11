import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { LabService } from './lab.js';
import { MeasurementError, RANGE_KEYS, type MeasurementService } from './service.js';
import { READING_TYPES } from './types.js';

const invalid = (res: Response, error: z.ZodError): void => {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
};

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof MeasurementError) {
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

/** A typed number may arrive as text (kept exactly) or as a JSON number. The type's rules are checked in the service. */
const typed = z.union([z.string().max(60), z.number()]);
const readingFields = {
  value: typed.optional(),
  systolic: typed.optional(),
  diastolic: typed.optional(),
  pulse: typed.nullable().optional(),
  otherName: z.string().max(200).optional(),
  unit: z.string().max(100),
  takenAt: z.string().datetime({ offset: true }).optional(),
  context: z.string().max(40).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
  saveAnyway: z.boolean().optional(),
  addAnyway: z.boolean().optional(),
};
const CreateSchema = z.object({ type: z.enum(READING_TYPES), ...readingFields }).strict();
const FromRecordSchema = z.object({ itemId: z.string().max(100), type: z.enum(READING_TYPES), ...readingFields }).strict();
const PatchSchema = z
  .object({
    ...readingFields,
    unit: readingFields.unit.optional(),
    useUnitFromNowOn: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => !['saveAnyway', 'useUnitFromNowOn'].includes(k)), 'Nothing to change');
const HistorySchema = z
  .object({
    type: z.enum(READING_TYPES),
    range: z.enum(RANGE_KEYS as [string, ...string[]]).default('3M'),
    context: z.string().max(40).optional(),
    unit: z.string().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    cursor: z.string().max(200).optional(),
  })
  .strict();
const NoQuery = z.object({}).strict();
const NoBody = z.object({}).strict();
const JoinSchema = z.object({ groupKey: z.string().min(1).max(300), intoGroupKey: z.string().min(1).max(300) }).strict();
const SeparateSchema = z.object({ groupKey: z.string().min(1).max(300) }).strict();
const UnitsSchema = z
  .object({
    weight: z.enum(['kg', 'lb']).optional(),
    bloodSugar: z.enum(['mg/dL', 'mmol/L']).optional(),
    temperature: z.enum(['°C', '°F']).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

/** Mounted at /measurements behind the access guard. Identity is the token's; a foreign or malformed id is a 404. */
export function createMeasurementRouter(service: MeasurementService, lab: LabService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Reading not found' });

  router.get('/', handle(async (req, res) => {
    const q = NoQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.summary(who(req).pid) });
  }));

  router.get('/history', handle(async (req, res) => {
    const q = HistorySchema.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.history(who(req).pid, q.data as Parameters<MeasurementService['history']>[1]) });
  }));

  // Static paths come before "/:id" so "lab" is never read as an id.
  router.get('/lab', handle(async (req, res) => {
    const q = NoQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await lab.list(who(req).pid) });
  }));

  router.post('/lab/join', handle(async (req, res) => {
    const p = JoinSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await lab.join(userId, pid, p.data.groupKey, p.data.intoGroupKey) });
  }));

  router.post('/lab/separate', handle(async (req, res) => {
    const p = SeparateSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await lab.separate(userId, pid, p.data.groupKey) });
  }));

  router.post('/from-record', handle(async (req, res) => {
    const p = FromRecordSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.fromRecord(userId, pid, p.data as Parameters<MeasurementService['fromRecord']>[2]) });
  }));

  router.post('/', handle(async (req, res) => {
    const p = CreateSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.create(userId, pid, p.data) });
  }));

  router.get('/:id', handle(async (req, res) => {
    res.status(200).json({ data: await service.get(who(req).pid, String(req.params.id)) });
  }));

  router.patch('/:id', handle(async (req, res) => {
    const p = PatchSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.update(userId, pid, String(req.params.id), p.data) });
  }));

  router.delete('/:id', handle(async (req, res) => {
    const p = NoBody.safeParse(req.body ?? {});
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    await service.remove(userId, pid, String(req.params.id));
    res.status(204).end();
  }));

  return router;
}

/** `GET` and `PUT /patient/units` (H4): mounted with the other /patient routes. */
export function createUnitsRouter(service: MeasurementService): Router {
  const router = Router();
  router.get('/units', handle(async (req, res) => {
    res.status(200).json({ data: await service.units(who(req).pid) });
  }));
  router.put('/units', handle(async (req, res) => {
    const p = UnitsSchema.safeParse(req.body);
    if (!p.success) return invalid(res, p.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.setUnits(userId, pid, p.data) });
  }));
  return router;
}
