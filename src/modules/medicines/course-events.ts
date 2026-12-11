import type { Prisma } from '@prisma/client';
import { isoToDate } from './time.js';

/**
 * Plan v2 Phase 9 D5 (R-TL-01): what happened to a course and when. Written inside the same transaction as the change
 * itself, so a change and its event stand or fall together. An event is a history line only: it never makes a dose, an
 * intake entry or a reminder (rules 14 and 15). The reason is the person's own words; it is stored here and shown on the
 * timeline, and never goes to a log or an audit row (rule 8).
 */
export type CourseEventType = 'STARTED' | 'PAUSED' | 'RESUMED' | 'STOPPED' | 'COMPLETED' | 'EXTENDED' | 'RECORDED';

export interface CourseEventInput {
  pid: string;
  courseId: string;
  type: CourseEventType;
  /** The day it happened (YYYY-MM-DD). With `precision: 'MONTH'` the first of the month. */
  on: string;
  /** The last day (or month) of a span; null or absent for a single day. */
  to?: string | null;
  precision?: 'DAY' | 'MONTH';
  approximate?: boolean;
  reason?: string | null;
  /** EXTENDED: the new end date. */
  newEndDate?: string | null;
}

export async function writeCourseEvent(tx: Pick<Prisma.TransactionClient, 'courseEvent'>, e: CourseEventInput): Promise<void> {
  await tx.courseEvent.create({
    data: {
      patientProfileId: e.pid,
      courseId: e.courseId,
      type: e.type,
      occurredOn: isoToDate(e.on),
      occurredTo: e.to && e.to > e.on ? isoToDate(e.to) : null,
      datePrecision: e.precision ?? 'DAY',
      approximate: e.approximate ?? false,
      reason: e.reason ?? null,
      newEndDate: e.newEndDate ? isoToDate(e.newEndDate) : null,
      source: 'APP',
    },
  });
}
