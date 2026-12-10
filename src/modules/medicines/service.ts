import { Prisma, type PrismaClient, type Course, type ScheduleVersion, type IntakeEntry } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { recordMedicineAudit } from './audit.js';
import {
  doseStatus,
  effectiveStatus,
  groupOf,
  latestVersion,
  nextDoseAfter,
  slotKey,
  slotsBetween,
  type CourseStatus,
  type DayGroup,
  type DoseStatus,
  type EntryFacts,
  type Slot,
  type VersionFacts,
  dueNowEnd,
} from './engine.js';
import { DEFAULT_TIME_ZONE, addDays, dateToIso, isoToDate, localDate, localTime, zonedToInstant } from './time.js';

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

/** Either as-needed, or explicit times. There is no default time and no default length (B1, D5). */
export interface ScheduleInput {
  asNeeded: boolean;
  times: string[];
  days: number[];
  startDate?: string;
  endDate?: string | null;
  timeZone?: string;
}

export type ListTab = 'scheduled' | 'paused' | 'history';

export interface IntakeInput {
  status: 'taken' | 'skipped' | 'missed';
  scheduledDate?: string;
  scheduledTime?: string;
  actualAt?: Date;
  skipReason?: SkipReasonCode;
}

export interface IntakePatch {
  status?: 'taken' | 'skipped' | 'missed';
  actualAt?: Date;
  skipReason?: SkipReasonCode | null;
}

type CourseWithVersions = Course & { schedules: ScheduleVersion[] };

const toFacts = (v: ScheduleVersion): VersionFacts => ({
  id: v.id,
  version: v.version,
  timesOfDay: v.timesOfDay,
  daysOfWeek: v.daysOfWeek,
  startDate: dateToIso(v.startDate),
  endDate: v.endDate ? dateToIso(v.endDate) : null,
  asNeeded: v.asNeeded,
  timeZone: v.timeZone,
  effectiveFrom: v.effectiveFrom,
  effectiveUntil: v.effectiveUntil,
});

const entryFacts = (e: IntakeEntry): EntryFacts => ({ id: e.id, status: e.status as EntryFacts['status'], actualAt: e.actualAt, skipReason: e.skipReason });

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const isoDay = (d: Date | null): string | null => (d ? dateToIso(d) : null);

/** Lower-case, accents-insensitive words, for the plain text match against recorded allergies (D10). */
function words(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Information only: the allergen's words appear in the medicine name, or the name's words in the allergen. */
export function reactionOnRecord(nameAsWritten: string, allergens: readonly string[]): boolean {
  const name = ` ${words(nameAsWritten)} `;
  if (name.trim() === '') return false;
  return allergens.some((a) => {
    const w = words(a);
    if (w.length < 3) return false;
    return name.includes(` ${w} `) || ` ${w} `.includes(name);
  });
}

export interface DoseView {
  courseId: string;
  nameAsWritten: string;
  kind: CourseKind;
  strength: string | null;
  form: string | null;
  amountPerDose: string | null;
  scheduledDate: string;
  scheduledTime: string;
  scheduledAt: string;
  /** Wall-clock time in the zone the person asked for, HH:mm. */
  displayTime: string;
  group: DayGroup;
  status: DoseStatus;
  dueFrom: string;
  dueUntil: string;
  entry: { id: string; status: string; actualAt: string | null; skipReason: string | null } | null;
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

  private async allergens(pid: string): Promise<string[]> {
    const rows = await this.prisma.allergy.findMany({ where: { patientProfileId: pid, deletedAt: null }, select: { allergenAsTyped: true, matchedName: true } });
    return rows.flatMap((r) => [r.allergenAsTyped, ...(r.matchedName ? [r.matchedName] : [])]);
  }

  private statusOf(course: CourseWithVersions, now: Date): CourseStatus {
    return effectiveStatus(course.status as CourseStatus, course.schedules.map(toFacts), now);
  }

  private view(course: CourseWithVersions, now: Date, allergens: readonly string[], stats?: { takenCount: number; lastTakenAt: Date | null }) {
    const versions = course.schedules.map(toFacts);
    const latest = latestVersion(versions);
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
        ? { version: latest.version, asNeeded: latest.asNeeded, times: latest.timesOfDay, days: latest.daysOfWeek, startDate: latest.startDate, endDate: latest.endDate, timeZone: latest.timeZone }
        : null,
      nextDose: next ? { scheduledDate: next.date, scheduledTime: next.time, scheduledAt: next.at.toISOString() } : null,
      pausedSince: status === 'PAUSED' ? isoDay(course.pausedOn) : null,
      pauseReason: status === 'PAUSED' ? course.pauseReason : null,
      stoppedOn: isoDay(course.stoppedOn),
      stopReason: course.stopReason,
      completedOn: isoDay(course.completedOn),
      /** True when the course ended on the end date the person set (Completed the day after it). */
      endedAsPlanned: course.status === 'ACTIVE' && status === 'COMPLETED',
      reactionOnRecord: reactionOnRecord(course.nameAsWritten, allergens),
      previousCourseId: course.previousCourseId,
      takenCount: stats?.takenCount ?? 0,
      lastTakenAt: iso(stats?.lastTakenAt ?? null),
      createdAt: course.createdAt.toISOString(),
      updatedAt: course.updatedAt.toISOString(),
    };
  }

  async listCourses(pid: string, opts: { tab: ListTab; kind?: CourseKind }) {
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
    const rows = courses.map((c) => ({ course: c, tab: tabOf(c), view: this.view(c, now, allergens, statMap.get(c.id)) }));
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
  }

  async getCourse(pid: string, id: string, timeZone: string = DEFAULT_TIME_ZONE) {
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
      ...this.view(course, now, allergens, { takenCount: stats._count._all, lastTakenAt: stats._max.occurredAt }),
      scheduleVersions: course.schedules.map((v) => ({
        version: v.version,
        asNeeded: v.asNeeded,
        times: v.timesOfDay,
        days: v.daysOfWeek,
        startDate: dateToIso(v.startDate),
        endDate: isoDay(v.endDate),
        timeZone: v.timeZone,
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
  }

  async listIntakes(pid: string, courseId: string, opts: { limit: number; before?: Date }) {
    await this.loadCourse(pid, courseId);
    const rows = await this.prisma.intakeEntry.findMany({
      where: { courseId, patientProfileId: pid, ...(opts.before ? { occurredAt: { lt: opts.before } } : {}) },
      orderBy: { occurredAt: 'desc' },
      take: opts.limit + 1,
    });
    const page = rows.slice(0, opts.limit);
    return { entries: page.map(intakeView), nextBefore: rows.length > opts.limit ? page[page.length - 1]!.occurredAt.toISOString() : null };
  }

  // ---------------------------------------------------------------- doses and Today

  /** The doses of one day for the given courses. Only Active courses produce doses (D2). */
  private async dosesForDay(courses: CourseWithVersions[], now: Date, timeZone: string, day: string): Promise<{ doses: DoseView[] }> {
    const active = courses.filter((c) => this.statusOf(c, now) === 'ACTIVE');
    if (active.length === 0) return { doses: [] };
    const from = addDays(day, -2);
    const to = addDays(day, 2);
    const entries = await this.prisma.intakeEntry.findMany({
      where: {
        courseId: { in: active.map((c) => c.id) },
        scheduledDate: { gte: isoToDate(addDays(day, -3)), lte: isoToDate(addDays(day, 3)) },
      },
    });
    const byKey = new Map(entries.map((e) => [`${e.courseId}|${slotKey(dateToIso(e.scheduledDate!), e.scheduledTime!)}`, e]));
    const doses: DoseView[] = [];
    for (const c of active) {
      const versions = c.schedules.map(toFacts);
      const slots = slotsBetween(versions, from, to);
      slots.forEach((slot, i) => {
        if (localDate(slot.at, timeZone) !== day) return;
        const entry = byKey.get(`${c.id}|${slotKey(slot.date, slot.time)}`);
        doses.push(buildDose(c, slot, slots[i + 1], entry, now, timeZone));
      });
    }
    doses.sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) || a.nameAsWritten.localeCompare(b.nameAsWritten));
    return { doses };
  }

  async today(pid: string, timeZone: string = DEFAULT_TIME_ZONE) {
    const now = this.clock();
    const day = localDate(now, timeZone);
    const courses = await this.prisma.course.findMany({
      where: { patientProfileId: pid, status: 'ACTIVE' },
      include: { schedules: { orderBy: { version: 'asc' } } },
    });
    const { doses } = await this.dosesForDay(courses, now, timeZone, day);
    const upcoming = doses.find((d) => d.status === 'UPCOMING');
    const count = (s: DoseStatus) => doses.filter((d) => d.status === s).length;
    const pending = count('UPCOMING') + count('DUE_NOW') + count('NOT_CONFIRMED');
    const groups = (['morning', 'afternoon', 'evening'] as const)
      .map((group) => ({ group, doses: doses.filter((d) => d.group === group) }))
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
    };
  }

  // ---------------------------------------------------------------- courses: create and edit

  private normalizeSchedule(input: ScheduleInput, now: Date, opts: { onEditFrom?: ScheduleVersion }) {
    const timeZone = input.timeZone ?? opts.onEditFrom?.timeZone ?? DEFAULT_TIME_ZONE;
    const today = localDate(now, timeZone);
    if (input.asNeeded) {
      if (input.times.length > 0 || input.days.length > 0 || input.endDate) throw invalid('schedule', 'A when-needed medicine has no times, days or end date');
      return { timesOfDay: [] as string[], daysOfWeek: [] as number[], startDate: input.startDate ?? today, endDate: null, asNeeded: true, timeZone };
    }
    if (input.times.length === 0) throw invalid('schedule.times', 'Choose at least one time, or mark it as needed');
    const startDate = input.startDate ?? (opts.onEditFrom ? dateToIso(opts.onEditFrom.startDate) : today);
    if (opts.onEditFrom && input.startDate && input.startDate < today) throw invalid('schedule.startDate', 'The start date cannot be in the past');
    const endDate = input.endDate ?? null;
    if (endDate !== null && endDate < startDate) throw invalid('schedule.endDate', 'The end date cannot be before the start date');
    if (opts.onEditFrom && endDate !== null && endDate < today) throw invalid('schedule.endDate', 'The end date cannot be in the past');
    return {
      timesOfDay: [...new Set(input.times)].sort(),
      daysOfWeek: [...new Set(input.days)].sort((a, b) => a - b),
      startDate,
      endDate,
      asNeeded: false,
      timeZone,
    };
  }

  async createCourse(userId: string, pid: string, details: DetailsInput, schedule: ScheduleInput, previousCourseId?: string) {
    const now = this.clock();
    const s = this.normalizeSchedule(schedule, now, {});
    const id = await runTransaction(this.prisma, async (tx) => {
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
          status: 'ACTIVE',
          source: 'ADDED_BY_YOU',
          previousCourseId: previousCourseId ?? null,
          schedules: {
            create: {
              patientProfileId: pid,
              version: 1,
              timesOfDay: s.timesOfDay,
              daysOfWeek: s.daysOfWeek,
              startDate: isoToDate(s.startDate),
              endDate: s.endDate ? isoToDate(s.endDate) : null,
              asNeeded: s.asNeeded,
              timeZone: s.timeZone,
              effectiveFrom: null,
            },
          },
        },
      });
      await recordMedicineAudit(tx, { userId, kind: previousCourseId ? 'COURSE_RESTARTED' : 'COURSE_CREATED', resourceId: course.id });
      return course.id;
    });
    return this.getCourse(pid, id, s.timeZone);
  }

  /** Start a new course from a stopped or completed one (M02 section 6). The earlier course and its history stay. */
  async startNewCourse(userId: string, pid: string, fromId: string, schedule: ScheduleInput, overrides: Partial<DetailsInput>) {
    const old = await this.loadCourse(pid, fromId);
    const status = this.statusOf(old, this.clock());
    if (status !== 'DISCONTINUED' && status !== 'COMPLETED') throw conflict('COURSE_NOT_FINISHED', 'Only a stopped or completed course can be started again');
    const details: DetailsInput = {
      kind: old.kind as CourseKind,
      nameAsWritten: old.nameAsWritten,
      strength: old.strength,
      form: old.form,
      amountPerDose: old.amountPerDose,
      foodTiming: old.foodTiming as FoodTiming | null,
      instructions: old.instructions,
      notes: old.notes,
      ...overrides,
    };
    return this.createCourse(userId, pid, details, schedule, old.id);
  }

  /** The earlier values are kept in history (D7). Changing times or days is a schedule edit, not this. */
  async editDetails(userId: string, pid: string, id: string, patch: Partial<DetailsInput>) {
    const before = await this.loadCourse(pid, id);
    await runTransaction(this.prisma, async (tx) => {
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
  async editSchedule(userId: string, pid: string, id: string, input: ScheduleInput) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status === 'PAUSED') throw conflict('COURSE_PAUSED', 'Resume this medicine before changing its schedule');
    if (status !== 'ACTIVE') throw conflict('COURSE_NOT_ACTIVE', status === 'COMPLETED' ? 'This course has ended. Extend it or start a new course' : 'This medicine is not active');
    const latest = course.schedules[course.schedules.length - 1]!;
    const s = this.normalizeSchedule(input, now, { onEditFrom: latest });
    await this.addVersion(userId, id, pid, latest.version, s, now, 'COURSE_SCHEDULE_CHANGED');
    return this.getCourse(pid, id, s.timeZone);
  }

  private async addVersion(
    userId: string,
    id: string,
    pid: string,
    after: number,
    s: { timesOfDay: string[]; daysOfWeek: number[]; startDate: string; endDate: string | null; asNeeded: boolean; timeZone: string },
    now: Date,
    audit: 'COURSE_SCHEDULE_CHANGED' | 'COURSE_RESUMED' | 'COURSE_EXTENDED',
    courseData: Prisma.CourseUpdateInput = {},
  ): Promise<void> {
    try {
      await runTransaction(this.prisma, async (tx) => {
        await tx.scheduleVersion.create({
          data: {
            courseId: id,
            patientProfileId: pid,
            version: after + 1,
            timesOfDay: s.timesOfDay,
            daysOfWeek: s.daysOfWeek,
            startDate: isoToDate(s.startDate),
            endDate: s.endDate ? isoToDate(s.endDate) : null,
            asNeeded: s.asNeeded,
            timeZone: s.timeZone,
            effectiveFrom: now,
          },
        });
        if (Object.keys(courseData).length > 0) await tx.course.update({ where: { id }, data: courseData });
        await recordMedicineAudit(tx, { userId, kind: audit, resourceId: id });
      });
    } catch (err) {
      // Two edits at once both wanted the same version number: the second one asks again.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw conflict('SCHEDULE_CHANGED', 'The schedule changed at the same time. Try again');
      throw err;
    }
  }

  // ---------------------------------------------------------------- course status

  /** Closes the version now in force, so no dose is made from `until` on. Resuming adds a fresh version. */
  private async closeLatest(tx: Prisma.TransactionClient, courseId: string, until: Date): Promise<void> {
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
      await this.closeLatest(tx, id, now);
      await tx.course.update({ where: { id }, data: { status: 'PAUSED', pausedOn: isoToDate(localDate(now, tz)), pauseReason: reason } });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_PAUSED', resourceId: id });
    });
    return this.getCourse(pid, id, tz);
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
      {
        timesOfDay: latest.timesOfDay,
        daysOfWeek: latest.daysOfWeek,
        startDate: dateToIso(latest.startDate),
        endDate: isoDay(latest.endDate),
        asNeeded: latest.asNeeded,
        timeZone: latest.timeZone,
      },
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
    await runTransaction(this.prisma, async (tx) => {
      // From the start of the stop date: later doses are gone, earlier ones and their history stay.
      await this.closeLatest(tx, id, zonedToInstant(stoppedOn, '00:00', tz));
      await tx.course.update({ where: { id }, data: { status: 'DISCONTINUED', stoppedOn: isoToDate(stoppedOn), stopReason: input.reason, pausedOn: null, pauseReason: null } });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_STOPPED', resourceId: id });
    });
    return this.getCourse(pid, id, tz);
  }

  async complete(userId: string, pid: string, id: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status !== 'ACTIVE' && status !== 'PAUSED') throw conflict('COURSE_NOT_ACTIVE', 'This medicine is already stopped or finished');
    const tz = latestVersion(course.schedules.map(toFacts))?.timeZone ?? DEFAULT_TIME_ZONE;
    await runTransaction(this.prisma, async (tx) => {
      await this.closeLatest(tx, id, now);
      await tx.course.update({ where: { id }, data: { status: 'COMPLETED', completedOn: isoToDate(localDate(now, tz)), pausedOn: null, pauseReason: null } });
      await recordMedicineAudit(tx, { userId, kind: 'COURSE_COMPLETED', resourceId: id });
    });
    return this.getCourse(pid, id, tz);
  }

  /** "Still taking it?": a new end date, as a new schedule version with the same times. Brings a Completed course back. */
  async extend(userId: string, pid: string, id: string, endDate: string) {
    const now = this.clock();
    const course = await this.loadCourse(pid, id);
    const status = this.statusOf(course, now);
    if (status !== 'ACTIVE' && status !== 'COMPLETED') throw conflict('COURSE_NOT_EXTENDABLE', status === 'PAUSED' ? 'Resume this medicine before extending it' : 'A stopped medicine cannot be extended. Start a new course');
    const latest = course.schedules[course.schedules.length - 1]!;
    if (latest.asNeeded) throw conflict('COURSE_NOT_EXTENDABLE', 'A when-needed medicine has no end date');
    const today = localDate(now, latest.timeZone);
    if (endDate < today) throw invalid('endDate', 'The new end date cannot be in the past');
    if (endDate < dateToIso(latest.startDate)) throw invalid('endDate', 'The end date cannot be before the start date');
    await this.addVersion(
      userId,
      id,
      pid,
      latest.version,
      { timesOfDay: latest.timesOfDay, daysOfWeek: latest.daysOfWeek, startDate: dateToIso(latest.startDate), endDate, asNeeded: false, timeZone: latest.timeZone },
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

  // ---------------------------------------------------------------- intake entries (rules 14, 15)

  private slotInstant(versions: VersionFacts[], date: string, time: string): { at: Date; real: Slot | undefined; timeZone: string } {
    const real = slotsBetween(versions, date, date).find((s) => s.date === date && s.time === time);
    const timeZone = real ? versions.find((v) => v.id === real.versionId)!.timeZone : (latestVersion(versions)?.timeZone ?? DEFAULT_TIME_ZONE);
    return { at: real?.at ?? zonedToInstant(date, time, timeZone), real, timeZone };
  }

  private checkNotFuture(at: Date, now: Date, path: string): Date {
    if (at.getTime() > now.getTime() + FUTURE_SKEW_MS) throw invalid(path, 'The time cannot be in the future');
    return at.getTime() > now.getTime() ? now : at;
  }

  /** The only way a dose becomes Taken, Skipped or Missed: the person says so. Nothing else writes here. */
  async recordIntake(userId: string, pid: string, courseId: string, input: IntakeInput) {
    const now = this.clock();
    const course = await this.loadCourse(pid, courseId);
    const versions = course.schedules.map(toFacts);
    let scheduledDate: string | null = null;
    let scheduledTime: string | null = null;
    let slotAt: Date | null = null;
    if (input.scheduledDate !== undefined && input.scheduledTime !== undefined) {
      const { real, at, timeZone } = this.slotInstant(versions, input.scheduledDate, input.scheduledTime);
      if (!real) throw invalid('scheduledTime', 'That is not a scheduled dose of this medicine');
      if (input.scheduledDate > localDate(now, timeZone)) throw invalid('scheduledDate', 'A dose of a later day cannot be recorded yet');
      scheduledDate = input.scheduledDate;
      scheduledTime = input.scheduledTime;
      slotAt = at;
    }
    let actualAt: Date | null = null;
    let occurredAt: Date;
    if (input.status === 'taken') {
      actualAt = this.checkNotFuture(input.actualAt ?? now, now, 'actualAt');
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
            actualAt,
            occurredAt,
            skipReason: input.status === 'skipped' ? (input.skipReason ?? null) : null,
          },
        });
        await recordMedicineAudit(tx, { userId, kind: 'INTAKE_RECORDED', resourceId: created.id });
        return created;
      });
      return { entry: intakeView(entry), dose: this.doseFor(course, versions, entry, now) };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw conflict('INTAKE_EXISTS', 'This dose already has a record. Edit it instead');
      }
      throw err;
    }
  }

  async updateIntake(userId: string, pid: string, id: string, patch: IntakePatch) {
    const now = this.clock();
    const old = await this.prisma.intakeEntry.findFirst({ where: { id, patientProfileId: pid } });
    if (!old) throw notFound('Record');
    const course = await this.loadCourse(pid, old.courseId);
    const versions = course.schedules.map(toFacts);
    const status = patch.status ?? (old.status as 'taken' | 'skipped' | 'missed');
    const date = old.scheduledDate ? dateToIso(old.scheduledDate) : null;
    const slot = date && old.scheduledTime ? this.slotInstant(versions, date, old.scheduledTime) : null;
    if (status !== 'taken' && !slot) throw invalid('status', 'A dose with no scheduled time can only be taken');
    if (status !== 'taken' && patch.actualAt !== undefined) throw invalid('actualAt', 'A time is only for a taken dose');
    if (status !== 'skipped' && patch.skipReason) throw invalid('skipReason', 'A reason is only for a skipped dose');

    let actualAt: Date | null = null;
    let occurredAt: Date;
    let skipReason: string | null = null;
    if (status === 'taken') {
      actualAt = this.checkNotFuture(patch.actualAt ?? old.actualAt ?? now, now, 'actualAt');
      occurredAt = actualAt;
    } else {
      occurredAt = slot!.at;
      if (status === 'missed' && slot!.at > now) throw invalid('status', 'A dose cannot be marked missed before it is due');
      if (status === 'skipped') skipReason = patch.skipReason !== undefined ? patch.skipReason : old.status === 'skipped' ? old.skipReason : null;
    }
    const entry = await runTransaction(this.prisma, async (tx) => {
      const updated = await tx.intakeEntry.update({ where: { id }, data: { status, actualAt, occurredAt, skipReason } });
      await recordMedicineAudit(tx, { userId, kind: 'INTAKE_EDITED', resourceId: id });
      return updated;
    });
    return { entry: intakeView(entry), dose: this.doseFor(course, versions, entry, now) };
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
    });
    const dose = old.scheduledDate && old.scheduledTime ? this.doseAt(course, course.schedules.map(toFacts), dateToIso(old.scheduledDate), old.scheduledTime, undefined, now) : null;
    return { dose };
  }

  /** The dose a scheduled date and time name, as it stands now. Null when it is no longer a real dose of the schedule. */
  private doseAt(course: CourseWithVersions, versions: VersionFacts[], date: string, time: string, entry: IntakeEntry | undefined, now: Date): DoseView | null {
    const tz = latestVersion(versions)?.timeZone ?? DEFAULT_TIME_ZONE;
    const slots = slotsBetween(versions, addDays(date, -1), addDays(date, 2));
    const i = slots.findIndex((s) => s.date === date && s.time === time);
    if (i < 0) return null;
    return buildDose(course, slots[i]!, slots[i + 1], entry, now, tz);
  }

  private doseFor(course: CourseWithVersions, versions: VersionFacts[], entry: IntakeEntry, now: Date): DoseView | null {
    return entry.scheduledDate && entry.scheduledTime ? this.doseAt(course, versions, dateToIso(entry.scheduledDate), entry.scheduledTime, entry, now) : null;
  }
}

const HISTORY_PAGE = 20;

function intakeView(e: IntakeEntry) {
  return {
    id: e.id,
    courseId: e.courseId,
    status: e.status,
    scheduledDate: isoDay(e.scheduledDate),
    scheduledTime: e.scheduledTime,
    actualAt: iso(e.actualAt),
    occurredAt: e.occurredAt.toISOString(),
    skipReason: e.skipReason,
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
    scheduledDate: slot.date,
    scheduledTime: slot.time,
    scheduledAt: slot.at.toISOString(),
    displayTime: localTime(slot.at, timeZone),
    group: groupOf(slot.at, timeZone),
    status: doseStatus(slot, next, facts, now),
    dueFrom: slot.at.toISOString(),
    dueUntil: until.toISOString(),
    entry: facts ? { id: facts.id, status: facts.status, actualAt: iso(facts.actualAt), skipReason: facts.skipReason } : null,
  };
}
