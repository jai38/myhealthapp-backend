import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { MedicineError, type MedicineService } from './service.js';
import { DEFAULT_TIME_ZONE, isRealDate, isValidTimeZone } from './time.js';

/** Trimmed text; an empty string is "not given", stored as missing (rule 13). The words are kept as typed. */
const optText = (max: number) =>
  z.string().max(max * 2).trim().max(max).transform((s) => (s === '' ? null : s)).nullable().optional();

const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm, 24-hour');
const DATE = z.string().refine(isRealDate, 'Date must be a real date, YYYY-MM-DD');
const ZONE = z.string().max(64).refine(isValidTimeZone, 'Not a known time zone');
const SKIP_REASON = z.enum(['FELT_UNWELL', 'DOCTOR_ADVISED', 'RAN_OUT', 'SIDE_EFFECTS', 'OTHER']);

const detailFields = {
  kind: z.enum(['medicine', 'supplement']),
  nameAsWritten: z.string().trim().min(1, 'Name is required').max(200),
  strength: optText(100),
  form: optText(50),
  amountPerDose: optText(100),
  foodTiming: z.enum(['BEFORE_FOOD', 'WITH_FOOD', 'AFTER_FOOD', 'ANY_TIME']).nullable().optional(),
  instructions: optText(500),
  notes: optText(1000),
};

/**
 * B1 and D5: nothing invents times. Either the person marks the medicine as needed, or they give the times.
 * There is no default 08:00 or 20:00 and no default length: no end date means "until stopped".
 */
const ScheduleSchema = z
  .object({
    asNeeded: z.boolean().optional().default(false),
    times: z.array(TIME).max(12).optional().default([]),
    days: z.array(z.number().int().min(1).max(7)).max(7).optional().default([]),
    startDate: DATE.optional(),
    endDate: DATE.nullable().optional(),
    timeZone: ZONE.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.asNeeded) {
      if (v.times.length > 0 || v.days.length > 0 || v.endDate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: 'A when-needed medicine has no times, days or end date' });
    } else if (v.times.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['times'], message: 'Choose at least one time, or mark it as needed' });
    }
  });

const CreateSchema = z.object({ ...detailFields, schedule: ScheduleSchema }).strict();
const EditDetailsSchema = z
  .object({ ...detailFields, kind: detailFields.kind.optional(), nameAsWritten: detailFields.nameAsWritten.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
const NewCourseSchema = z
  .object({ ...Object.fromEntries(Object.entries(detailFields).map(([k, v]) => [k, v.optional()])), schedule: ScheduleSchema })
  .strict();
const PauseSchema = z.object({ reason: optText(500) }).strict();
const StopSchema = z.object({ stoppedOn: DATE.optional(), reason: optText(500) }).strict();
const ExtendSchema = z.object({ endDate: DATE }).strict();

const when = z.string().datetime({ offset: true }).transform((s) => new Date(s));

const IntakeSchema = z
  .object({
    status: z.enum(['taken', 'skipped', 'missed']),
    scheduledDate: DATE.optional(),
    scheduledTime: TIME.optional(),
    actualAt: when.optional(),
    skipReason: SKIP_REASON.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if ((v.scheduledDate === undefined) !== (v.scheduledTime === undefined)) issue('scheduledTime', 'Give both the date and the time of the scheduled dose, or neither');
    if (v.status !== 'taken' && v.scheduledDate === undefined) issue('scheduledDate', 'Name the scheduled dose');
    if (v.status !== 'taken' && v.actualAt !== undefined) issue('actualAt', 'A time is only for a taken dose');
    if (v.status !== 'skipped' && v.skipReason !== undefined) issue('skipReason', 'A reason is only for a skipped dose');
  });

const IntakePatchSchema = z
  .object({ status: z.enum(['taken', 'skipped', 'missed']).optional(), actualAt: when.optional(), skipReason: SKIP_REASON.nullable().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

const ListQuery = z
  .object({ tab: z.enum(['scheduled', 'paused', 'history']).default('scheduled'), kind: z.enum(['all', 'medicine', 'supplement']).default('all') })
  .strict();
const ZoneQuery = z.object({ timeZone: ZONE.default(DEFAULT_TIME_ZONE) }).strict();
const IntakeListQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(20), before: z.string().datetime({ offset: true }).transform((s) => new Date(s)).optional() })
  .strict();

function invalid(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

const who = (req: Request) => ({ userId: req.authContext!.userId, pid: req.authContext!.patientProfileId });

/** Runs a handler; a MedicineError becomes its status, anything else goes to the error handler. */
function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof MedicineError) {
        res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) } });
        return;
      }
      next(err);
    }
  };
}

const stripUndefined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/**
 * The medicine engine's three mounts: /courses, /intakes and /today. All sit behind the access guard.
 * Identity is the token's: no body field names a patient (unknown keys are a 400). Another patient's course or
 * entry, and a malformed id, are a 404 (rule 4).
 */
export function createMedicineRouters(service: MedicineService): { courses: Router; intakes: Router; today: Router } {
  const courses = Router();
  requireUuidParams(courses, ['id'], { code: 'NOT_FOUND', message: 'Medicine not found' });

  courses.post('/', handle(async (req, res) => {
    const parsed = CreateSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { schedule, ...details } = parsed.data;
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.createCourse(userId, pid, details, schedule) });
  }));

  courses.get('/', handle(async (req, res) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.listCourses(who(req).pid, { tab: q.data.tab, kind: q.data.kind === 'all' ? undefined : q.data.kind }) });
  }));

  courses.get('/:id', handle(async (req, res) => {
    const q = ZoneQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.getCourse(who(req).pid, String(req.params.id), q.data.timeZone) });
  }));

  courses.patch('/:id', handle(async (req, res) => {
    const parsed = EditDetailsSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.editDetails(userId, pid, String(req.params.id), stripUndefined(parsed.data)) });
  }));

  courses.put('/:id/schedule', handle(async (req, res) => {
    const parsed = ScheduleSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.editSchedule(userId, pid, String(req.params.id), parsed.data) });
  }));

  courses.post('/:id/pause', handle(async (req, res) => {
    const parsed = PauseSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.pause(userId, pid, String(req.params.id), parsed.data.reason ?? null) });
  }));

  courses.post('/:id/resume', handle(async (req, res) => {
    if (req.body && Object.keys(req.body).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No fields are accepted' }]));
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.resume(userId, pid, String(req.params.id)) });
  }));

  courses.post('/:id/stop', handle(async (req, res) => {
    const parsed = StopSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.stop(userId, pid, String(req.params.id), { stoppedOn: parsed.data.stoppedOn, reason: parsed.data.reason ?? null }) });
  }));

  courses.post('/:id/complete', handle(async (req, res) => {
    if (req.body && Object.keys(req.body).length > 0) return invalid(res, new z.ZodError([{ code: 'custom', path: [], message: 'No fields are accepted' }]));
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.complete(userId, pid, String(req.params.id)) });
  }));

  courses.post('/:id/extend', handle(async (req, res) => {
    const parsed = ExtendSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.extend(userId, pid, String(req.params.id), parsed.data.endDate) });
  }));

  courses.post('/:id/new-course', handle(async (req, res) => {
    const parsed = NewCourseSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { schedule, ...overrides } = parsed.data as { schedule: z.infer<typeof ScheduleSchema> } & Record<string, unknown>;
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.startNewCourse(userId, pid, String(req.params.id), schedule, stripUndefined(overrides)) });
  }));

  courses.delete('/:id', handle(async (req, res) => {
    const { userId, pid } = who(req);
    await service.deleteCourse(userId, pid, String(req.params.id));
    res.status(204).end();
  }));

  courses.get('/:id/intakes', handle(async (req, res) => {
    const q = IntakeListQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.listIntakes(who(req).pid, String(req.params.id), q.data) });
  }));

  courses.post('/:id/intakes', handle(async (req, res) => {
    const parsed = IntakeSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.recordIntake(userId, pid, String(req.params.id), parsed.data) });
  }));

  const intakes = Router();
  requireUuidParams(intakes, ['id'], { code: 'NOT_FOUND', message: 'Record not found' });

  intakes.patch('/:id', handle(async (req, res) => {
    const parsed = IntakePatchSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.updateIntake(userId, pid, String(req.params.id), parsed.data) });
  }));

  // Undo: the entry is deleted and the dose goes back to its time-based word.
  intakes.delete('/:id', handle(async (req, res) => {
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.deleteIntake(userId, pid, String(req.params.id)) });
  }));

  const today = Router();
  today.get('/', handle(async (req, res) => {
    const q = ZoneQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.today(who(req).pid, q.data.timeZone) });
  }));

  return { courses, intakes, today };
}
