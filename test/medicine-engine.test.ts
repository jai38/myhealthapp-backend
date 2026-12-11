import { describe, it, expect } from 'vitest';
import { DUE_NOW_WINDOW_MS, doseDay, doseStatus, dueNowEnd, effectiveStatus, groupOf, nextDoseAfter, slotsBetween, type EntryFacts, type VersionFacts } from '../src/modules/medicines/engine.js';
import { addDays, daysBetween, isoWeekday, localDate, localTime, zonedToInstant } from '../src/modules/medicines/time.js';
import { reactionOnRecord } from '../src/modules/medicines/service.js';

/** The pure dose rules (D2 to D4), with no database. Synthetic medicines only. */

const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);

function version(over: Partial<VersionFacts> = {}): VersionFacts {
  return {
    id: 'v1',
    version: 1,
    timesOfDay: ['08:00', '20:00'],
    daysOfWeek: [],
    startDate: '2026-12-01',
    endDate: null,
    asNeeded: false,
    timeZone: KOLKATA,
    effectiveFrom: null,
    effectiveUntil: null,
    ...over,
  };
}

describe('time zones: wall-clock times in the patient zone (D3)', () => {
  it('08:00 in Asia/Kolkata is 02:30 UTC', () => {
    expect(ist('2026-12-10', '08:00').toISOString()).toBe('2026-12-10T02:30:00.000Z');
  });

  it('Kolkata midnight is not UTC midnight: 19:00 UTC is already the next Kolkata day', () => {
    const instant = new Date('2026-12-10T19:00:00Z');
    expect(localDate(instant, 'UTC')).toBe('2026-12-10');
    expect(localDate(instant, KOLKATA)).toBe('2026-12-11');
    expect(localTime(instant, KOLKATA)).toBe('00:30');
    // One minute either side of Kolkata midnight.
    expect(localDate(new Date('2026-12-10T18:29:00Z'), KOLKATA)).toBe('2026-12-10');
    expect(localDate(new Date('2026-12-10T18:30:00Z'), KOLKATA)).toBe('2026-12-11');
  });

  it('works across a daylight-saving change', () => {
    expect(zonedToInstant('2026-07-01', '08:00', 'America/New_York').toISOString()).toBe('2026-07-01T12:00:00.000Z');
    expect(zonedToInstant('2026-12-01', '08:00', 'America/New_York').toISOString()).toBe('2026-12-01T13:00:00.000Z');
  });

  it('date helpers', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(isoWeekday('2026-12-07')).toBe(1); // Monday
    expect(isoWeekday('2026-12-13')).toBe(7); // Sunday
  });
});

describe('slots', () => {
  it('makes one dose per explicit time per day, in time order, and nothing before the start date', () => {
    const slots = slotsBetween([version({ startDate: '2026-12-10' })], '2026-12-09', '2026-12-11');
    expect(slots.map((s) => `${s.date} ${s.time}`)).toEqual(['2026-12-10 08:00', '2026-12-10 20:00', '2026-12-11 08:00', '2026-12-11 20:00']);
  });

  it('honours weekdays and the end date (the end date itself still has doses)', () => {
    const v = version({ daysOfWeek: [1, 3], startDate: '2026-12-07', endDate: '2026-12-09', timesOfDay: ['09:00'] });
    expect(slotsBetween([v], '2026-12-07', '2026-12-20').map((s) => s.date)).toEqual(['2026-12-07', '2026-12-09']);
  });

  it('an as-needed version makes no doses at all', () => {
    expect(slotsBetween([version({ asNeeded: true, timesOfDay: [] })], '2026-12-01', '2026-12-31')).toEqual([]);
  });

  it('a later version takes over from its own start and the earlier doses keep their times', () => {
    const v1 = version({ timesOfDay: ['08:00'] });
    const v2 = version({ id: 'v2', version: 2, timesOfDay: ['09:00'], effectiveFrom: ist('2026-12-10', '12:00') });
    const slots = slotsBetween([v1, v2], '2026-12-09', '2026-12-11').map((s) => `${s.date} ${s.time} ${s.versionId}`);
    expect(slots).toEqual(['2026-12-09 08:00 v1', '2026-12-10 08:00 v1', '2026-12-11 09:00 v2']);
  });

  it('a closed version (pause or stop) makes no doses from that moment', () => {
    const v = version({ timesOfDay: ['08:00'], effectiveUntil: ist('2026-12-10', '00:00') });
    expect(slotsBetween([v], '2026-12-09', '2026-12-12').map((s) => s.date)).toEqual(['2026-12-09']);
  });

  it('finds the next dose, including days ahead and a future start', () => {
    const v = version({ timesOfDay: ['08:00'], daysOfWeek: [1], startDate: '2026-12-21' });
    expect(nextDoseAfter([v], ist('2026-12-10', '09:00'))?.date).toBe('2026-12-21');
    expect(nextDoseAfter([version({ asNeeded: true, timesOfDay: [] })], new Date())).toBeNull();
    expect(nextDoseAfter([version({ endDate: '2026-12-10' })], ist('2026-12-10', '21:00'))).toBeNull();
  });
});

describe('dose status (D2, ST-01)', () => {
  const [morning, evening] = slotsBetween([version({ startDate: '2026-12-10' })], '2026-12-10', '2026-12-10') as [ReturnType<typeof slotsBetween>[number], ReturnType<typeof slotsBetween>[number]];
  const taken: EntryFacts = { id: 'e', status: 'taken', actualAt: ist('2026-12-10', '08:10'), skipReason: null };

  it('Upcoming before the time, Due now for 2 hours, then Not confirmed', () => {
    expect(doseStatus(morning, evening, undefined, ist('2026-12-10', '07:59'))).toBe('UPCOMING');
    expect(doseStatus(morning, evening, undefined, ist('2026-12-10', '08:00'))).toBe('DUE_NOW');
    expect(doseStatus(morning, evening, undefined, ist('2026-12-10', '09:59'))).toBe('DUE_NOW');
    expect(doseStatus(morning, evening, undefined, ist('2026-12-10', '10:00'))).toBe('NOT_CONFIRMED');
    expect(DUE_NOW_WINDOW_MS).toBe(2 * 60 * 60 * 1000);
  });

  it('Due now ends at the same medicine\'s next dose when that comes sooner than 2 hours', () => {
    const [first, second] = slotsBetween([version({ timesOfDay: ['08:00', '09:00'], startDate: '2026-12-10' })], '2026-12-10', '2026-12-10') as [typeof morning, typeof morning];
    expect(dueNowEnd(first, second).toISOString()).toBe(second.at.toISOString());
    expect(doseStatus(first, second, undefined, ist('2026-12-10', '08:59'))).toBe('DUE_NOW');
    expect(doseStatus(first, second, undefined, ist('2026-12-10', '09:00'))).toBe('NOT_CONFIRMED');
    expect(doseStatus(second, undefined, undefined, ist('2026-12-10', '09:00'))).toBe('DUE_NOW');
    // With no later dose, or one far away, the 2 hours rule applies.
    expect(dueNowEnd(morning, evening).toISOString()).toBe(ist('2026-12-10', '10:00').toISOString());
    expect(dueNowEnd(morning, undefined).toISOString()).toBe(ist('2026-12-10', '10:00').toISOString());
  });

  it('Taken, Skipped and Missed come only from an entry, at any time', () => {
    expect(doseStatus(morning, evening, taken, ist('2026-12-10', '07:00'))).toBe('TAKEN');
    expect(doseStatus(morning, evening, { ...taken, status: 'skipped' }, ist('2026-12-12', '07:00'))).toBe('SKIPPED');
    expect(doseStatus(morning, evening, { ...taken, status: 'missed' }, ist('2026-12-10', '08:30'))).toBe('MISSED');
  });

  it('a past dose with no entry is Not confirmed, however long ago: never Taken, never presumed Missed (rule 15)', () => {
    for (const later of ['2026-12-10T10:00', '2026-12-11T08:00', '2027-01-30T08:00']) {
      const status = doseStatus(morning, evening, undefined, new Date(`${later}:00+05:30`));
      expect(status).toBe('NOT_CONFIRMED');
      expect(status).not.toBe('TAKEN');
      expect(status).not.toBe('MISSED');
    }
  });

  it('groups by the wall clock in the patient zone', () => {
    expect(groupOf(ist('2026-12-10', '11:59'), KOLKATA)).toBe('morning');
    expect(groupOf(ist('2026-12-10', '12:00'), KOLKATA)).toBe('afternoon');
    expect(groupOf(ist('2026-12-10', '16:59'), KOLKATA)).toBe('afternoon');
    expect(groupOf(ist('2026-12-10', '17:00'), KOLKATA)).toBe('evening');
    // The same instant is a different group in another zone.
    expect(groupOf(ist('2026-12-10', '08:00'), 'UTC')).toBe('morning');
    expect(groupOf(ist('2026-12-10', '20:00'), 'UTC')).toBe('afternoon');
  });
});

describe('course status (D4)', () => {
  const ended = [version({ endDate: '2026-12-10' })];

  it('becomes Completed the day after the end date, on read', () => {
    expect(effectiveStatus('ACTIVE', ended, ist('2026-12-10', '23:59'))).toBe('ACTIVE');
    expect(effectiveStatus('ACTIVE', ended, ist('2026-12-11', '00:00'))).toBe('COMPLETED');
    expect(effectiveStatus('ACTIVE', ended, ist('2027-06-01', '09:00'))).toBe('COMPLETED');
  });

  it('is judged in the schedule\'s own zone, not UTC', () => {
    // 19:00 UTC on 10 Dec is already 11 Dec in Kolkata: the course has ended there.
    expect(effectiveStatus('ACTIVE', ended, new Date('2026-12-10T19:00:00Z'))).toBe('COMPLETED');
    expect(effectiveStatus('ACTIVE', ended, new Date('2026-12-10T18:00:00Z'))).toBe('ACTIVE');
  });

  it('a paused course stays paused whatever the date: nothing resumes it', () => {
    expect(effectiveStatus('PAUSED', ended, ist('2027-06-01', '09:00'))).toBe('PAUSED');
    expect(effectiveStatus('PAUSED', [version()], ist('2030-01-01', '09:00'))).toBe('PAUSED');
    expect(effectiveStatus('DISCONTINUED', ended, ist('2027-06-01', '09:00'))).toBe('DISCONTINUED');
  });

  it('no end date means until stopped, and as-needed never ends', () => {
    expect(effectiveStatus('ACTIVE', [version()], ist('2035-01-01', '09:00'))).toBe('ACTIVE');
    expect(effectiveStatus('ACTIVE', [version({ asNeeded: true, timesOfDay: [], endDate: null })], ist('2035-01-01', '09:00'))).toBe('ACTIVE');
  });
});

describe('Reaction on record is a plain text match, for information only (D10)', () => {
  it('matches by words, in either direction, ignoring case and punctuation', () => {
    expect(reactionOnRecord('Testmed A 500 mg', ['testmed a'])).toBe(true);
    expect(reactionOnRecord('TESTMED-A', ['Testmed A 500 mg'])).toBe(true);
  });

  it('does not match part of a word, a short text, or something unrelated', () => {
    expect(reactionOnRecord('Testmedicine', ['Testmed'])).toBe(false);
    expect(reactionOnRecord('Testmed B', ['A'])).toBe(false);
    expect(reactionOnRecord('Testmed B', ['Testmed A'])).toBe(false);
    expect(reactionOnRecord('Testmed B', [])).toBe(false);
  });
});

describe('Interval schedules (M03 every few days and every few hours)', () => {
  it('every N days counts from the start date, across month and year ends', () => {
    const v = version({ timesOfDay: ['08:00'], intervalDays: 4, startDate: '2026-12-29' });
    expect(slotsBetween([v], '2026-12-29', '2027-01-20').map((s) => s.date)).toEqual(['2026-12-29', '2027-01-02', '2027-01-06', '2027-01-10', '2027-01-14', '2027-01-18']);
    expect(daysBetween('2026-12-29', '2027-01-02')).toBe(4);
  });

  it('every N days at 00:00 and 23:59 falls on its own Kolkata day', () => {
    const v = version({ timesOfDay: ['00:00', '23:59'], intervalDays: 2, startDate: '2026-12-10' });
    const slots = slotsBetween([v], '2026-12-10', '2026-12-13');
    expect(slots.map((s) => `${s.date} ${s.time}`)).toEqual(['2026-12-10 00:00', '2026-12-10 23:59', '2026-12-12 00:00', '2026-12-12 23:59']);
    expect(localDate(slots[2]!.at, KOLKATA)).toBe('2026-12-12');
  });

  it('a 24:00 dose is midnight at the end of its date, and belongs to that date', () => {
    const v = version({ timesOfDay: ['06:00', '12:00', '18:00', '24:00'], intervalHours: 6, intervalFrom: '06:00', intervalTo: '24:00' });
    const slots = slotsBetween([v], '2026-12-10', '2026-12-10');
    expect(slots).toHaveLength(4);
    const last = slots[3]!;
    expect(last.at.toISOString()).toBe(ist('2026-12-11', '00:00').toISOString());
    expect(doseDay(last, KOLKATA)).toBe('2026-12-10');
    expect(doseDay(slots[0]!, KOLKATA)).toBe('2026-12-10');
    expect(groupOf(last.at, KOLKATA, '24:00')).toBe('evening');
  });

  it('the next dose of an every-N-days course skips the quiet days', () => {
    const v = version({ timesOfDay: ['08:00'], intervalDays: 7, startDate: '2026-12-10' });
    expect(nextDoseAfter([v], ist('2026-12-10', '09:00'))?.date).toBe('2026-12-17');
  });
});
