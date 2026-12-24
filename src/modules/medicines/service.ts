import { Prisma, type PrismaClient, type Course, type ScheduleVersion, type IntakeEntry } from '@prisma/client';
import { inOneScope, runTransaction } from '../persistence/database.js';
import { recordMedicineAudit } from './audit.js';
import { writeCourseEvent } from './course-events.js';
import { EARLY_RECORD_WINDOW_MS,
  doseStatus,
  effectiveStatus,
  groupOf,
  latestVersion,
  nextDoseAfter,
  slotKey,
  entryForSlot,
  slotsBetween,
  type PauseSpan,
  type CourseStatus,
  type DayGroup,
  type DoseStatus,
  type EntryFacts,
  type Slot,
  type VersionFacts,
  readTimeAmounts,
  dueNowEnd,
  doseDay,
} from './engine.js';
import { loadAllergyFacts, matchAllergies, mostSevere, nameMatchesAllergen, type AllergyFacts } from '../health-profile/allergy-matcher.js';
import { assertFresh, checkIfMatch, type IfMatch } from '../../middleware/if-match.js';
import { DEFAULT_TIME_ZONE, addDays, dateToIso, isoToDate, lastDayOfMonth, localDate, localTime, zonedToInstant } from './time.js';

/** Phone clocks drift: a time up to this far ahead of the server clock still counts as now. */
export const FUTURE_SKEW_MS = 120_000;

export class MedicineError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}

const notFound = (what = 'Medicine') => new MedicineError(404, 'NOT_FOUND', `${what} not found`);
const invalid = (path: string, message: string) => new MedicineError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path, message }]);
const conflict = (code: string, message: string) => new MedicineError(409, code, message);

export type CourseKind = 'medicine' | 'supplement';
export type FoodTiming = 'BEFORE_FOOD' | 'WITH_FOOD' | 'AFTER_FOOD' | 'ANY_TIME';
export type SkipReasonCode = 'FELT_UNWELL' | 'DOCTOR_ADVISED' | 'RAN_OUT' | 'SIDE_EFFECTS' | 'OTHER';

export interface DetailsInput {
  kind: CourseKind;
  nameAsWritten: string;
  strength?: string | null;
  form?: string | null;
  amountPerDose?: string | null;
  foodTiming?: FoodTiming | null;
  instructions?: string | null;
  notes?: string | null;
}

/** The extra details M03 may send with a course (Additional details). Each is as the person gave it, or missing. */
export interface CourseExtras {
  takenFor?: string | null;
  suggestedBy?: 'MYSELF' | 'DOCTOR' | 'PHARMACIST' | 'FAMILY_FRIEND' | null;
  route?: string | null;
  systemOfMedicine?: string | null;
  /** T5-18: the phone's id for this create (a double tap or a retry is one course). */
  clientCourseId?: string;
}

/** Either as-needed, or explicit times. There is no default time and no default length (B1, D5). */
export interface ScheduleInput {
  asNeeded: boolean;
  times: string[];
  days: number[];
  /** Every few days: a dose day every N days from the start date, at `times`. */
  intervalDays?: number;
  /** Every few hours: every `hours` from `from` to `to` ("24:00" is midnight ending the day). Times are worked out, never defaulted. */
  everyHours?: { hours: number; from: string; to: string };
  startDate?: string;
  endDate?: string | null;
  timeZone?: string;
  /** The reminder switch, stored on the version and off unless the person turns it on (Phase 7 D6). Delivery is Phase 8. */
  remindersOn?: boolean;
  /** Phase 8 D6: for every few hours, remind at every dose (default) or only the first of the day. */
  everyHoursReminder?: 'every_dose' | 'first_dose';
  /** Phase 8 D14: an amount as typed for some of `times`, keyed by time. Never parsed or converted. Not with as-needed or every-few-hours. */
  amounts?: Record<string, string>;
}

export type ApproxLabel = 'today' | 'yesterday' | 'this_week' | 'about_2_weeks_ago' | 'this_month' | 'earlier';

export type RecordWhen =
  | { type: 'once'; date?: string; time?: string; approximate?: { label: ApproxLabel; month?: string } }
  | { type: 'few_days'; from: string; to: string; timesPerDay: number }
  | { type: 'period'; fromMonth: string; toMonth: string; approximate?: boolean };

export interface RecordInput {
  details: Pick<DetailsInput, 'kind' | 'nameAsWritten' | 'strength' | 'form' | 'amountPerDose' | 'notes'>;
  takenFor?: string | null;
  suggestedBy?: 'MYSELF' | 'DOCTOR' | 'PHARMACIST' | 'FAMILY_FRIEND' | null;
  route?: string | null;
  systemOfMedicine?: string | null;
  timeZone?: string;
  /** T5-18: the phone's id for this create (a double tap or a retry is one record). */
  clientCourseId?: string;
  when: RecordWhen;
}

/** "A few days" is a handful of days; a longer stretch is a period. */
export const FEW_DAYS_MAX = 31;

export type ListTab = 'scheduled' | 'paused' | 'history';

export interface IntakeInput {
  status: 'taken' | 'skipped' | 'missed';
  scheduledDate?: string;
  scheduledTime?: string;
  /** T5-04: the instant of the dose, from the dose the app was shown. Names the dose when two zones share a date and a wall-clock time. */
  scheduledAt?: Date;
  actualAt?: Date;
  skipReason?: SkipReasonCode;
  /** Phase 10 D14: the phone's id for this action. The same id sent again is the same entry. */
  clientEntryId?: string;
}

export interface IntakePatch {
  status?: 'taken' | 'skipped' | 'missed';
  actualAt?: Date;
  skipReason?: SkipReasonCode | null;
}

type CourseWithVersions = Course & { schedules: ScheduleVersion[] };

export const toFacts = (v: ScheduleVersion): VersionFacts => ({
  id: v.id,
  version: v.version,
  timesOfDay: v.timesOfDay,
  daysOfWeek: v.daysOfWeek,
  startDate: dateToIso(v.startDate),
  endDate: v.endDate ? dateToIso(v.endDate) : null,
  asNeeded: v.asNeeded,
  intervalDays: v.intervalDays,
  intervalHours: v.intervalHours,
  intervalFrom: v.intervalFrom,
  intervalTo: v.intervalTo,
  timeZone: v.timeZone,
  effectiveFrom: v.effectiveFrom,
  effectiveUntil: v.effectiveUntil,
  remindersOn: v.remindersOn,
  everyHoursReminder: v.everyHoursReminder === 'first_dose' ? 'first_dose' : 'every_dose',
  timeAmounts: readTimeAmounts(v.timeAmounts),
});

const entryFacts = (e: IntakeEntry): EntryFacts => ({ id: e.id, status: e.status as EntryFacts['status'], actualAt: e.actualAt, skipReason: e.skipReason });

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const isoDay = (d: Date | null): string | null => (d ? dateToIso(d) : null);

/** Information only: the allergen's words appear in the medicine name, or the name's words in the allergen (D10). */
export function reactionOnRecord(nameAsWritten: string, allergens: readonly string[]): boolean {
  return allergens.some((a) => nameMatchesAllergen(nameAsWritten, a));
}

export interface DoseView {
  courseId: string;
  nameAsWritten: string;
  kind: CourseKind;
  strength: string | null;
  form: string | null;
  /** The course's amount (unchanged). */
  amountPerDose: string | null;
  /** The effective amount for this time: the one typed for it, else amountPerDose, else null. Never worked out. */
  amount: string | null;
  scheduledDate: string;
  scheduledTime: string;
  scheduledAt: string;
  /** Wall-clock time in the zone the person asked for, HH:mm. */
  displayTime: string;
  group: DayGroup;
  status: DoseStatus;
  dueFrom: string;
  dueUntil: string;
  entry: { id: string; status: string; actualAt: string | null; skipReason: string | null; recordedByUserId: string | null } | null;
}

export class MedicineService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  // ---------------------------------------------------------------- reads

  private async loadCourse(pid: string, id: string, db: Pick<PrismaClient, 'course'> = this.prisma): Promise<CourseWithVersions> {
    const course = await db.course.findFirst({ where: { id, patientProfileId: pid }, include: { schedules: { orderBy: { version: 'asc' } } } });
    if (!course) throw notFound();
    return course;
  }

  /** The one shared matcher's entries (Phase 7 D8): this and reconcile can never disagree. */
  private async allergens(pid: string): Promise<AllergyFacts[]> {
    return loadAllergyFacts(this.prisma, pid);
  }

  /** The patient's stretches with the account paused (Phase 10 D5). Doses are never worked out inside them. */
  private async pausesFor(pid: string): Promise<PauseSpan[]> {
    const rows = await this.prisma.accountPause.findMany({ where: { patientProfileId: pid }, select: { startedAt: true, endedAt: true } });
    return rows.map((r) => ({ start: r.startedAt, end: r.endedAt }));
  }

  private statusOf(course: CourseWithVersions, now: Date): CourseStatus {
    return effectiveStatus(course.status as CourseStatus, course.schedules.map(toFacts), now);
  }

  private view(course: CourseWithVersions, now: Date, allergens: readonly AllergyFacts[], stats?: { takenCount: number; lastTakenAt: Date | null }, recordedRange: RecordedRange | null = null) {
    const versions = course.schedules.map(toFacts);
    const latest = latestVersion(versions);
    const reactionMatches = matchAllergies(course.nameAsWritten, allergens);
    const status = effectiveStatus(course.status as CourseStatus, versions, now);
    const next = status === 'ACTIVE' ? nextDoseAfter(versions, now) : null;
    return {
      id: course.id,
      kind: course.kind as CourseKind,
      nameAsWritten: course.nameAsWritten,
      normalizedMedicineName: course.normalizedMedicineName,
      strength: course.strength,
      form: course.form,
      amountPerDose: course.amountPerDose,
      foodTiming: course.foodTiming as FoodTiming | null,
      instructions: course.instructions,
      notes: course.notes,
      status,
      source: course.source,
      whenNeeded: latest?.asNeeded ?? false,
      schedule: latest
        ? scheduleView(latest)
        : null,
      nextDose: next ? { scheduledDate: next.date, scheduledTime: next.time, scheduledAt: next.at.toISOString() } : null,
      pausedSince: status === 'PAUSED' ? isoDay(course.pausedOn) : null,
      pauseReason: status === 'PAUSED' ? course.pauseReason : null,
      stoppedOn: isoDay(course.stoppedOn),
      stopReason: course.stopReason,
      completedOn: isoDay(course.completedOn),
      /** True when the course ended on the end date the person set (Completed the day after it). */
      endedAsPlanned: course.status === 'ACTIVE' && status === 'COMPLETED',
      reactionOnRecord: reactionMatches.length > 0,
      /** What is on record, kind and how sure kept apart (Suspected and Confirmed are never merged). */
      reactionDetails: reactionMatches.map((m) => ({ allergyId: m.id, kind: m.kind, certainty: m.certainty, mostSevere: mostSevere(m) })),
      previousCourseId: course.previousCourseId,
      takenFor: course.takenFor,
      suggestedBy: course.suggestedBy,
      route: course.route,
      systemOfMedicine: course.systemOfMedicine,
      takenCount: stats?.takenCount ?? 0,
      lastTakenAt: iso(stats?.lastTakenAt ?? null),
      /** For a RECORDED medicine only: the span the person gave (months or days) and whether any of it was approximate. Never guessed. */
      recordedRange: course.source === 'RECORDED' ? recordedRange : null,
      createdAt: course.createdAt.toISOString(),
      updatedAt: course.updatedAt.toISOString(),
    };
  }

  /** The span the person gave for each recorded medicine, from its own entries (nothing is worked out beyond min and max). */
  private async recordedRanges(pid: string, courseIds: string[]): Promise<Map<string, RecordedRange>> {
    const out = new Map<string, RecordedRange>();
    if (courseIds.length === 0) return out;
    const entries = await this.prisma.intakeEntry.findMany({
      where: { patientProfileId: pid, courseId: { in: courseIds }, status: 'taken' },
      select: { courseId: true, precision: true, approximate: true, rangeFrom: true, rangeTo: true, occurredAt: true },
    });
    const byCourse = new Map<string, typeof entries>();
    for (const e of entries) byCourse.set(e.courseId, [...(byCourse.get(e.courseId) ?? []), e]);
    for (const [id, list] of byCourse) {
      const range = recordedRangeOf(list);
      if (range) out.set(id, range);
    }
    return out;
  }

  async listCourses(pid: string, opts: { tab: ListTab; kind?: CourseKind }) {
    return inOneScope(this.prisma, async () => {
      const now = this.clock();
      const courses = await this.prisma.course.findMany({
        where: { patientProfileId: pid, ...(opts.kind ? { kind: opts.kind } : {}) },
        include: { schedules: { orderBy: { version: 'asc' } } },
      });
      const allergens = await this.allergens(pid);
      const stats = await this.prisma.intakeEntry.groupBy({
        by: ['courseId'],
        where: { patientProfileId: pid, status: 'taken', courseId: { in: courses.map((c) => c.id) } },
        _count: { _all: true },
        _max: { occurredAt: true },
      });
      const statMap = new Map(stats.map((s) => [s.courseId, { takenCount: s._count._all, lastTakenAt: s._max.occurredAt }]));

      const tabOf = (c: CourseWithVersions): ListTab => {
        const status = this.statusOf(c, now);
        if (status === 'PAUSED') return 'paused';
        const latest = latestVersion(c.schedules.map(toFacts));
        return status === 'ACTIVE' && latest && !latest.asNeeded ? 'scheduled' : 'history';
      };
      const ranges = await this.recordedRanges(pid, courses.filter((c) => c.source === 'RECORDED').map((c) => c.id));
      const rows = courses.map((c) => ({ course: c, tab: tabOf(c), view: this.view(c, now, allergens, statMap.get(c.id), ranges.get(c.id) ?? null) }));
      const counts = { scheduled: 0, paused: 0, history: 0 };
      for (const r of rows) counts[r.tab]++;

      const chosen = rows.filter((r) => r.tab === opts.tab);
      const activity = (r: (typeof rows)[number]) =>
        Math.max(r.view.lastTakenAt ? Date.parse(r.view.lastTakenAt) : 0, r.course.stoppedOn?.getTime() ?? 0, r.course.completedOn?.getTime() ?? 0, r.course.createdAt.getTime());
      if (opts.tab === 'scheduled') {
        chosen.sort((a, b) => (a.view.nextDose ? Date.parse(a.view.nextDose.scheduledAt) : Infinity) - (b.view.nextDose ? Date.parse(b.view.nextDose.scheduledAt) : Infinity));
      } else if (opts.tab === 'paused') {
        chosen.sort((a, b) => (b.course.pausedOn?.getTime() ?? 0) - (a.course.pausedOn?.getTime() ?? 0) || b.course.updatedAt.getTime() - a.course.updatedAt.getTime());
      } else {
        chosen.sort((a, b) => activity(b) - activity(a));
      }
      return {
        tab: opts.tab,
        counts,
        courses: chosen.map((r) => ({ ...r.view, ...(opts.tab === 'history' ? { historySection: r.course.status === 'INACTIVE' ? 'prescribed_not_started' : 'taken' } : {}) })),
      };
    });
  }

  async getCourse(pid: string, id: string, timeZone: string = DEFAULT_TIME_ZONE) {
    return inOneScope(this.prisma, async () => {
      const now = this.clock();
      const course = await this.loadCourse(pid, id);
      const allergens = await this.allergens(pid);
      const [history, historyCount, earlier, stats] = await Promise.all([
        this.prisma.intakeEntry.findMany({ where: { courseId: id, patientProfileId: pid }, orderBy: { occurredAt: 'desc' }, take: HISTORY_PAGE }),
        this.prisma.intakeEntry.count({ where: { courseId: id, patientProfileId: pid } }),
        this.prisma.courseDetailHistory.findMany({ where: { courseId: id, patientProfileId: pid }, orderBy: { replacedAt: 'desc' } }),
        this.prisma.intakeEntry.aggregate({ where: { courseId: id, patientProfileId: pid, status: 'taken' }, _count: { _all: true }, _max: { occurredAt: true } }),
      ]);
      const day = localDate(now, timeZone);
      const todays = (await this.dosesForDay([course], now, timeZone, day)).doses;
      return {
        ...this.view(course, now, allergens, { takenCount: stats._count._all, lastTakenAt: stats._max.occurredAt }, (await this.recordedRanges(pid, course.source === 'RECORDED' ? [id] : [])).get(id) ?? null),
        scheduleVersions: course.schedules.map((v) => ({
          ...scheduleView(toFacts(v)),
          effectiveFrom: iso(v.effectiveFrom),
          effectiveUntil: iso(v.effectiveUntil),
        })),
        todaysDoses: todays,
        history: history.map(intakeView),
        historyCount,
        earlierDetails: earlier.map((h) => ({
          replacedAt: h.replacedAt.toISOString(),
          kind: h.kind,
          nameAsWritten: h.nameAsWritten,
          strength: h.strength,
          form: h.form,
          amountPerDose: h.amountPerDose,
          foodTiming: h.foodTiming,
          instructions: h.instructions,
          notes: h.notes,
        })),
      };
    });
  }

  async listIntakes(pid: string, courseId: string, opts: { limit: number; before?: Date }) {
    return inOneScope(this.prisma, async () => {
      await this.loadCourse(pid, courseId);
      const rows = await this.prisma.intakeEntry.findMany({
        where: { courseId, patientProfileId: pid, ...(opts.before ? { occurredAt: { lt: opts.before } } : {}) },
        orderBy: { occurredAt: 'desc' },
        take: opts.limit + 1,
      });
      const page = rows.slice(0, opts.limit);
      return { entries: page.map(intakeView), nextBefore: rows.length > opts.limit ? page[page.length - 1]!.occurredAt.toISOString() : null };
    });
  }

  // ---------------------------------------------------------------- doses and Today

  /** The doses of one day for the given courses. Only Active courses produce doses (D2). */
  private async dosesForDay(courses: CourseWithVersions[], now: Date, timeZone: string, day: string): Promise<{ doses: DoseView[] }> {
    const active = courses.filter((c) => this.statusOf(c, now) === 'ACTIVE');
    if (active.length === 0) return { doses: [] };
    const pauses = await this.pausesFor(active[0]!.patientProfileId);
    const from = addDays(day, -2);
    const to = addDays(day, 2);
    const entries = await this.prisma.intakeEntry.findMany({
      where: {
        courseId: { in: active.map((c) => c.id) },
        scheduledDate: { gte: isoToDate(addDays(day, -3)), lte: isoToDate(addDays(day, 3)) },
      },
    });
    const byKey = new Map(entries.map((e) => [`${e.courseId}|${slotKey(dateToIso(e.scheduledDate!), e.scheduledTime!, e.slotTimeZone)}`, e]));
    const doses: DoseView[] = [];
    for (const c of active) {
      const versions = c.schedules.map(toFacts);
      const slots = slotsBetween(versions, from, to, pauses);
      slots.forEach((slot, i) => {
        if (doseDay(slot, timeZone) !== day) return;
        const entry = entryForSlot(byKey, c.id, slot);
        doses.push(buildDose(c, slot, slots[i + 1], entry, now, timeZone));
      });
    }
    doses.sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) || a.nameAsWritten.localeCompare(b.nameAsWritten));
    return { doses };
  }

  /**
   * T5-10: the doses of today and of the day before. A dose at 22:00 or later turns "Not confirmed" after midnight, when it
   * is yesterday's dose and `today()` no longer lists it; the family follow-up sweep needs both days.
   */
  async dosesTodayAndYesterday(pid: string, timeZone: string = DEFAULT_TIME_ZONE): Promise<DoseView[]> {
    const now = this.clock();
    const day = localDate(now, timeZone);
    const courses = await this.prisma.course.findMany({
      where: { patientProfileId: pid, status: 'ACTIVE' },
      include: { schedules: { orderBy: { version: 'asc' } } },
    });
    const yesterday = await this.dosesForDay(courses, now, timeZone, addDays(day, -1));
    const today = await this.dosesForDay(courses, now, timeZone, day);
    return [...yesterday.doses, ...today.doses];
  }

  async today(pid: string, timeZone: string = DEFAULT_TIME_ZONE) {
    return inOneScope(this.prisma, async () => {
      const now = this.clock();
      const day = localDate(now, timeZone);
      const courses = await this.prisma.course.findMany({
        where: { patientProfileId: pid, status: 'ACTIVE' },
        include: { schedules: { orderBy: { version: 'asc' } } },
      });
      const day_ = await this.dosesForDay(courses, now, timeZone, day);
      // T06-03: the same flag, from the same matcher, as the medicine list and screen.
      const allergens = await this.allergens(pid);
      const doses = day_.doses.map((d) => ({ ...d, reactionOnRecord: matchAllergies(d.nameAsWritten, allergens).length > 0 }));
      const upcoming = doses.find((d) => d.status === 'UPCOMING');
      const count = (s: DoseStatus) => doses.filter((d) => d.status === s).length;
      const pending = count('UPCOMING') + count('DUE_NOW') + count('NOT_CONFIRMED');
      // Every-few-hours courses are one compact row each ("every 6 hours, 2 of 4 taken, Next: 6:00 PM"), not a row per dose.
      const hourly = new Map<string, number>();
      for (const c of courses) {
        const latest = latestVersion(c.schedules.map(toFacts));
        if (latest?.intervalHours) hourly.set(c.id, latest.intervalHours);
      }
      const compact = [...hourly.entries()].flatMap(([courseId, intervalHours]) => {
        const own = doses.filter((d) => d.courseId === courseId);
        if (own.length === 0) return [];
        const next = own.find((d) => d.status === 'DUE_NOW') ?? own.find((d) => d.status === 'UPCOMING');
        const first = own[0]!;
        return [
          {
            courseId,
            nameAsWritten: first.nameAsWritten,
            kind: first.kind,
            strength: first.strength,
            reactionOnRecord: first.reactionOnRecord,
            intervalHours,
            taken: own.filter((d) => d.status === 'TAKEN').length,
            total: own.length,
            dueNow: own.filter((d) => d.status === 'DUE_NOW').length,
            needsConfirming: own.filter((d) => d.status === 'NOT_CONFIRMED').length,
            nextDose: next ? { scheduledAt: next.scheduledAt, displayTime: next.displayTime, status: next.status } : null,
            doses: own,
          },
        ];
      });
      const groups = (['morning', 'afternoon', 'evening'] as const)
        .map((group) => ({ group, doses: doses.filter((d) => d.group === group && !hourly.has(d.courseId)) }))
        .filter((g) => g.doses.length > 0);
      return {
        date: day,
        timeZone,
        hero: {
          taken: count('TAKEN'),
          total: doses.length,
          dueNow: count('DUE_NOW'),
          needsConfirming: count('NOT_CONFIRMED'),
          nextDose: upcoming ? { courseId: upcoming.courseId, nameAsWritten: upcoming.nameAsWritten, scheduledAt: upcoming.scheduledAt, displayTime: upcoming.displayTime } : null,
          allDone: doses.length > 0 && pending === 0,
        },
        groups,
        compact,
      };
    });
  }

  // ---------------------------------------------------------------- courses: create and edit

  normalizeSchedule(input: ScheduleInput, now: Date, opts: { onEditFrom?: ScheduleVersion }): NormalizedSchedule {
    const timeZone = input.timeZone ?? opts.onEditFrom?.timeZone ?? DEFAULT_TIME_ZONE;
    const today = localDate(now, timeZone);
    const none = { intervalDays: null, intervalHours: null, intervalFrom: null, intervalTo: null };
    if (input.everyHoursReminder === 'first_dose' && !input.everyHours) throw invalid('schedule.everyHoursReminder', 'Only for every few hours');
    const given = Object.entries(input.amounts ?? {}).map(([k, v]) => [k, v.trim()] as const).filter(([, v]) => v !== '');
    if ((input.asNeeded || input.everyHours) && given.length > 0) throw invalid('schedule.amounts', 'Amounts for each time are not available for as-needed or every-few-hours medicines');
    for (const [k, v] of given) {
      if (!input.times.includes(k)) throw invalid(`schedule.amounts.${k}`, 'An amount must be for one of the times');
      if (v.length > 100) throw invalid(`schedule.amounts.${k}`, 'At most 100 characters');
    }
    const timeAmounts = given.length > 0 ? Object.fromEntries(given.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
    if (input.asNeeded && input.remindersOn === true) throw invalid('schedule.remindersOn', 'A when-needed medicine has no reminders');
    if (input.asNeeded) {
      if (input.times.length > 0 || input.days.length > 0 || input.endDate || input.intervalDays || input.everyHours) throw invalid('schedule', 'A when-needed medicine has no times, days or end date');
      return { timesOfDay: [], daysOfWeek: [], startDate: input.startDate ?? today, endDate: null, asNeeded: true, timeZone, remindersOn: input.remindersOn === true, everyHoursReminder: 'every_dose' as const, timeAmounts: null, ...none };
    }
    if (input.intervalDays && input.everyHours) throw invalid('schedule', 'Choose either every few days or every few hours');
    if (input.intervalDays && input.days.length > 0) throw invalid('schedule.days', 'Every few days has no weekdays');
    let times = input.times;
    let intervalHours: number | null = null;
    let intervalFrom: string | null = null;
    let intervalTo: string | null = null;
    if (input.everyHours) {
      if (input.times.length > 0) throw invalid('schedule.times', 'Every few hours takes a from and a to time, not a list of times');
      const { hours, from, to } = input.everyHours;
      const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
      if (mins(to) <= mins(from)) throw invalid('schedule.everyHours.to', 'The last time must be after the first');
      times = [];
      for (let m = mins(from); m <= mins(to); m += hours * 60) times.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
      if (times.length > 24) throw invalid('schedule.everyHours', 'That is more than 24 doses a day');
      intervalHours = hours;
      intervalFrom = from;
      intervalTo = to;
    }
    if (times.length === 0) throw invalid('schedule.times', 'Choose at least one time, or mark it as needed');
    const prev = opts.onEditFrom;
    // The cadence of "every N days" counts from the start date; an edit keeps it when N is unchanged, else starts today.
    const keepsCadence = prev && input.intervalDays !== undefined && prev.intervalDays === input.intervalDays;
    const startDate = input.startDate ?? (prev && (!input.intervalDays || keepsCadence) ? dateToIso(prev.startDate) : today);
    if (prev && input.startDate && input.startDate < today) throw invalid('schedule.startDate', 'The start date cannot be in the past');
    const endDate = input.endDate ?? null;
    if (endDate !== null && endDate < startDate) throw invalid('schedule.endDate', 'The end date cannot be before the start date');
    if (prev && endDate !== null && endDate < today) throw invalid('schedule.endDate', 'The end date cannot be in the past');
    return {
      timesOfDay: [...new Set(times)].sort(),
      daysOfWeek: [...new Set(input.days)].sort((x, y) => x - y),
      startDate,
      endDate,
      asNeeded: false,
      timeZone,
      // T1-18: an edit that leaves the switch out keeps it. A new timed schedule (also one that replaces when-needed)
      // starts with reminders on; the person turns them off.
      remindersOn: input.remindersOn ?? (prev && !prev.asNeeded ? prev.remindersOn : true),
      everyHoursReminder: input.everyHoursReminder ?? (prev?.everyHoursReminder as 'every_dose' | 'first_dose' | undefined) ?? 'every_dose',
      timeAmounts,
      intervalDays: input.intervalDays ?? null,
      intervalHours,
      intervalFrom,
      intervalTo,
    };
  }

  async createCourse(userId: string, pid: string, details: DetailsInput, schedule: ScheduleInput, previousCourseId?: string, extras: CourseExtras = {}) {
    const now = this.clock();
    const s = this.normalizeSchedule(schedule, now, {});
    if (extras.clientCourseId) {
      const first = await this.prisma.course.findFirst({ where: { patientProfileId: pid, clientCourseId: extras.clientCourseId }, select: { id: true } });
      if (first) return this.getCourse(pid, first.id, s.timeZone);
    }
    try {
      const id = await runTransaction(this.prisma, (tx) => this.createCourseIn(tx, userId, pid, details, s, { previousCourseId, ...extras }));
      return await this.getCourse(pid, id, s.timeZone);
    } catch (err) {
      // Two copies of the same create at once: the loser answers with the winner's course.
      if (extras.clientCourseId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const first = await this.prisma.course.findFirst({ where: { patientProfileId: pid, clientCourseId: extras.clientCourseId }, select: { id: true } });
        if (first) return this.getCourse(pid, first.id, s.timeZone);
      }
      throw err;
    }
  }

  /**
   * Makes a course inside the caller's transaction. With a schedule it is ACTIVE with a first version; with none it is
   * INACTIVE, "Prescribed, not started" (Phase 7 D5): no version, so no doses, no reminders, nothing on Today.
   */
  async createCourseIn(
    tx: Prisma.TransactionClient,
    userId: string,
    pid: string,
    details: DetailsInput,
    s: NormalizedSchedule | null,
    extra: CourseExtras & { previousCourseId?: string; source?: 'ADDED_BY_YOU' | 'PRESCRIBED' } = {},
  ): Promise<string> {
    const course = await tx.course.create({
      data: {
        patientProfileId: pid,
        kind: details.kind,
        nameAsWritten: details.nameAsWritten,
        // Never guessed: there is no medicine catalogue yet (rule 12, D6).
        normalizedMedicineName: null,
        strength: details.strength ?? null,
        form: details.form ?? null,
        amountPerDose: details.amountPerDose ?? null,
        foodTiming: details.foodTiming ?? null,
        instructions: details.instructions ?? null,
        notes: details.notes ?? null,
        status: s ? 'ACTIVE' : 'INACTIVE',
        source: extra.source ?? 'ADDED_BY_YOU',
        takenFor: extra.takenFor ?? null,
        suggestedBy: extra.suggestedBy ?? null,
        route: extra.route ?? null,
        systemOfMedicine: extra.systemOfMedicine ?? null,
        previousCourseId: extra.previousCourseId ?? null,
        clientCourseId: extra.clientCourseId ?? null,
        ...(s ? { schedules: { create: this.versionDataFor(pid, 1, s, null) } } : {}),
      },
    });
    // D5: a scheduled course Started on its first start date. A "Prescribed, not started" course (no schedule) has none (rule 11).
    if (s) await writeCourseEvent(tx, { pid, courseId: course.id, type: 'STARTED', on: s.startDate });
    await recordMedicineAudit(tx, { userId, kind: extra.previousCourseId ? 'COURSE_RESTARTED' : 'COURSE_CREATED', resourceId: course.id });
    return course.id;
  }

  /**
   * Starts an INACTIVE "Prescribed, not started" course inside the caller's transaction: its first schedule version, status
   * ACTIVE, and the STARTED event on that version's start date (Phase 9 D5). Shared by reconcile `track` and `POST /courses/:id/start`.
   * It writes no intake entry and no dose: nothing exists before the start date (rule 15).
   */
  async activateInactiveIn(
    tx: Prisma.TransactionClient,
    userId: string,
    pid: string,
    courseId: string,
    s: NormalizedSchedule,
    opts: { courseData?: Prisma.CourseUpdateInput; audit?: 'COURSE_CREATED' | 'COURSE_STARTED' } = {},
  ): Promise<void> {
    await tx.scheduleVersion.create({ data: { courseId, ...this.versionDataFor(pid, 1, s, null) } });
    await tx.course.update({ where: { id: courseId }, data: { ...opts.courseData, status: 'ACTIVE', updatedAt: new Date() } });
    await writeCourseEvent(tx, { pid, courseId, type: 'STARTED', on: s.startDate });
    await recordMedicineAudit(tx, { userId, kind: opts.audit ?? 'COURSE_CREATED', resourceId: courseId });
  }

  /** M02 Start Taking: a "Prescribed, not started" course becomes ACTIVE with the schedule the person chose. The same course, not a new one. */
  async startCourse(
    userId: string,
    pid: string,
    id: string,
    schedule: ScheduleInput,
    patch: Partial<DetailsInput> & CourseExtras,
    ifMatch?: IfMatch,
  ) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    checkIfMatch(ifMatch, course.updatedAt);
    if (this.statusOf(course, now) !== 'INACTIVE') throw conflict('COURSE_NOT_INACTIVE', 'Only a medicine that is prescribed and not started can be started');
    const s = this.normalizeSchedule(schedule, now, {});
    const { takenFor, suggestedBy, route, systemOfMedicine, ...details } = patch;
    const touchesDetails = Object.values(details).some((v) => v !== undefined);
    try {
      await runTransaction(this.prisma, async (tx) => {
        await assertFresh(tx, 'courses', id, ifMatch);
        // Checked again inside the transaction: a second start that got here first leaves this one a 409.
        const fresh = await tx.course.findFirst({ where: { id, patientProfileId: pid }, select: { status: true } });
        if (!fresh) throw notFound();
        if (fresh.status !== 'INACTIVE') throw conflict('COURSE_NOT_INACTIVE', 'Only a medicine that is prescribed and not started can be started');
        if (touchesDetails) {
          await tx.courseDetailHistory.create({
            data: { courseId: id, patientProfileId: pid, kind: course.kind, nameAsWritten: course.nameAsWritten, strength: course.strength, form: course.form, amountPerDose: course.amountPerDose, foodTiming: course.foodTiming, instructions: course.instructions, notes: course.notes },
          });
        }
        const courseData: Prisma.CourseUpdateInput = {};
        for (const [k, v] of Object.entries({ ...details, takenFor, suggestedBy, route, systemOfMedicine })) {
          if (v !== undefined) (courseData as Record<string, unknown>)[k] = v;
        }
        await this.activateInactiveIn(tx, userId, pid, id, s, { courseData, audit: 'COURSE_STARTED' });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw conflict('COURSE_NOT_INACTIVE', 'Only a medicine that is prescribed and not started can be started');
      throw err;
    }
    return this.getCourse(pid, id, s.timeZone);
  }

  versionDataFor(pid: string, version: number, s: NormalizedSchedule, effectiveFrom: Date | null) {
    return {
      patientProfileId: pid,
      version,
      timesOfDay: s.timesOfDay,
      daysOfWeek: s.daysOfWeek,
      startDate: isoToDate(s.startDate),
      endDate: s.endDate ? isoToDate(s.endDate) : null,
      asNeeded: s.asNeeded,
      intervalDays: s.intervalDays,
      intervalHours: s.intervalHours,
      intervalFrom: s.intervalFrom,
      intervalTo: s.intervalTo,
      timeZone: s.timeZone,
      remindersOn: s.remindersOn,
      everyHoursReminder: s.everyHoursReminder,
      // Json column: no amounts is a database NULL, never an empty object.
      timeAmounts: s.timeAmounts ?? Prisma.DbNull,
      effectiveFrom,
    };
  }

  /** Start a new course from a stopped or completed one (M02 section 6). The earlier course and its history stay. */
  async startNewCourse(userId: string, pid: string, fromId: string, schedule: ScheduleInput, overrides: Partial<DetailsInput> & CourseExtras) {
    const old = await this.loadCourse(pid, fromId);
    const status = this.statusOf(old, this.clock());
    if (status !== 'DISCONTINUED' && status !== 'COMPLETED') throw conflict('COURSE_NOT_FINISHED', 'Only a stopped or completed course can be started again');
    const { takenFor, suggestedBy, route, systemOfMedicine, clientCourseId, ...detailOverrides } = overrides;
    // The earlier course's extras carry over unless the person sends a new value (null clears one).
    const extras: CourseExtras = {
      takenFor: takenFor !== undefined ? takenFor : old.takenFor,
      suggestedBy: suggestedBy !== undefined ? suggestedBy : (old.suggestedBy as CourseExtras['suggestedBy']),
      route: route !== undefined ? route : old.route,
      systemOfMedicine: systemOfMedicine !== undefined ? systemOfMedicine : old.systemOfMedicine,
      // T3-11: a retried "start again" returns the course the first one made.
      clientCourseId,
    };
    const details: DetailsInput = {
      kind: old.kind as CourseKind,
      nameAsWritten: old.nameAsWritten,
      strength: old.strength,
      form: old.form,
      amountPerDose: old.amountPerDose,
      foodTiming: old.foodTiming as FoodTiming | null,
      instructions: old.instructions,
      notes: old.notes,
      ...detailOverrides,
    };
    return this.createCourse(userId, pid, details, schedule, old.id, extras);
  }

  /** The earlier values are kept in history (D7). Changing times or days is a schedule edit, not this. */
  async editDetails(userId: string, pid: string, id: string, patch: Partial<DetailsInput>, ifMatch?: IfMatch) {
    const before = await this.loadCourse(pid, id);
    checkIfMatch(ifMatch, before.updatedAt);
    await runTransaction(this.prisma, async (tx) => {
      // D15: the row is locked and compared inside the transaction, so a second phone cannot slip a change in between.
      await assertFresh(tx, 'courses', id, ifMatch);
      await tx.courseDetailHistory.create({
        data: {
          courseId: id,
          patientProfileId: pid,
          kind: before.kind,
          nameAsWritten: before.nameAsWritten,
          strength: before.strength,
          form: before.form,
          amountPerDose: before.amountPerDose,
          foodTiming: before.foodTiming,
          instructions: before.instructions,
          notes: before.notes,
        },
      });
      await tx.course.update({
        where: { id },
        data: {
          ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
          ...(patch.nameAsWritten !== undefined ? { nameAsWritten: patch.nameAsWritten } : {}),
          ...(patch.strength !== undefined ? { strength: patch.strength } : {}),
          ...(patch.form !== undefined ? { form: patch.form } : {}),
          ...(patch.amountPerDose !== undefined ? { amountPerDose: patch.amountPerDose } : {}),
          ...(patch.foodTiming !== undefined ? { foodTiming: patch.foodTiming } : {}),
          ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
          ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        },
      });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_DETAILS_EDITED', resourceId: id });
    });
    return this.getCourse(pid, id);
  }

  /** A schedule change adds a version from now. Earlier versions, and the doses they made, are never touched. */
  async editSchedule(userId: string, pid: string, id: string, input: ScheduleInput, ifMatch?: IfMatch) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    checkIfMatch(ifMatch, course.updatedAt);
    const status = this.statusOf(course, now);
    if (status === 'PAUSED') throw conflict('COURSE_PAUSED', 'Resume this medicine before changing its schedule');
    if (status !== 'ACTIVE') throw conflict('COURSE_NOT_ACTIVE', status === 'COMPLETED' ? 'This course has ended. Extend it or start a new course' : 'This medicine is not active');
    const latest = course.schedules[course.schedules.length - 1]!;
    const s = this.normalizeSchedule(input, now, { onEditFrom: latest });
    await this.addVersion(userId, id, pid, latest.version, s, now, 'COURSE_SCHEDULE_CHANGED', {}, ifMatch);
    return this.getCourse(pid, id, s.timeZone);
  }

  /**
   * The reminder switch and the every-few-hours choice, changed on the schedule version now in force. Not a dose
   * change: times, days, dates and amounts stay as they are, no version is added, and nothing is written to intake.
   */
  async setReminders(userId: string, pid: string, id: string, input: { remindersOn?: boolean; everyHoursReminder?: 'every_dose' | 'first_dose' }) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const latest = course.schedules[course.schedules.length - 1];
    if (!latest) throw conflict('COURSE_NOT_SCHEDULED', 'A recorded medicine has no schedule, so it has no reminders');
    const status = this.statusOf(course, now);
    if (status === 'PAUSED') throw conflict('COURSE_PAUSED', 'Resume this medicine before changing its reminders');
    if (status !== 'ACTIVE') throw conflict('COURSE_NOT_ACTIVE', status === 'COMPLETED' ? 'This course has ended. Extend it or start a new course' : 'This medicine is not active');
    if (input.remindersOn === true && latest.asNeeded) throw invalid('remindersOn', 'A when-needed medicine has no reminders');
    if (input.everyHoursReminder === 'first_dose' && (latest.asNeeded || latest.intervalHours == null)) throw invalid('everyHoursReminder', 'Only for every few hours');
    await runTransaction(this.prisma, async (tx) => {
      await tx.course.update({ where: { id }, data: { updatedAt: new Date() } });
      await tx.scheduleVersion.update({
        where: { id: latest.id },
        data: {
          ...(input.remindersOn !== undefined ? { remindersOn: input.remindersOn } : {}),
          ...(input.everyHoursReminder !== undefined ? { everyHoursReminder: input.everyHoursReminder } : {}),
        },
      });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_REMINDERS_CHANGED', resourceId: id });
    });
    return this.getCourse(pid, id, latest.timeZone);
  }

  private async addVersion(
    userId: string,
    id: string,
    pid: string,
    after: number,
    s: NormalizedSchedule,
    now: Date,
    audit: 'COURSE_SCHEDULE_CHANGED' | 'COURSE_RESUMED' | 'COURSE_EXTENDED',
    courseData: Prisma.CourseUpdateInput = {},
    ifMatch?: IfMatch,
  ): Promise<void> {
    try {
      await runTransaction(this.prisma, async (tx) => {
        await assertFresh(tx, 'courses', id, ifMatch);
        await this.addVersionIn(tx, userId, id, pid, after, s, now, audit, courseData);
      });
    } catch (err) {
      // Two edits at once both wanted the same version number: the second one asks again.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw conflict('SCHEDULE_CHANGED', 'The schedule changed at the same time. Try again');
      throw err;
    }
  }

  /** Adds the next schedule version inside the caller's transaction. A clash on the version number is a P2002. */
  async addVersionIn(
    tx: Prisma.TransactionClient,
    userId: string,
    id: string,
    pid: string,
    after: number,
    s: NormalizedSchedule,
    now: Date,
    audit: 'COURSE_SCHEDULE_CHANGED' | 'COURSE_RESUMED' | 'COURSE_EXTENDED' | 'COURSE_CREATED',
    courseData: Prisma.CourseUpdateInput = {},
  ): Promise<void> {
    await tx.scheduleVersion.create({ data: { courseId: id, ...this.versionDataFor(pid, after + 1, s, now) } });
    // D15: every schedule change moves the course's updatedAt, so a second phone's If-Match goes stale even when no course field changed.
    await tx.course.update({ where: { id }, data: { ...courseData, updatedAt: new Date() } });
    // D5: a resume and an extension are events; a schedule edit is not.
    if (audit === 'COURSE_RESUMED') await writeCourseEvent(tx, { pid, courseId: id, type: 'RESUMED', on: localDate(now, s.timeZone) });
    if (audit === 'COURSE_EXTENDED') await writeCourseEvent(tx, { pid, courseId: id, type: 'EXTENDED', on: localDate(now, s.timeZone), newEndDate: s.endDate });
    await recordMedicineAudit(tx, { userId, kind: audit, resourceId: id });
  }

  // ---------------------------------------------------------------- course status

  /** Closes the version now in force, so no dose is made from `until` on. Resuming adds a fresh version. */
  async closeLatest(tx: Prisma.TransactionClient, courseId: string, until: Date): Promise<void> {
    const latest = await tx.scheduleVersion.findFirst({ where: { courseId }, orderBy: { version: 'desc' } });
    if (latest && (!latest.effectiveUntil || latest.effectiveUntil > until)) {
      await tx.scheduleVersion.update({ where: { id: latest.id }, data: { effectiveUntil: until } });
    }
  }

  async pause(userId: string, pid: string, id: string, reason: string | null) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    if (this.statusOf(course, now) !== 'ACTIVE') throw conflict('COURSE_NOT_ACTIVE', 'Only an active medicine can be paused');
    const tz = latestVersion(course.schedules.map(toFacts))?.timeZone ?? DEFAULT_TIME_ZONE;
    await runTransaction(this.prisma, async (tx) => {
      await this.claimStatus(tx, id, ['ACTIVE'], 'PAUSED', 'This medicine is not active any more');
      await this.pauseIn(tx, userId, id, tz, now, reason);
    });
    return this.getCourse(pid, id, tz);
  }

  /**
   * T1-15: two taps at once both pass the check made before the transaction. This locks the row and moves the status, so
   * the second finds it already moved and writes no second event.
   */
  private async claimStatus(tx: Prisma.TransactionClient, id: string, from: CourseStatus[], to: CourseStatus, message: string): Promise<void> {
    const claimed = await tx.course.updateMany({ where: { id, status: { in: from } }, data: { status: to } });
    if (claimed.count !== 1) throw conflict('COURSE_NOT_ACTIVE', message);
  }

  /** T1-09: the day of the latest dose recorded as taken, or null. A stop date before it would contradict the history. */
  async lastTakenDay(tx: Prisma.TransactionClient, courseId: string, tz: string): Promise<string | null> {
    const last = await tx.intakeEntry.findFirst({ where: { courseId, status: 'taken' }, orderBy: { occurredAt: 'desc' }, select: { occurredAt: true } });
    return last ? localDate(last.occurredAt, tz) : null;
  }

  async pauseIn(tx: Prisma.TransactionClient, userId: string, id: string, tz: string, now: Date, reason: string | null): Promise<void> {
    await this.closeLatest(tx, id, now);
    const paused = await tx.course.update({ where: { id }, data: { status: 'PAUSED', pausedOn: isoToDate(localDate(now, tz)), pauseReason: reason } });
    await writeCourseEvent(tx, { pid: paused.patientProfileId, courseId: id, type: 'PAUSED', on: localDate(now, tz), reason });
    await recordMedicineAudit(tx, { userId, kind: 'COURSE_PAUSED', resourceId: id });
  }

  /** Only the person resumes. Nothing ever resumes a pause by itself (D4). */
  async resume(userId: string, pid: string, id: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    if (course.status !== 'PAUSED') throw conflict('COURSE_NOT_PAUSED', 'This medicine is not paused');
    const latest = course.schedules[course.schedules.length - 1]!;
    await this.addVersion(
      userId,
      id,
      pid,
      latest.version,
      copyOfVersion(latest, {}),
      now,
      'COURSE_RESUMED',
      { status: 'ACTIVE', pausedOn: null, pauseReason: null },
    );
    return this.getCourse(pid, id, latest.timeZone);
  }

  async stop(userId: string, pid: string, id: string, input: { stoppedOn?: string; reason: string | null }) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status !== 'ACTIVE' && status !== 'PAUSED') throw conflict('COURSE_NOT_ACTIVE', 'This medicine is already stopped or finished');
    const tz = latestVersion(course.schedules.map(toFacts))?.timeZone ?? DEFAULT_TIME_ZONE;
    const today = localDate(now, tz);
    const stoppedOn = input.stoppedOn ?? today;
    if (stoppedOn > today) throw invalid('stoppedOn', 'The stop date cannot be in the future');
    // T5-19: a stop before the medicine started would show "Stopped" before "Started" on its timeline.
    const startedOn = course.schedules.map((v) => dateToIso(v.startDate)).sort()[0];
    if (startedOn && stoppedOn < startedOn) throw invalid('stoppedOn', 'The stop date cannot be before the medicine started');
    await runTransaction(this.prisma, async (tx) => {
      await this.claimStatus(tx, id, ['ACTIVE', 'PAUSED'], 'DISCONTINUED', 'This medicine is already stopped or finished');
      const lastTaken = await this.lastTakenDay(tx, id, tz);
      if (lastTaken && stoppedOn < lastTaken) throw invalid('stoppedOn', 'The stop date cannot be before the last dose recorded as taken');
      await this.stopIn(tx, userId, id, tz, stoppedOn, input.reason);
    });
    return this.getCourse(pid, id, tz);
  }

  async stopIn(tx: Prisma.TransactionClient, userId: string, id: string, tz: string, stoppedOn: string, reason: string | null): Promise<void> {
    // From the start of the stop date: later doses are gone, earlier ones and their history stay.
    await this.closeLatest(tx, id, zonedToInstant(stoppedOn, '00:00', tz));
    const stopped = await tx.course.update({ where: { id }, data: { status: 'DISCONTINUED', stoppedOn: isoToDate(stoppedOn), stopReason: reason, pausedOn: null, pauseReason: null } });
    await writeCourseEvent(tx, { pid: stopped.patientProfileId, courseId: id, type: 'STOPPED', on: stoppedOn, reason });
    await recordMedicineAudit(tx, { userId, kind: 'COURSE_STOPPED', resourceId: id });
  }

  async complete(userId: string, pid: string, id: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status !== 'ACTIVE' && status !== 'PAUSED') throw conflict('COURSE_NOT_ACTIVE', 'This medicine is already stopped or finished');
    const tz = latestVersion(course.schedules.map(toFacts))?.timeZone ?? DEFAULT_TIME_ZONE;
    await runTransaction(this.prisma, async (tx) => {
      await this.claimStatus(tx, id, ['ACTIVE', 'PAUSED'], 'COMPLETED', 'This medicine is already stopped or finished');
      await this.closeLatest(tx, id, now);
      await tx.course.update({ where: { id }, data: { status: 'COMPLETED', completedOn: isoToDate(localDate(now, tz)), pausedOn: null, pauseReason: null } });
      await writeCourseEvent(tx, { pid, courseId: id, type: 'COMPLETED', on: localDate(now, tz) });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_COMPLETED', resourceId: id });
    });
    return this.getCourse(pid, id, tz);
  }

  /**
   * "I've Finished" on a course-ended item (Phase 8 NB-01). The existing complete rule, plus the one case it could not
   * reach: a course whose end date passed (stored ACTIVE, shown Completed) is confirmed finished as planned.
   * Already completed is a repeat and changes nothing. Stopped, or not found, is refused as `complete` does.
   */
  async confirmFinished(userId: string, pid: string, id: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status === 'ACTIVE' || status === 'PAUSED') return this.complete(userId, pid, id);
    const latest = course.schedules[course.schedules.length - 1];
    if (status !== 'COMPLETED' || !latest) throw conflict('COURSE_NOT_ACTIVE', 'This medicine is already stopped or finished');
    if (course.status === 'ACTIVE') {
      await runTransaction(this.prisma, async (tx) => {
        const completedOn = latest.endDate ?? isoToDate(localDate(now, latest.timeZone));
        await tx.course.update({ where: { id }, data: { status: 'COMPLETED', completedOn } });
        await writeCourseEvent(tx, { pid, courseId: id, type: 'COMPLETED', on: dateToIso(completedOn) });
        await recordMedicineAudit(tx, { userId, kind: 'COURSE_COMPLETED', resourceId: id });
      });
    }
    return this.getCourse(pid, id, latest.timeZone);
  }

  /** "Still taking it?": a new end date, as a new schedule version with the same times. Brings a Completed course back. */
  async extend(userId: string, pid: string, id: string, endDate: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status !== 'ACTIVE' && status !== 'COMPLETED') throw conflict('COURSE_NOT_EXTENDABLE', status === 'PAUSED' ? 'Resume this medicine before extending it' : 'A stopped medicine cannot be extended. Start a new course');
    const latest = course.schedules[course.schedules.length - 1];
    if (!latest) throw conflict('COURSE_NOT_SCHEDULED', 'A recorded medicine has no schedule to extend');
    if (latest.asNeeded) throw conflict('COURSE_NOT_EXTENDABLE', 'A when-needed medicine has no end date');
    const today = localDate(now, latest.timeZone);
    if (endDate < today) throw invalid('endDate', 'The new end date cannot be in the past');
    if (endDate < dateToIso(latest.startDate)) throw invalid('endDate', 'The end date cannot be before the start date');
    await this.addVersion(
      userId,
      id,
      pid,
      latest.version,
      copyOfVersion(latest, { endDate }),
      now,
      'COURSE_EXTENDED',
      { status: 'ACTIVE', completedOn: null },
    );
    return this.getCourse(pid, id, latest.timeZone);
  }

  /** Removes the course with its schedule and intake history (cascade). */
  async deleteCourse(userId: string, pid: string, id: string): Promise<void> {
    await this.loadCourse(pid, id);
    await runTransaction(this.prisma, async (tx) => {
      await tx.course.delete({ where: { id } });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_DELETED', resourceId: id });
    });
  }

  // ---------------------------------------------------------------- record a medicine taken (M04)

  /**
   * Records a medicine already taken. It makes a course with source RECORDED and no schedule version, so it makes no
   * doses, no reminders and nothing on Today. The words, strength and dates are kept as the person gave them: an
   * approximate date stays a range and is never turned into an exact time.
   */
  async recordMedicine(userId: string, pid: string, input: RecordInput) {
    const now = this.clock();
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    const today = localDate(now, tz);
    const anchor = (date: string) => zonedToInstant(date, '00:00', tz);
    type Row = { precision: string; approximate: boolean; approxLabel: string | null; rangeFrom: Date | null; rangeTo: Date | null; actualAt: Date | null; occurredAt: Date };
    const rows: Row[] = [];
    const w = input.when;
    const earliest = await this.earliestDay(pid);
    const firstGiven = w.type === 'once' ? w.date : w.type === 'few_days' ? w.from : w.type === 'period' ? w.fromMonth : undefined;
    if (firstGiven) this.checkNotTooEarly(firstGiven, earliest, w.type === 'period' ? 'when.fromMonth' : w.type === 'few_days' ? 'when.from' : 'when.date');
    if (w.type === 'once' && w.approximate?.month) this.checkNotTooEarly(w.approximate.month, earliest, 'when.approximate.month');
    const notFuture = (date: string, path: string) => {
      if (date > today) throw invalid(path, 'The date cannot be in the future');
    };
    if (w.type === 'once' && w.date !== undefined && w.time !== undefined) {
      notFuture(w.date, 'when.date');
      const at = this.checkNotFuture(zonedToInstant(w.date, w.time, tz), now, 'when.time');
      rows.push({ precision: 'exact', approximate: false, approxLabel: null, rangeFrom: null, rangeTo: null, actualAt: at, occurredAt: at });
    } else if (w.type === 'once' && w.approximate) {
      const { label, month } = w.approximate;
      let range: [string, string];
      if (label === 'today') range = [today, today];
      else if (label === 'yesterday') range = [addDays(today, -1), addDays(today, -1)];
      else if (label === 'this_week') range = [addDays(today, -6), today];
      else if (label === 'about_2_weeks_ago') range = [addDays(today, -17), addDays(today, -11)];
      else if (label === 'this_month') range = [`${today.slice(0, 7)}-01`, today];
      else {
        if (!month) throw invalid('when.approximate.month', 'Give the month and year');
        if (month > today.slice(0, 7)) throw invalid('when.approximate.month', 'The month cannot be in the future');
        const last = lastDayOfMonth(month);
        range = [`${month}-01`, last < today ? last : today];
      }
      rows.push({ precision: 'approximate', approximate: true, approxLabel: label, rangeFrom: isoToDate(range[0]), rangeTo: isoToDate(range[1]), actualAt: null, occurredAt: anchor(range[1]) });
    } else if (w.type === 'few_days') {
      notFuture(w.to, 'when.to');
      if (w.to < w.from) throw invalid('when.to', 'The last day cannot be before the first');
      if (addDays(w.from, FEW_DAYS_MAX - 1) < w.to) throw invalid('when.to', `A few days is at most ${FEW_DAYS_MAX} days. Use a longer period instead`);
      for (let date = w.from; date <= w.to; date = addDays(date, 1)) {
        for (let n = 0; n < w.timesPerDay; n++) {
          rows.push({ precision: 'day', approximate: false, approxLabel: null, rangeFrom: isoToDate(date), rangeTo: isoToDate(date), actualAt: null, occurredAt: anchor(date) });
        }
      }
    } else if (w.type === 'period') {
      if (w.toMonth < w.fromMonth) throw invalid('when.toMonth', 'The last month cannot be before the first');
      if (w.toMonth > today.slice(0, 7)) throw invalid('when.toMonth', 'The month cannot be in the future');
      const last = lastDayOfMonth(w.toMonth);
      const end = last < today ? last : today;
      rows.push({ precision: 'period', approximate: w.approximate ?? false, approxLabel: null, rangeFrom: isoToDate(`${w.fromMonth}-01`), rangeTo: isoToDate(end), actualAt: null, occurredAt: anchor(end) });
    } else {
      throw invalid('when', 'Say when you took it');
    }
    const d = input.details;
    const sameCreate = async () => (input.clientCourseId ? this.prisma.course.findFirst({ where: { patientProfileId: pid, clientCourseId: input.clientCourseId }, select: { id: true } }) : null);
    const existing = await sameCreate();
    if (existing) return this.getCourse(pid, existing.id, tz);
    let id: string;
    try {
    id = await runTransaction(this.prisma, async (tx) => {
      const course = await tx.course.create({
        data: {
          patientProfileId: pid,
          clientCourseId: input.clientCourseId ?? null,
          kind: d.kind,
          nameAsWritten: d.nameAsWritten,
          normalizedMedicineName: null,
          strength: d.strength ?? null,
          form: d.form ?? null,
          amountPerDose: d.amountPerDose ?? null,
          notes: d.notes ?? null,
          takenFor: input.takenFor ?? null,
          suggestedBy: input.suggestedBy ?? null,
          route: input.route ?? null,
          systemOfMedicine: input.systemOfMedicine ?? null,
          status: 'COMPLETED',
          source: 'RECORDED',
        },
      });
      await tx.intakeEntry.createMany({ data: rows.map((r) => ({ courseId: course.id, patientProfileId: pid, status: 'taken', recordedByUserId: userId, ...r })) });
      // D5: one "Took" event for the timeline, dated as the person gave it (a day, a span, or a month). Never a confirmed dose.
      const dayOf = (r: Row) => (r.rangeFrom ? dateToIso(r.rangeFrom) : localDate(r.actualAt!, tz));
      const endOf = (r: Row) => (r.rangeTo ? dateToIso(r.rangeTo) : dayOf(r));
      const firstDay = rows.map(dayOf).sort()[0]!;
      const lastDay = rows.map(endOf).sort().reverse()[0]!;
      const label = w.type === 'once' ? w.approximate?.label : undefined;
      const monthly = w.type === 'period' || label === 'this_month' || label === 'earlier';
      const approximate = w.type === 'period' ? w.approximate === true : label !== undefined && label !== 'today' && label !== 'yesterday';
      await writeCourseEvent(tx, {
        pid,
        courseId: course.id,
        type: 'RECORDED',
        on: monthly ? `${firstDay.slice(0, 7)}-01` : firstDay,
        to: monthly ? `${lastDay.slice(0, 7)}-01` : lastDay,
        precision: monthly ? 'MONTH' : 'DAY',
        approximate,
      });
      await recordMedicineAudit(tx, { userId, kind: 'MEDICINE_RECORDED', resourceId: course.id });
      return course.id;
    });
    } catch (err) {
      const again = input.clientCourseId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? await sameCreate() : null;
      if (!again) throw err;
      return this.getCourse(pid, again.id, tz);
    }
    return this.getCourse(pid, id, tz);
  }

  // ---------------------------------------------------------------- intake entries (rules 14, 15)

  /**
   * The scheduled dose a date and a wall-clock time name. After a schedule edit from another time zone two doses can share
   * both (08:00 in Kolkata and 08:00 in London on one date): `pick.at` (the dose's instant) or `pick.zone` chooses between
   * them, otherwise the first one with no entry yet, otherwise the first.
   */
  private slotInstant(versions: VersionFacts[], date: string, time: string, pauses: readonly PauseSpan[], pick: { at?: Date; zone?: string | null; busyZones?: ReadonlySet<string> } = {}): { at: Date; real: Slot | undefined; timeZone: string } {
    const candidates = slotsBetween(versions, date, date, pauses).filter((s) => s.date === date && s.time === time);
    const real =
      (pick.at ? candidates.find((s) => s.at.getTime() === pick.at!.getTime()) : undefined) ??
      (pick.zone ? candidates.find((s) => s.timeZone === pick.zone) : undefined) ??
      (pick.at || pick.zone ? undefined : candidates.find((s) => !pick.busyZones?.has(s.timeZone)) ?? candidates[0]);
    const timeZone = real ? real.timeZone : (latestVersion(versions)?.timeZone ?? DEFAULT_TIME_ZONE);
    return { at: real?.at ?? zonedToInstant(date, time, timeZone), real, timeZone };
  }

  /** T5-19: nothing is recorded before the person was born (their date of birth when known, else 1900). */
  private async earliestDay(pid: string): Promise<string> {
    const p = await this.prisma.patientProfile.findUnique({ where: { id: pid }, select: { dateOfBirth: true } });
    return p?.dateOfBirth ? dateToIso(p.dateOfBirth) : '1900-01-01';
  }

  private checkNotTooEarly(day: string, earliest: string, path: string): void {
    if (day.slice(0, earliest.length) < earliest) throw invalid(path, 'That date is too early');
  }

  private checkNotFuture(at: Date, now: Date, path: string): Date {
    if (at.getTime() > now.getTime() + FUTURE_SKEW_MS) throw invalid(path, 'The time cannot be in the future');
    return at.getTime() > now.getTime() ? now : at;
  }

  /**
   * T03-13 and T03-14 (rules 14 and 15): a scheduled dose is not taken before its early window opens, and a dose with no
   * scheduled time is not taken before the medicine's first start date. A medicine with no schedule has no start to check.
   */
  private checkTakenAt(at: Date, slotAt: Date | null, versions: VersionFacts[]): void {
    if (slotAt) {
      if (at.getTime() < slotAt.getTime() - EARLY_RECORD_WINDOW_MS - FUTURE_SKEW_MS) throw invalid('actualAt', 'That time is too long before this dose');
      return;
    }
    const start = versions.map((v) => v.startDate).sort()[0];
    if (start && localDate(at, latestVersion(versions)!.timeZone) < start) throw invalid('actualAt', 'That is before this medicine started');
  }

  /** The only way a dose becomes Taken, Skipped or Missed: the person says so. Nothing else writes here. */
  async recordIntake(userId: string, pid: string, courseId: string, input: IntakeInput) {
    const now = this.clock();
    const course = await this.loadCourse(pid, courseId);
    const versions = course.schedules.map(toFacts);
    const pauses = await this.pausesFor(pid);
    // D14: an action the phone sends again (after a lost connection) is the entry it already made. The check comes first, so a
    // replay is answered from what is stored whatever the schedule looks like now.
    if (input.clientEntryId) {
      const first = await this.sameClientEntry(pid, courseId, input);
      if (first) return { entry: intakeView(first), dose: this.doseFor(course, versions, first, now, pauses), replayed: true as const };
    }
    // T1-16: "Prescribed, not started" has no doses. It is started first (Start Taking).
    if (course.status === 'INACTIVE') throw conflict('COURSE_NOT_STARTED', 'Start this medicine before recording a dose');
    let scheduledDate: string | null = null;
    let scheduledTime: string | null = null;
    let slotAt: Date | null = null;
    let slotZone: string | null = null;
    if (input.scheduledDate !== undefined && input.scheduledTime !== undefined) {
      const busy = await this.prisma.intakeEntry.findMany({ where: { courseId, scheduledDate: isoToDate(input.scheduledDate), scheduledTime: input.scheduledTime }, select: { slotTimeZone: true } });
      const { real, at, timeZone } = this.slotInstant(versions, input.scheduledDate, input.scheduledTime, pauses, { ...(input.scheduledAt ? { at: input.scheduledAt } : {}), busyZones: new Set(busy.flatMap((b) => (b.slotTimeZone ? [b.slotTimeZone] : []))) });
      if (!real) throw invalid('scheduledTime', 'That is not a scheduled dose of this medicine');
      // T03-13: a dose still ahead can be recorded only within the early window (which may cross midnight).
      if (at.getTime() - now.getTime() > EARLY_RECORD_WINDOW_MS + FUTURE_SKEW_MS) {
        if (input.scheduledDate > localDate(now, timeZone)) throw invalid('scheduledDate', 'A dose of a later day cannot be recorded yet');
        throw invalid('scheduledTime', 'A dose can only be recorded from 2 hours before its time');
      }
      scheduledDate = input.scheduledDate;
      scheduledTime = input.scheduledTime;
      slotAt = at;
      slotZone = timeZone;
    }
    let actualAt: Date | null = null;
    let occurredAt: Date;
    if (input.status === 'taken') {
      actualAt = this.checkNotFuture(input.actualAt ?? now, now, 'actualAt');
      this.checkNotTooEarly(actualAt.toISOString().slice(0, 10), await this.earliestDay(pid), 'actualAt');
      this.checkTakenAt(actualAt, slotAt, versions);
      occurredAt = actualAt;
    } else {
      if (!slotAt) throw invalid('scheduledDate', 'Name the scheduled dose');
      if (input.status === 'missed' && slotAt > now) throw invalid('status', 'A dose cannot be marked missed before it is due');
      occurredAt = slotAt;
    }
    try {
      const entry = await runTransaction(this.prisma, async (tx) => {
        const created = await tx.intakeEntry.create({
          data: {
            courseId,
            patientProfileId: pid,
            status: input.status,
            scheduledDate: scheduledDate ? isoToDate(scheduledDate) : null,
            scheduledTime,
            slotTimeZone: slotZone,
            scheduledAt: slotAt,
            actualAt,
            occurredAt,
            skipReason: input.status === 'skipped' ? (input.skipReason ?? null) : null,
            clientEntryId: input.clientEntryId ?? null,
            recordedByUserId: userId,
          },
        });
        await recordMedicineAudit(tx, { userId, kind: 'INTAKE_RECORDED', resourceId: created.id });
        return created;
      });
      return { entry: intakeView(entry), dose: this.doseFor(course, versions, entry, now, pauses), replayed: false as const };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Two copies of the same action at once: the loser finds the winner's entry and answers with it.
        if (input.clientEntryId) {
          const first = await this.sameClientEntry(pid, courseId, input);
          if (first) return { entry: intakeView(first), dose: this.doseFor(course, versions, first, now, pauses), replayed: true as const };
        }
        throw conflict('INTAKE_EXISTS', 'This dose already has a record. Edit it instead');
      }
      throw err;
    }
  }

  /**
   * D14: the entry this `clientEntryId` already made, or null when the id is new. The same id with a different body is
   * 409 IDEMPOTENCY_KEY_REUSED: it is never quietly treated as the first action, and nothing is written.
   * `actualAt` is the tap time, so it is compared as sent (a time past the 2-minute future rule was kept at the server's now).
   */
  private async sameClientEntry(pid: string, courseId: string, input: IntakeInput): Promise<IntakeEntry | null> {
    const first = await this.prisma.intakeEntry.findFirst({ where: { patientProfileId: pid, clientEntryId: input.clientEntryId! } });
    if (!first) return null;
    const sameTime = input.actualAt === undefined || (first.actualAt !== null && (first.actualAt.getTime() === input.actualAt.getTime() || (input.actualAt.getTime() > first.actualAt.getTime() && input.actualAt.getTime() - first.actualAt.getTime() <= FUTURE_SKEW_MS && Math.abs(first.createdAt.getTime() - first.actualAt.getTime()) < 5_000)));
    const same =
      first.courseId === courseId &&
      first.status === input.status &&
      (first.scheduledDate ? dateToIso(first.scheduledDate) : undefined) === input.scheduledDate &&
      (first.scheduledTime ?? undefined) === input.scheduledTime &&
      (input.scheduledAt === undefined || first.scheduledAt === null || first.scheduledAt.getTime() === input.scheduledAt.getTime()) &&
      (first.skipReason ?? undefined) === input.skipReason &&
      sameTime;
    if (!same) throw conflict('IDEMPOTENCY_KEY_REUSED', 'That clientEntryId was used for a different dose action');
    return first;
  }

  async updateIntake(userId: string, pid: string, id: string, patch: IntakePatch) {
    const now = this.clock();
    const old = await this.prisma.intakeEntry.findFirst({ where: { id, patientProfileId: pid } });
    if (!old) throw notFound('Record');
    const course = await this.loadCourse(pid, old.courseId);
    const versions = course.schedules.map(toFacts);
    const pauses = await this.pausesFor(pid);
    const status = patch.status ?? (old.status as 'taken' | 'skipped' | 'missed');
    if (old.precision !== 'exact') {
      // A recorded dose with an approximate or unknown time stays so. Only an explicit exact time changes that: no time is invented.
      if (status !== 'taken') throw invalid('status', 'A recorded dose can only be taken');
      if (patch.skipReason) throw invalid('skipReason', 'A reason is only for a skipped dose');
      if (patch.actualAt === undefined) throw invalid('actualAt', 'Give the exact time to change this dose');
      const at = this.checkNotFuture(patch.actualAt, now, 'actualAt');
      this.checkNotTooEarly(at.toISOString().slice(0, 10), await this.earliestDay(pid), 'actualAt');
      this.checkTakenAt(at, null, versions);
      const entry = await runTransaction(this.prisma, async (tx) => {
        const updated = await tx.intakeEntry.update({
          where: { id },
          data: { actualAt: at, occurredAt: at, precision: 'exact', approximate: false, approxLabel: null, rangeFrom: null, rangeTo: null, recordedByUserId: userId },
        });
        await recordMedicineAudit(tx, { userId, kind: 'INTAKE_EDITED', resourceId: id });
        return updated;
      });
      return { entry: intakeView(entry), dose: null };
    }
    const date = old.scheduledDate ? dateToIso(old.scheduledDate) : null;
    const slot = date && old.scheduledTime ? this.slotInstant(versions, date, old.scheduledTime, pauses, { zone: old.slotTimeZone }) : null;
    if (status !== 'taken' && !slot) throw invalid('status', 'A dose with no scheduled time can only be taken');
    if (status !== 'taken' && patch.actualAt !== undefined) throw invalid('actualAt', 'A time is only for a taken dose');
    if (status !== 'skipped' && patch.skipReason) throw invalid('skipReason', 'A reason is only for a skipped dose');

    let actualAt: Date | null = null;
    let occurredAt: Date;
    let skipReason: string | null = null;
    if (status === 'taken') {
      actualAt = this.checkNotFuture(patch.actualAt ?? old.actualAt ?? now, now, 'actualAt');
      this.checkNotTooEarly(actualAt.toISOString().slice(0, 10), await this.earliestDay(pid), 'actualAt');
      // A time already stored is left alone; a new one must pass the same rules as recording.
      if (patch.actualAt !== undefined) this.checkTakenAt(actualAt, slot?.at ?? null, versions);
      occurredAt = actualAt;
    } else {
      occurredAt = slot!.at;
      if (status === 'missed' && slot!.at > now) throw invalid('status', 'A dose cannot be marked missed before it is due');
      if (status === 'skipped') skipReason = patch.skipReason !== undefined ? patch.skipReason : old.status === 'skipped' ? old.skipReason : null;
    }
    const entry = await runTransaction(this.prisma, async (tx) => {
      const updated = await tx.intakeEntry.update({ where: { id }, data: { status, actualAt, occurredAt, skipReason, recordedByUserId: userId } });
      await recordMedicineAudit(tx, { userId, kind: 'INTAKE_EDITED', resourceId: id });
      return updated;
    });
    return { entry: intakeView(entry), dose: this.doseFor(course, versions, entry, now, pauses) };
  }

  /** Undo: the entry is deleted, so the dose goes back to its time-based word with no trace of Taken (D9). */
  async deleteIntake(userId: string, pid: string, id: string) {
    const now = this.clock();
    const old = await this.prisma.intakeEntry.findFirst({ where: { id, patientProfileId: pid } });
    if (!old) throw notFound('Record');
    const course = await this.loadCourse(pid, old.courseId);
    await runTransaction(this.prisma, async (tx) => {
      await tx.intakeEntry.delete({ where: { id } });
      await recordMedicineAudit(tx, { userId, kind: 'INTAKE_DELETED', resourceId: id });
      // Deleting every dose of a recorded medicine removes it from History (M04 section 6).
      if (course.source === 'RECORDED' && (await tx.intakeEntry.count({ where: { courseId: course.id } })) === 0) {
        await tx.course.delete({ where: { id: course.id } });
        await recordMedicineAudit(tx, { userId, kind: 'COURSE_DELETED', resourceId: course.id });
      }
    });
    const dose = old.scheduledDate && old.scheduledTime ? this.doseAt(course, course.schedules.map(toFacts), dateToIso(old.scheduledDate), old.scheduledTime, undefined, now, await this.pausesFor(pid), old.slotTimeZone) : null;
    return { dose };
  }

  /** The dose a scheduled date and time name, as it stands now. Null when it is no longer a real dose of the schedule. */
  private doseAt(course: CourseWithVersions, versions: VersionFacts[], date: string, time: string, entry: IntakeEntry | undefined, now: Date, pauses: readonly PauseSpan[], zone: string | null = null): DoseView | null {
    const tz = latestVersion(versions)?.timeZone ?? DEFAULT_TIME_ZONE;
    const slots = slotsBetween(versions, addDays(date, -1), addDays(date, 2), pauses);
    const i = slots.findIndex((s) => s.date === date && s.time === time && (zone === null || s.timeZone === zone));
    if (i < 0) return null;
    return buildDose(course, slots[i]!, slots[i + 1], entry, now, tz);
  }

  private doseFor(course: CourseWithVersions, versions: VersionFacts[], entry: IntakeEntry, now: Date, pauses: readonly PauseSpan[]): DoseView | null {
    return entry.scheduledDate && entry.scheduledTime ? this.doseAt(course, versions, dateToIso(entry.scheduledDate), entry.scheduledTime, entry, now, pauses, entry.slotTimeZone) : null;
  }
}

const HISTORY_PAGE = 20;

export interface NormalizedSchedule {
  timesOfDay: string[];
  daysOfWeek: number[];
  startDate: string;
  endDate: string | null;
  asNeeded: boolean;
  timeZone: string;
  remindersOn: boolean;
  everyHoursReminder: 'every_dose' | 'first_dose';
  /** Phase 8 D14: amounts as typed, keyed by time; null when none. */
  timeAmounts: Record<string, string> | null;
  intervalDays: number | null;
  intervalHours: number | null;
  intervalFrom: string | null;
  intervalTo: string | null;
}

/** The same schedule again, for a resume or an extension. */
function copyOfVersion(v: ScheduleVersion, over: { endDate?: string }): NormalizedSchedule {
  return {
    timesOfDay: v.timesOfDay,
    daysOfWeek: v.daysOfWeek,
    startDate: dateToIso(v.startDate),
    endDate: over.endDate ?? isoDay(v.endDate),
    asNeeded: v.asNeeded,
    timeZone: v.timeZone,
    remindersOn: v.remindersOn,
    everyHoursReminder: v.everyHoursReminder === 'first_dose' ? 'first_dose' : 'every_dose',
    // Pause, resume and extend keep the amounts the version had.
    timeAmounts: Object.keys(readTimeAmounts(v.timeAmounts)).length > 0 ? readTimeAmounts(v.timeAmounts) : null,
    intervalDays: v.intervalDays,
    intervalHours: v.intervalHours,
    intervalFrom: v.intervalFrom,
    intervalTo: v.intervalTo,
  };
}

export function scheduleView(v: VersionFacts) {
  return {
    version: v.version,
    asNeeded: v.asNeeded,
    times: v.timesOfDay,
    days: v.daysOfWeek,
    intervalDays: v.intervalDays ?? null,
    everyHours: v.intervalHours && v.intervalFrom && v.intervalTo ? { hours: v.intervalHours, from: v.intervalFrom, to: v.intervalTo } : null,
    startDate: v.startDate,
    endDate: v.endDate,
    timeZone: v.timeZone,
    remindersOn: v.remindersOn === true,
    everyHoursReminder: v.everyHoursReminder === 'first_dose' ? ('first_dose' as const) : ('every_dose' as const),
    /** Phase 8 D14: amounts as typed, keyed by time. An empty object when none (the course's amountPerDose applies). */
    amounts: v.timeAmounts ?? {},
  };
}

/** `from` and `to` are 'YYYY-MM-DD', or 'YYYY-MM' when every entry was a run of months. */
export interface RecordedRange {
  from: string;
  to: string;
  approximate: boolean;
}

export function recordedRangeOf(entries: ReadonlyArray<Pick<IntakeEntry, 'precision' | 'approximate' | 'rangeFrom' | 'rangeTo' | 'occurredAt'>>): RecordedRange | null {
  if (entries.length === 0) return null;
  // An exact entry has no range of its own: its day is the day it happened in the default zone.
  const dayOf = (d: Date | null, e: { occurredAt: Date }) => (d ? dateToIso(d) : localDate(e.occurredAt, DEFAULT_TIME_ZONE));
  let from = '';
  let to = '';
  for (const e of entries) {
    const f = dayOf(e.rangeFrom, e);
    const t = dayOf(e.rangeTo, e);
    if (from === '' || f < from) from = f;
    if (to === '' || t > to) to = t;
  }
  const monthsOnly = entries.every((e) => e.precision === 'period');
  return {
    from: monthsOnly ? from.slice(0, 7) : from,
    to: monthsOnly ? to.slice(0, 7) : to,
    approximate: entries.some((e) => e.approximate),
  };
}

function intakeView(e: IntakeEntry) {
  return {
    id: e.id,
    courseId: e.courseId,
    status: e.status,
    scheduledDate: isoDay(e.scheduledDate),
    scheduledTime: e.scheduledTime,
    scheduledAt: iso(e.scheduledAt),
    actualAt: iso(e.actualAt),
    occurredAt: e.occurredAt.toISOString(),
    skipReason: e.skipReason,
    /** exact: actualAt is the time. day: the date is known, the time is not. approximate and period: a range the person gave. */
    precision: e.precision,
    approximate: e.approximate,
    approxLabel: e.approxLabel,
    rangeFrom: isoDay(e.rangeFrom),
    rangeTo: isoDay(e.rangeTo),
    // Resolved to a name (recordedBy) by the response step, only for people who may see it.
    recordedByUserId: e.recordedByUserId,
  };
}

function buildDose(course: Course, slot: Slot, next: Slot | undefined, entry: IntakeEntry | undefined, now: Date, timeZone: string): DoseView {
  const facts = entry ? entryFacts(entry) : undefined;
  const until = dueNowEnd(slot, next);
  return {
    courseId: course.id,
    nameAsWritten: course.nameAsWritten,
    kind: course.kind as CourseKind,
    strength: course.strength,
    form: course.form,
    amountPerDose: course.amountPerDose,
    amount: slot.amount ?? course.amountPerDose,
    scheduledDate: slot.date,
    scheduledTime: slot.time,
    scheduledAt: slot.at.toISOString(),
    displayTime: localTime(slot.at, timeZone),
    group: groupOf(slot.at, timeZone, slot.time),
    status: doseStatus(slot, next, facts, now),
    dueFrom: slot.at.toISOString(),
    dueUntil: until.toISOString(),
    entry: facts ? { id: facts.id, status: facts.status, actualAt: iso(facts.actualAt), skipReason: facts.skipReason, recordedByUserId: entry?.recordedByUserId ?? null } : null,
  };
}
