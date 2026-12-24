import { addDays, daysBetween, isoWeekday, localDate, localTime, zonedToInstant } from './time.js';

/**
 * The dose status engine (Plan v2 Phase 6, D2 to D4). Pure functions: no database, no clock of their own.
 * A dose is never stored. It is worked out from the schedule versions, the person's intake entries and `now`.
 *
 * Rules carried here:
 *  - Taken, Skipped and Missed come only from an intake entry (rules 14, 15).
 *  - A past dose with no entry is "Not confirmed": never Taken, never presumed Missed (rule 15).
 *  - A paused account (Phase 10 D5) makes no doses for its stretch: nothing in it is Upcoming, Due, Not confirmed or Missed.
 *  - Paused, stopped, completed and as-needed courses, and courses with no schedule, produce no doses.
 */

export const DUE_NOW_WINDOW_MS = 2 * 60 * 60 * 1000;

/** T03-13: how long before its time a dose can be recorded as Taken or Skipped. The app uses the same window (EARLY_RECORD_WINDOW). */
export const EARLY_RECORD_WINDOW_MS = 2 * 60 * 60 * 1000;

export type DoseStatus = 'UPCOMING' | 'DUE_NOW' | 'TAKEN' | 'SKIPPED' | 'MISSED' | 'NOT_CONFIRMED';
export type CourseStatus = 'ACTIVE' | 'PAUSED' | 'DISCONTINUED' | 'COMPLETED' | 'INACTIVE';

export interface VersionFacts {
  id: string;
  version: number;
  timesOfDay: string[];
  /** ISO weekdays, 1 Monday .. 7 Sunday. Empty means every day. */
  daysOfWeek: number[];
  startDate: string;
  endDate: string | null;
  asNeeded: boolean;
  /** "Every few days": a dose day every N days counted from startDate. Null means every day or the chosen weekdays. */
  intervalDays?: number | null;
  /** "Every few hours": N, with the first and last time. `timesOfDay` holds the expanded times; "24:00" is midnight ending the day. */
  intervalHours?: number | null;
  intervalFrom?: string | null;
  intervalTo?: string | null;
  timeZone: string;
  effectiveFrom: Date | null;
  effectiveUntil: Date | null;
  /** The person's reminder switch for this version (stored only; delivery is Phase 8). */
  remindersOn?: boolean;
  /** Phase 8 D6: every few hours, remind at every dose or only the first of the day. */
  everyHoursReminder?: 'every_dose' | 'first_dose';
  /** Phase 8 D14: an amount as typed for some of the times, keyed by time. Absent or empty means the course's amountPerDose applies. */
  timeAmounts?: Record<string, string>;
}

/** Reads the stored per-time amounts defensively: only string values are kept, exactly as stored (never parsed or converted). */
export function readTimeAmounts(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return out;
}

export interface Slot {
  /** The date in the schedule's own zone. */
  date: string;
  /** Wall-clock time in the schedule's zone, HH:mm. */
  time: string;
  at: Date;
  /** T5-04: the zone the date and time are in. With them it names the dose: 08:00 in London is not 08:00 in Kolkata. */
  timeZone: string;
  versionId: string;
  /** The amount typed for this time on its schedule version, or null (then the course's amountPerDose applies). */
  amount: string | null;
}

export interface EntryFacts {
  id: string;
  status: 'taken' | 'skipped' | 'missed';
  actualAt: Date | null;
  skipReason: string | null;
}

/** A stretch the account was deactivated or waiting for deletion (Phase 10 D5). `end` is null while it is still open. */
export interface PauseSpan {
  start: Date;
  end: Date | null;
}

/** True when the instant falls inside a pause: from its start up to, not including, its end. */
export function inPause(at: Date, pauses: readonly PauseSpan[]): boolean {
  return pauses.some((p) => at >= p.start && (p.end === null || at < p.end));
}

export const slotKey = (date: string, time: string, timeZone: string | null = null): string => `${date}|${time}|${timeZone ?? ''}`;

/** The entry of a slot: the one made in the slot's own zone, else one with no zone recorded (made before T5-04 was fixed). */
export function entryForSlot<T>(byKey: ReadonlyMap<string, T>, prefix: string, slot: Pick<Slot, 'date' | 'time' | 'timeZone'>): T | undefined {
  return byKey.get(`${prefix}|${slotKey(slot.date, slot.time, slot.timeZone)}`) ?? byKey.get(`${prefix}|${slotKey(slot.date, slot.time)}`);
}

/** Every scheduled dose whose schedule date is in [fromDate, toDate], in time order. */
export function slotsBetween(versions: readonly VersionFacts[], fromDate: string, toDate: string, pauses: readonly PauseSpan[] = []): Slot[] {
  const ordered = [...versions].sort((a, b) => a.version - b.version);
  const out: Slot[] = [];
  ordered.forEach((v, i) => {
    if (v.asNeeded) return;
    const next = ordered[i + 1];
    const first = fromDate > v.startDate ? fromDate : v.startDate;
    const last = v.endDate !== null && v.endDate < toDate ? v.endDate : toDate;
    for (let date = first; date <= last; date = addDays(date, 1)) {
      if (v.daysOfWeek.length > 0 && !v.daysOfWeek.includes(isoWeekday(date))) continue;
      if (v.intervalDays && daysBetween(v.startDate, date) % v.intervalDays !== 0) continue;
      for (const time of v.timesOfDay) {
        const at = zonedToInstant(date, time, v.timeZone);
        if (v.effectiveFrom && at < v.effectiveFrom) continue;
        if (v.effectiveUntil && at >= v.effectiveUntil) continue;
        // A later version takes over from its own start; earlier doses keep the times they had.
        if (next?.effectiveFrom && at >= next.effectiveFrom) continue;
        // Phase 10 D5 (rules 14 and 15): a pause makes no dose, so nothing in it can be Upcoming, Not confirmed or Missed.
        if (inPause(at, pauses)) continue;
        out.push({ date, time, at, timeZone: v.timeZone, versionId: v.id, amount: v.timeAmounts?.[time] ?? null });
      }
    }
  });
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** The latest version by number: what the course is set to now. */
export function latestVersion(versions: readonly VersionFacts[]): VersionFacts | undefined {
  return versions.reduce<VersionFacts | undefined>((best, v) => (!best || v.version > best.version ? v : best), undefined);
}

/**
 * The status the person sees. A course with an end date becomes Completed the day after it, worked out on read
 * (D4): no job runs and nothing is sent. Paused never changes by itself.
 */
export function effectiveStatus(stored: CourseStatus, versions: readonly VersionFacts[], now: Date): CourseStatus {
  if (stored !== 'ACTIVE') return stored;
  const v = latestVersion(versions);
  if (v && !v.asNeeded && v.endDate !== null && localDate(now, v.timeZone) > v.endDate) return 'COMPLETED';
  return 'ACTIVE';
}

/** Due now lasts 2 hours from the scheduled time, or until the same medicine's next dose if that is sooner (D2). */
export function dueNowEnd(slot: Slot, nextSlot: Slot | undefined): Date {
  const end = slot.at.getTime() + DUE_NOW_WINDOW_MS;
  return new Date(nextSlot ? Math.min(end, nextSlot.at.getTime()) : end);
}

export function doseStatus(slot: Slot, nextSlot: Slot | undefined, entry: EntryFacts | undefined, now: Date): DoseStatus {
  if (entry) return entry.status === 'taken' ? 'TAKEN' : entry.status === 'skipped' ? 'SKIPPED' : 'MISSED';
  if (now < slot.at) return 'UPCOMING';
  if (now < dueNowEnd(slot, nextSlot)) return 'DUE_NOW';
  return 'NOT_CONFIRMED';
}

/** The first dose after `now`, looking up to a year ahead. Null for as-needed courses and ended schedules. */
export function nextDoseAfter(versions: readonly VersionFacts[], now: Date, pauses: readonly PauseSpan[] = []): Slot | null {
  const v = latestVersion(versions);
  if (!v || v.asNeeded) return null;
  // T1-20: a course that starts far ahead is searched from its start date, not from today.
  const yesterday = addDays(localDate(now, v.timeZone), -1);
  const from = v.startDate > yesterday ? v.startDate : yesterday;
  const horizon = addDays(from, 400);
  const last = v.endDate !== null && v.endDate < horizon ? v.endDate : horizon;
  // Walk in short windows so a long course does not build a long list.
  for (let start = from; start <= last; start = addDays(start, 30)) {
    const end = addDays(start, 29) < last ? addDays(start, 29) : last;
    const hit = slotsBetween(versions, start, end, pauses).find((s) => s.at > now);
    if (hit) return hit;
  }
  return null;
}

/** The calendar day a dose belongs to in `timeZone`. A "24:00" dose ends the day it is scheduled on. */
export function doseDay(slot: Slot, timeZone: string): string {
  return localDate(slot.time === '24:00' ? new Date(slot.at.getTime() - 60_000) : slot.at, timeZone);
}

export type DayGroup = 'morning' | 'afternoon' | 'evening';

/** Morning is before 12:00, afternoon 12:00 to 16:59, evening from 17:00, by the wall clock in the patient's zone. */
export function groupOf(at: Date, timeZone: string, time?: string): DayGroup {
  if (time === '24:00') return 'evening';
  const hour = Number(localTime(at, timeZone).slice(0, 2));
  return hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
}
