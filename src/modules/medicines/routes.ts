import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { readIfMatch } from '../../middleware/if-match.js';
import { MedicineError, type MedicineService } from './service.js';
import { DEFAULT_TIME_ZONE, isRealDate, isValidTimeZone } from './time.js';

/** Trimmed text; an empty string is "not given", stored as missing (rule 13). The words are kept as typed. */
const optText = (max: number) =>
  z.string().max(max * 2).trim().max(max).transform((s) => (s === '' ? null : s)).nullable().optional();

/** T03-05: an amount of zero or less is not a dose. Anything else is kept exactly as typed (never parsed or converted). */
const NOT_POSITIVE = /^\s*(?:[-−]\s*[\d.,½¼¾⅓⅔]|(?:0+(?:[.,]0*)?|[.,]0+)(?!\d|[.,]\d|\s*[½¼¾⅓⅔]|\s+\d+\/|\/))/;
const isPositiveAmount = (v: string | null | undefined): boolean => !v || !NOT_POSITIVE.test(v);
const AMOUNT_MESSAGE = 'The amount must be more than 0';
const amount = () => optText(100).refine(isPositiveAmount, AMOUNT_MESSAGE);

const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm, 24-hour');
/** A scheduled time may be "24:00": midnight at the end of the day (every few hours, until 12 AM). */
const SLOT_TIME = z.union([TIME, z.literal('24:00')]);
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM');
export const DATE = z.string().refine(isRealDate, 'Date must be a real date, YYYY-MM-DD');
// T1-22: a named IANA zone only. Intl also takes offsets ("+05:30"), which the contract does not.
const ZONE = z.string().max(64).refine((z_) => !/^[+-]/.test(z_) && isValidTimeZone(z_), 'Not a known time zone');
const SKIP_REASON = z.enum(['FELT_UNWELL', 'DOCTOR_ADVISED', 'RAN_OUT', 'SIDE_EFFECTS', 'OTHER']);

const detailFields = {
  kind: z.enum(['medicine', 'supplement']),
  nameAsWritten: z.string().trim().min(1, 'Name is required').max(200),
  strength: optText(100),
  form: optText(50),
  amountPerDose: amount(),
  foodTiming: z.enum(['BEFORE_FOOD', 'WITH_FOOD', 'AFTER_FOOD', 'ANY_TIME']).nullable().optional(),
  instructions: optText(500),
  notes: optText(1000),
};

/**
 * B1 and D5: nothing invents times. Either the person marks the medicine as needed, or they give the times.
 * There is no default 08:00 or 20:00 and no default length: no end date means "until stopped".
 */
export const ScheduleSchema = z
  .object({
    asNeeded: z.boolean().optional().default(false),
    times: z.array(TIME).max(12).optional().default([]),
    days: z.array(z.number().int().min(1).max(7)).max(7).optional().default([]),
    intervalDays: z.number().int().min(2).max(30).optional(),
    everyHours: z.object({ hours: z.number().int().min(1).max(12), from: TIME, to: SLOT_TIME }).strict().optional(),
    startDate: DATE.optional(),
    endDate: DATE.nullable().optional(),
    timeZone: ZONE.optional(),
    /** The reminder switch, stored on the version and off unless the person turns it on (Phase 7 D6). */
    remindersOn: z.boolean().optional(),
    /** Phase 8 D6: only for every few hours. */
    everyHoursReminder: z.enum(['every_dose', 'first_dose']).optional(),
    /** Phase 8 D14 (RX-MAT-13): an amount as typed for some of `times`, keyed by time. Stored exactly as typed. */
    amounts: z.record(z.string().max(5), z.string().max(200).trim().max(100).refine(isPositiveAmount, AMOUNT_MESSAGE)).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.amounts) {
      const keys = Object.keys(v.amounts);
      if (keys.length > 12) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amounts'], message: 'Too many amounts' });
      if ((v.asNeeded || v.everyHours) && keys.length > 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amounts'], message: 'Amounts for each time are not available for as-needed or every-few-hours medicines' });
      else for (const k of keys) if (!v.times.includes(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amounts', k], message: 'An amount must be for one of the times' });
    }
    if (v.asNeeded && v.remindersOn === true) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['remindersOn'], message: 'A when-needed medicine has no reminders' });
    if (v.asNeeded) {
      if (v.times.length > 0 || v.days.length > 0 || v.endDate || v.intervalDays || v.everyHours) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: 'A when-needed medicine has no times, days or end date' });
    } else if (v.everyHours) {
      if (v.times.length > 0 || v.intervalDays) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['everyHours'], message: 'Every few hours takes a from and a to time only' });
    } else if (v.intervalDays && v.days.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['days'], message: 'Every few days has no weekdays' });
    } else if (v.times.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['times'], message: 'Choose at least one time, or mark it as needed' });
    }
  });

/** M03 Additional details: only on a new course (create and start-new), as on `POST /medicine-records`. */
const extraFields = {
  takenFor: optText(200),
  suggestedBy: z.enum(['MYSELF', 'DOCTOR', 'PHARMACIST', 'FAMILY_FRIEND']).nullable().optional(),
  route: optText(50),
  systemOfMedicine: optText(50),
};

/** T5-18: the phone's id for this create; sending the same one again returns the course it made. */
const clientCourseId = z.string().uuid().optional();
const CreateSchema = z.object({ ...detailFields, ...extraFields, schedule: ScheduleSchema, clientCourseId }).strict();
const EditDetailsSchema = z
  .object({ ...detailFields, kind: detailFields.kind.optional(), nameAsWritten: detailFields.nameAsWritten.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
const NewCourseSchema = z
  .object({ ...Object.fromEntries(Object.entries(detailFields).map(([k, v]) => [k, v.optional()])), ...extraFields, schedule: ScheduleSchema, clientCourseId })
  .strict();
/** M02 Start Taking: the schedule, and the setup sheet's detail fields. The name and kind are not changed here. */
const StartSchema = z
  .object({
    schedule: ScheduleSchema,
    strength: detailFields.strength,
    form: detailFields.form,
    amountPerDose: detailFields.amountPerDose,
    foodTiming: detailFields.foodTiming,
    instructions: detailFields.instructions,
    notes: detailFields.notes,
    ...extraFields,
  })
  .strict();
const PauseSchema = z.object({ reason: optText(500) }).strict();
const StopSchema = z.object({ stoppedOn: DATE.optional(), reason: optText(500) }).strict();
const RemindersSchema = z
  .object({ remindersOn: z.boolean().optional(), everyHoursReminder: z.enum(['every_dose', 'first_dose']).optional() })
  .strict()
  .refine((b) => b.remindersOn !== undefined || b.everyHoursReminder !== undefined, 'Send remindersOn or everyHoursReminder');
const ExtendSchema = z.object({ endDate: DATE }).strict();

const when = z.string().datetime({ offset: true }).transform((s) => new Date(s));

const IntakeSchema = z
  .object({
    status: z.enum(['taken', 'skipped', 'missed']),
    scheduledDate: DATE.optional(),
    scheduledTime: SLOT_TIME.optional(),
    /** T5-04: the dose's own instant (the `scheduledAt` the app was shown); names the dose when two zones share a date and time. */
    scheduledAt: when.optional(),
    actualAt: when.optional(),
    skipReason: SKIP_REASON.optional(),
    /** Phase 10 D14: the phone's own id for this action, so sending it again makes no second entry. */
    clientEntryId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if ((v.scheduledDate === undefined) !== (v.scheduledTime === undefined)) issue('scheduledTime', 'Give both the date and the time of the scheduled dose, or neither');
    if (v.scheduledAt !== undefined && v.scheduledDate === undefined) issue('scheduledAt', 'scheduledAt goes with scheduledDate and scheduledTime');
    if (v.status !== 'taken' && v.scheduledDate === undefined) issue('scheduledDate', 'Name the scheduled dose');
    if (v.status !== 'taken' && v.actualAt !== undefined) issue('actualAt', 'A time is only for a taken dose');
    if (v.status !== 'skipped' && v.skipReason !== undefined) issue('skipReason', 'A reason is only for a skipped dose');
  });

const IntakePatchSchema = z
  .object({ status: z.enum(['taken', 'skipped', 'missed']).optional(), actualAt: when.optional(), skipReason: SKIP_REASON.nullable().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

const text = (max: number) => optText(max);
const RecordSchema = z
  .object({
    kind: detailFields.kind,
    nameAsWritten: detailFields.nameAsWritten,
    strength: optText(100),
    form: optText(50),
    amountPerDose: amount(),
    takenFor: text(200),
    suggestedBy: z.enum(['MYSELF', 'DOCTOR', 'PHARMACIST', 'FAMILY_FRIEND']).nullable().optional(),
    route: text(50),
    systemOfMedicine: text(50),
    notes: optText(1000),
    timeZone: ZONE.optional(),
    clientCourseId,
    when: z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('once'),
          date: DATE.optional(),
          time: TIME.optional(),
          approximate: z
            .object({ label: z.enum(['today', 'yesterday', 'this_week', 'about_2_weeks_ago', 'this_month', 'earlier']), month: MONTH.optional() })
            .strict()
            .optional(),
        })
        .strict(),
      z.object({ type: z.literal('few_days'), from: DATE, to: DATE, timesPerDay: z.number().int().min(1).max(4) }).strict(),
      z.object({ type: z.literal('period'), fromMonth: MONTH, toMonth: MONTH, approximate: z.boolean().optional() }).strict(),
    ]),
  })
  .strict()
  .superRefine((v, ctx) => {
    const w = v.when;
    if (w.type !== 'once') return;
    const exact = w.date !== undefined || w.time !== undefined;
    if (exact && w.approximate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['when'], message: 'Give the date and time, or an approximate time, not both' });
    else if (exact && (w.date === undefined || w.time === undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['when', w.date === undefined ? 'date' : 'time'], message: 'Give both the date and the time' });
    else if (!exact && !w.approximate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['when'], message: 'Say when you took it' });
    if (w.approximate?.label === 'earlier' && !w.approximate.month) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['when', 'approximate', 'month'], message: 'Give the month and year' });
    if (w.approximate && w.approximate.label !== 'earlier' && w.approximate.month) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['when', 'approximate', 'month'], message: 'A month is only for Earlier' });
  });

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
 * The medicine engine's mounts: /courses, /intakes, /today and /medicine-records. All sit behind the access guard.
 * Identity is the token's: no body field names a patient (unknown keys are a 400). Another patient's course or
 * entry, and a malformed id, are a 404 (rule 4).
 */
export function createMedicineRouters(service: MedicineService): { courses: Router; intakes: Router; today: Router; records: Router } {
  const courses = Router();
  requireUuidParams(courses, ['id'], { code: 'NOT_FOUND', message: 'Medicine not found' });

  courses.post('/', handle(async (req, res) => {
    const parsed = CreateSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { schedule, takenFor, suggestedBy, route, systemOfMedicine, clientCourseId: clientId, ...details } = parsed.data;
    const { userId, pid } = who(req);
    res.status(201).json({ data: await service.createCourse(userId, pid, details, schedule, undefined, stripUndefined({ takenFor, suggestedBy, route, systemOfMedicine, clientCourseId: clientId })) });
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
    res.status(200).json({ data: await service.editDetails(userId, pid, String(req.params.id), stripUndefined(parsed.data), readIfMatch(req)) });
  }));

  courses.put('/:id/schedule', handle(async (req, res) => {
    const parsed = ScheduleSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.editSchedule(userId, pid, String(req.params.id), parsed.data, readIfMatch(req)) });
  }));

  courses.patch('/:id/reminders', handle(async (req, res) => {
    const parsed = RemindersSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, parsed.error);
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.setReminders(userId, pid, String(req.params.id), stripUndefined(parsed.data)) });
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

  courses.post('/:id/start', handle(async (req, res) => {
    const parsed = StartSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { schedule, ...patch } = parsed.data;
    const { userId, pid } = who(req);
    res.status(200).json({ data: await service.startCourse(userId, pid, String(req.params.id), schedule, stripUndefined(patch), readIfMatch(req)) });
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
    const { replayed, ...result } = await service.recordIntake(userId, pid, String(req.params.id), parsed.data);
    // D14: the first time is 201; the same action sent again is 200 with the first entry.
    res.status(replayed ? 200 : 201).json({ data: result });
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

  // Record a Medicine Taken (M04): a record with no schedule, no reminders and nothing on Today.
  const records = Router();
  records.post('/', handle(async (req, res) => {
    const parsed = RecordSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { when, kind, nameAsWritten, strength, form, amountPerDose, notes, takenFor, suggestedBy, route, systemOfMedicine, timeZone, clientCourseId: clientId } = parsed.data;
    const { userId, pid } = who(req);
    const input = stripUndefined({ details: stripUndefined({ kind, nameAsWritten, strength, form, amountPerDose, notes }), takenFor, suggestedBy, route, systemOfMedicine, timeZone, clientCourseId: clientId, when: stripUndefined(when) });
    res.status(201).json({ data: await service.recordMedicine(userId, pid, input as Parameters<MedicineService['recordMedicine']>[2]) });
  }));

  return { courses, intakes, today, records };
}
