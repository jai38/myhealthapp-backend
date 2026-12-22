/**
 * T5-06, T5-07, T5-08, T5-15, T5-16: what summary.pdf and the csv tables of "Download my data" say. Each FAILS on main at 9b671c8.
 * pdfkit is replaced by a recorder so the lines can be read as text.
 */
import { describe, it, expect, vi } from 'vitest';

const lines: string[] = [];
vi.mock('pdfkit', () => {
  class FakeDoc {
    registerFont() { return this; }
    font() { return this; }
    fontSize() { return this; }
    fillColor() { return this; }
    moveDown() { return this; }
    text(t: string) { lines.push(t); return this; }
    end() { return this; }
  }
  return { default: FakeDoc };
});

import { buildSummaryPdf } from '../../src/modules/account/export/summary-pdf.js';
import { csvFiles } from '../../src/modules/account/export/builder.js';
import type { ExportData } from '../../src/modules/account/export/collect.js';

const base = (over: Record<string, unknown>): ExportData =>
  ({
    generatedAt: new Date('2026-12-22T06:00:00Z'), includeGenetic: false, excludedRestrictedCount: 0, timeZone: 'Asia/Kolkata',
    account: { fullName: 'Asha Test' }, healthProfile: null, allergies: [], courses: [], conditions: [], implants: [], emergencyContact: null,
    records: [], doses: [], measurements: [], scheduleVersions: [], ...over,
  }) as unknown as ExportData;
const summary = (over: Record<string, unknown>): string[] => {
  lines.length = 0;
  buildSummaryPdf(base(over));
  return [...lines];
};
const section = (all: string[], heading: string): string[] => {
  const heads = ['About you', 'Health details', 'Allergies', 'Current medicines', 'Past medicines', 'Conditions', 'Implants', 'Emergency contact', 'Records'];
  const from = all.indexOf(heading);
  const next = all.findIndex((l, i) => i > from && heads.includes(l));
  return all.slice(from + 1, next < 0 ? undefined : next);
};

describe('summary.pdf medicines', () => {
  it('T5-06 a stopped medicine (status DISCONTINUED) is listed under Past medicines', () => {
    const out = summary({ courses: [{ id: 'c1', nameAsWritten: 'Testmed A', strength: '500 mg', status: 'DISCONTINUED', source: 'ADDED_BY_YOU' }] });
    expect(section(out, 'Past medicines').join('\n')).toContain('Testmed A');
  });

  it('T5-07 a course whose end date has passed is not listed as "Taking"', () => {
    // Stored ACTIVE; Completed by its end date on every screen of the app (effectiveStatus).
    const out = summary({
      courses: [{ id: 'c1', nameAsWritten: 'Testmed B', status: 'ACTIVE', source: 'ADDED_BY_YOU' }],
      scheduleVersions: [{ courseId: 'c1', version: 1, timesOfDay: ['08:00'], daysOfWeek: [], startDate: new Date('2026-11-01'), endDate: new Date('2026-11-10'), asNeeded: false, timeZone: 'Asia/Kolkata', effectiveFrom: null, effectiveUntil: null }],
    });
    expect(section(out, 'Current medicines').join('\n')).not.toContain('Testmed B');
  });

  it('T5-07b a medicine that is "Prescribed, not started" (INACTIVE) or only recorded as taken is never a current medicine', () => {
    const out = summary({ courses: [{ id: 'c1', nameAsWritten: 'Testmed C', status: 'INACTIVE', source: 'PRESCRIBED' }] });
    expect(section(out, 'Current medicines').join('\n')).not.toContain('Testmed C');
  });
});

describe('summary.pdf records and allergies', () => {
  it('T5-08 a record with no confirmed document date does not show its upload date as its date (rule 13)', () => {
    const out = summary({ records: [{ id: 'r1', title: 'Clinic note', documentType: 'prescription', documentDate: null, createdAt: '2026-12-20T05:00:00.000Z', deletedAt: null, files: ['a'] }] });
    expect(section(out, 'Records').join('\n')).not.toContain('20 Dec 2026');
  });

  it('T5-15 a suspected side effect is not listed as a plain allergy: kind and how sure are shown', () => {
    const out = summary({ allergies: [{ id: 'a1', allergenAsTyped: 'Testmed A', kind: 'SIDE_EFFECT', certainty: 'SUSPECTED', certaintySet: true, deletedAt: null, reactions: [] }] });
    const text = section(out, 'Allergies').join('\n').toLowerCase();
    expect(text).toContain('side effect');
    expect(text).toContain('suspected');
  });

  it('T5-15b a suspected condition is marked as suspected', () => {
    const out = summary({ conditions: [{ id: 'k1', nameAsTyped: 'Testcondition', status: 'CURRENT', certainty: 'SUSPECTED', deletedAt: null, mergedIntoId: null }] });
    expect(section(out, 'Conditions').join('\n').toLowerCase()).toContain('suspected');
  });
});

describe('csv/doses.csv', () => {
  it('T5-16 an approximate recorded dose is not exported as an exact time (rule 13)', () => {
    const files = csvFiles(
      base({
        courses: [{ id: 'c1', nameAsWritten: 'Testmed D' }],
        doses: [{ id: 'd1', courseId: 'c1', status: 'taken', scheduledDate: null, scheduledTime: null, actualAt: null, occurredAt: new Date('2026-12-10T18:30:00.000Z'), precision: 'approximate', approximate: true, approxLabel: 'about_2_weeks_ago', rangeFrom: new Date('2026-12-05'), rangeTo: new Date('2026-12-11'), skipReason: null }],
      }),
    );
    const [header, row] = files['doses.csv']!.trim().split('\r\n');
    // Either the precision and range are columns, or no exact time is given for a dose whose time is not known.
    const hasPrecision = /precision|approx|range/.test(header!);
    expect(hasPrecision || !row!.includes('2026-12-10T18:30:00.000Z')).toBe(true);
  });
});
