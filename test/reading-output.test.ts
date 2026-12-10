/**
 * Plan v2 Phase 5 D5: what the reading may and may not do with a model's raw output. Every rule here is a
 * clinical or safety rule, so each has a regression test. Pure: no database, no model.
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeExtraction, normalizeClassification, normalizeSegments, reparseReadingOutput, emptyDetailsItem,
} from '../src/modules/ai-extraction/reading-output.js';
import { runReading } from '../src/modules/ai-extraction/pipeline.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION } from '../src/modules/ai-extraction/mock-provider.js';
import { DOCUMENT_TYPES, validIsoDate } from '../src/modules/ai-extraction/document-types.js';

const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });
const rx = (items: unknown[], sections: Record<string, string> = {}) => ({ sections, items });
const med = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  group: 'medicines', kind: 'medicine', page: 1, box: [10, 10, 50, 900], line: 'line', fields, ...extra,
});
const field = (items: ReturnType<typeof normalizeExtraction>['items'], group: string, key: string) =>
  items.filter((i) => i.group === group).map((i) => i.fields.find((x) => x.key === key));

describe('D5 B4: no placeholder medicine rows', () => {
  it('drops a medicine with no name, and one named by a placeholder', () => {
    const { items } = normalizeExtraction('prescription', rx([
      med({ strength: f('500 mg') }),
      med({ medicineName: f('Unidentified medicine') }),
      med({ medicineName: f('Unreadable drug name') }),
      med({ medicineName: f('?') }),
      med({ medicineName: f('Testmed A'), strength: f('500 mg') }),
    ]), 1);
    expect(items.filter((i) => i.group === 'medicines')).toHaveLength(1);
    expect(field(items, 'medicines', 'medicineName')[0]?.asWritten).toBe('Testmed A');
  });
});

describe('RX-MAT-17: unreadable medicines are not "none"', () => {
  it('a prescription with no medicine rows and no explicit "none" has an unreadable medicines section', () => {
    const { sections } = normalizeExtraction('prescription', rx([med({ medicineName: f('Unidentified medicine') })]), 1);
    expect(sections.medicines).toBe('unreadable');
  });
  it('only an explicit "none" gives none; found when rows exist', () => {
    expect(normalizeExtraction('prescription', rx([], { medicines: 'none' }), 1).sections.medicines).toBe('none');
    expect(normalizeExtraction('prescription', rx([], { medicines: 'maybe' }), 1).sections.medicines).toBe('unreadable');
    expect(normalizeExtraction('prescription', rx([med({ medicineName: f('Testmed A') })], { medicines: 'none' }), 1).sections.medicines).toBe('found');
  });
  it('the same holds for lab results and vaccine doses', () => {
    expect(normalizeExtraction('laboratory_report', rx([]), 1).sections.results).toBe('unreadable');
    expect(normalizeExtraction('vaccination', rx([]), 1).sections.doses).toBe('unreadable');
  });
});

describe('D5: no guessing, expansion or conversion', () => {
  it('keeps dose patterns, abbreviations and units exactly as written', () => {
    const { items } = normalizeExtraction('prescription', rx([med({
      medicineName: f('Tab Testmed A'), frequency: f('1-0-1'), timing: f('HS'), duration: f('x 5/7'), strength: f('0.5 G'),
    })]), 1);
    const m = items.find((i) => i.group === 'medicines')!;
    const get = (k: string) => m.fields.find((x) => x.key === k)!;
    expect(get('frequency').asWritten).toBe('1-0-1');
    expect(get('frequency').readValue).toBe('1-0-1');
    expect(get('timing').asWritten).toBe('HS');
    expect(get('duration').asWritten).toBe('x 5/7');
    expect(get('strength').readValue).toBe('0.5 G');
  });
  it('a missing value stays missing (never filled in)', () => {
    const { items } = normalizeExtraction('prescription', rx([med({ medicineName: f('Testmed A') })]), 1);
    const m = items.find((i) => i.group === 'medicines')!;
    for (const k of ['strength', 'frequency', 'duration', 'timing']) {
      const fld = m.fields.find((x) => x.key === k);
      if (fld) expect(fld).toMatchObject({ asWritten: null, readValue: null });
    }
  });
  it('drops fields and kinds that are not part of the type, and never carries a confidence', () => {
    const { items } = normalizeExtraction('prescription', rx([
      med({ medicineName: f('Testmed A'), isActive: f('true'), confidence: 0.99, diagnosis: f('made up') }, { confidence: 0.9 }),
      { group: 'bogus', kind: 'bogus', fields: { a: f('x') } },
    ]), 1);
    expect(items.find((i) => i.group === 'bogus')).toBeUndefined();
    const text = JSON.stringify(items);
    expect(text).not.toMatch(/confidence|isActive|made up/i);
  });
  it('flags a value the model marked unclear instead of resolving it', () => {
    const { items } = normalizeExtraction('prescription', rx([med({ medicineName: f('Testmed A'), strength: f('5 ?', { unclear: true }) })]), 1);
    const s = items.find((i) => i.group === 'medicines')!.fields.find((x) => x.key === 'strength')!;
    expect(s).toMatchObject({ asWritten: '5 ?', unclear: true });
  });
});

describe('D5 B3: an unknown date stays unknown', () => {
  const dateOf = (text: unknown) => {
    const { items } = normalizeExtraction('prescription', rx([
      { group: 'details', kind: 'details', fields: { documentDate: text } },
    ]), 1);
    return items.find((i) => i.group === 'details')!.fields.find((x) => x.key === 'documentDate')!;
  };
  it('never becomes today or the upload date when absent', () => {
    expect(dateOf(undefined)).toMatchObject({ asWritten: null, readValue: null });
  });
  it('an impossible or partial date keeps the wording, has no ISO value and is flagged unclear', () => {
    for (const t of ['31 Feb 2026', 'sometime last week', '12/13/2026x']) {
      expect(dateOf(f(t))).toMatchObject({ asWritten: t, readValue: null, unclear: true });
    }
  });
  it('accepts a real full date as given', () => {
    expect(dateOf(f('12 Oct 2026', { value: '2026-10-12' }))).toMatchObject({ asWritten: '12 Oct 2026', readValue: '2026-10-12', unclear: false });
  });
  it('validIsoDate rejects calendar-impossible dates', () => {
    expect(validIsoDate('2026-02-30')).toBeNull();
    expect(validIsoDate('2026-10-12')).toBe('2026-10-12');
  });
});

describe('privacy: government ids and payment details are never extracted', () => {
  it('drops an Aadhaar-style number from a vaccination card, keeps the dose', () => {
    const { items } = normalizeExtraction('vaccination', rx([
      { group: 'doses', kind: 'dose', fields: { vaccineName: f('Testvax'), doseNumber: f('1'), batchNumber: f('1234 5678 9012') } },
    ]), 1);
    expect(JSON.stringify(items)).not.toContain('1234 5678 9012');
  });
});

describe('crops and pages (D11)', () => {
  it('keeps a valid box, drops an inverted, out-of-range or malformed one', () => {
    const boxes = [[10, 10, 50, 900], [50, 10, 10, 900], [0, 0, 2000, 10], [1, 2, 3], 'x', null];
    const out = boxes.map((box) => normalizeExtraction('prescription', rx([med({ medicineName: f('Testmed A') }, { box })]), 1).items.find((i) => i.group === 'medicines')!.crop);
    expect(out).toEqual([[10, 10, 50, 900], null, null, null, null, null]);
  });
  it('drops a page number outside the file', () => {
    const { items } = normalizeExtraction('prescription', rx([med({ medicineName: f('Testmed A') }, { page: 9 })]), 2);
    expect(items.find((i) => i.group === 'medicines')!.sourcePage).toBeNull();
  });
});

describe('classification', () => {
  it('unknown or missing is "can\'t tell", never a guess', () => {
    for (const raw of [{ type: 'unknown' }, {}, null, 'x', { type: 'invented_type' }]) {
      expect(normalizeClassification(raw, 1)).toEqual({ suggestedType: null, typeUncertain: true, segments: null });
    }
  });
  it('accepts each of the nine types', () => {
    expect(DOCUMENT_TYPES).toHaveLength(9);
    for (const t of DOCUMENT_TYPES) expect(normalizeClassification({ type: t }, 1).suggestedType).toBe(t);
  });
  it('mixed files need contiguous segments covering every page, in order', () => {
    const seg = (a: number, b: number, type: string) => ({ fromPage: a, toPage: b, type });
    expect(normalizeSegments([seg(1, 2, 'prescription'), seg(3, 3, 'medical_bill')], 3)).toHaveLength(2);
    expect(normalizeSegments([seg(1, 1, 'prescription'), seg(3, 3, 'medical_bill')], 3)).toBeNull();
    expect(normalizeSegments([seg(1, 2, 'prescription')], 3)).toBeNull();
    expect(normalizeSegments([seg(1, 2, 'nope')], 2)).toBeNull();
    expect(normalizeClassification({ type: 'prescription', segments: [seg(1, 1, 'prescription'), seg(2, 2, 'medical_bill')] }, 2).segments).toHaveLength(2);
  });
});

describe('pipeline', () => {
  const input = { pages: [{ mimeType: 'image/png', data: Buffer.from('x') }], pageCount: 1 };

  it('classifies then reads for the type; the synthetic prescription reads as a draft', async () => {
    const p = new MockReadingProvider();
    const out = await runReading(p, input, null);
    expect(out).toMatchObject({ suggestedType: 'prescription', extractedType: 'prescription', contentRead: true });
    expect(p.calls.map((c) => c.op)).toEqual(['classify', 'extract']);
    expect(out.items.length).toBeGreaterThan(1);
  });
  it('a confirmed type skips classification', async () => {
    const p = new MockReadingProvider();
    await runReading(p, input, 'laboratory_report');
    expect(p.calls.map((c) => c.op)).toEqual(['extract']);
  });
  it('"can\'t tell" and mixed files read nothing', async () => {
    const unsure = new MockReadingProvider({ classification: { type: 'unknown' } });
    expect(await runReading(unsure, input, null)).toMatchObject({ typeUncertain: true, contentRead: false, items: [] });
    expect(unsure.calls.map((c) => c.op)).toEqual(['classify']);
    const mixed = new MockReadingProvider({ classification: { segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 2, toPage: 2, type: 'medical_bill' }] } });
    const out = await runReading(mixed, { ...input, pageCount: 2 }, null);
    expect(out.segments).toHaveLength(2);
    expect(out.items).toEqual([]);
    expect(mixed.calls.map((c) => c.op)).toEqual(['classify']);
  });
  it('genetic is classified only: the pages are never sent for content reading', async () => {
    const p = new MockReadingProvider({ classification: { type: 'genetic_report' } });
    const out = await runReading(p, input, null);
    expect(out).toMatchObject({ extractedType: 'genetic_report', contentRead: false });
    expect(p.calls.map((c) => c.op)).toEqual(['classify']);
    expect(out.items).toHaveLength(1);
    expect(out.items[0].fields.every((x) => x.asWritten === null)).toBe(true);
    // Even when the person confirmed the type directly.
    const q = new MockReadingProvider();
    expect((await runReading(q, input, 'genetic_report')).contentRead).toBe(false);
    expect(q.calls).toEqual([]);
  });
  it('a provider failure surfaces (the caller records a fixed failure code, never the message)', async () => {
    await expect(runReading(new MockReadingProvider({ failWith: 'boom Asha Test' }), input, null)).rejects.toThrow();
  });
});

describe('worker payload re-check', () => {
  it('is idempotent over its own output', async () => {
    const out = await runReading(new MockReadingProvider(), { pages: [{ mimeType: 'image/png', data: Buffer.from('x') }], pageCount: 1 }, null);
    expect(reparseReadingOutput(out, 1)).toEqual(out);
  });
  it('rejects a malformed payload and re-applies the rules to a tampered one', async () => {
    expect(() => reparseReadingOutput({ nope: true }, 1)).toThrow();
    const out = await runReading(new MockReadingProvider(), { pages: [{ mimeType: 'image/png', data: Buffer.from('x') }], pageCount: 1 }, null);
    const tampered = JSON.parse(JSON.stringify(out));
    const m = tampered.items.find((i: any) => i.kind === 'medicine');
    m.fields.find((x: any) => x.key === 'medicineName').asWritten = 'Unidentified medicine';
    m.fields.find((x: any) => x.key === 'medicineName').readValue = 'Unidentified medicine';
    const again = reparseReadingOutput(tampered, 1);
    expect(JSON.stringify(again.items)).not.toContain('Unidentified medicine');
  });
  it('an empty details card exists for every type', () => {
    for (const t of DOCUMENT_TYPES) expect(emptyDetailsItem(t).group).toBe('details');
  });
  it('the synthetic fixtures use only synthetic names', () => {
    expect(JSON.stringify(SYNTHETIC_PRESCRIPTION)).toMatch(/Asha Test/);
  });
});
