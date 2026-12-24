/**
 * Round-2 re-test regressions: a blurred medical bill (T05-01) and a stop line inside a list of medicines (R2-N1).
 * Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { medicineStopLine, parseChange } from '../src/modules/reconcile/rules.js';
import { computeVerification } from '../src/modules/records/review-rules.js';
import { normalizeExtraction, reparseReadingOutput } from '../src/modules/ai-extraction/reading-output.js';
import { extractionPrompt } from '../src/modules/ai-extraction/gemini-provider.js';
import type { DocumentType } from '../src/modules/ai-extraction/document-types.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const f = (text: string) => ({ text });
const medRow = (line: string, fields: Record<string, unknown>) => ({ group: 'medicines', kind: 'medicine', page: 1, line, fields });

const reparse = (type: DocumentType, out: ReturnType<typeof normalizeExtraction>) =>
  reparseReadingOutput({ suggestedType: type, typeUncertain: false, segments: null, extractedType: type, contentRead: true, ...out }, 1);

describe('T05-01: a blurred bill never says it has no lines or amounts', () => {
  const details = { group: 'details', kind: 'details', fields: { providerName: f('Test Clinic') } };

  it('does not trust a bare "none" for lines or amounts, also when the API checks the worker result again', () => {
    const out = normalizeExtraction('medical_bill', { sections: { lines: 'none', amounts: 'none' }, items: [details] }, 1);
    expect(out.sections).toMatchObject({ lines: 'unreadable', amounts: 'unreadable' });
    expect(reparse('medical_bill', out).sections).toMatchObject({ lines: 'unreadable', amounts: 'unreadable' });
  });

  it('gives "none" for lines only when the page itself says there are no items', () => {
    const out = normalizeExtraction('medical_bill', { sections: { lines: 'none' }, items: [details, { group: 'lines', kind: 'line', line: 'No items', fields: { description: f('No items') } }] }, 1);
    expect(out.sections).toMatchObject({ lines: 'none', amounts: 'unreadable' });
    expect(out.items.filter((i) => i.group === 'lines')).toEqual([]);
    expect(reparse('medical_bill', out).sections.lines).toBe('none');
  });

  it('tells the model so', () => {
    expect(extractionPrompt({ pages: [], pageCount: 1 } as never, 'medical_bill')).toContain('never say "none" because you see no rows');
  });
});

describe('R2-N1: a stop or hold line among the medicines', () => {
  const lines = [
    ['- Stop Testmed C', { medicineName: f('Testmed C'), instructions: f('Stop') }],
    ['Stop: Testmed C', { medicineName: f('Stop: Testmed C') }],
    ['2) Hold Testmed C', { medicineName: f('Testmed C'), instructions: f('Hold') }],
    ['Testmed C - STOP', { medicineName: f('Testmed C') }],
  ] as const;
  const homes = [['prescription', 'diagnoses_notes', 'note'], ['consultation', 'notes', 'advice'], ['hospitalization', 'medicine_changes', 'medicine_change']] as const;

  it.each(lines)('"%s" is read as an instruction, never as a medicine', (line, fields) => {
    for (const [type, group, kind] of homes) {
      const out = normalizeExtraction(type, { items: [medRow('Testmed C 500 mg', { medicineName: f('Testmed C') }), medRow(line, fields)] }, 1);
      expect(out.items.filter((i) => i.group === 'medicines')).toHaveLength(1);
      const moved = out.items.find((i) => i.group === group && i.kind === kind)!;
      expect(moved.fields[0]!.asWritten).toBe(line);
      expect(parseChange(moved.fields[0]!.asWritten)?.medicine).toBe('Testmed C');
      expect(reparse(type, out).items).toEqual(out.items);
    }
  });

  it('keeps ordinary medicine lines, and a line that also says to take something', () => {
    for (const [line, instructions] of [
      ['Testmed C 500 mg, stop after 5 days', 'Stop after 5 days'],
      ['Testmed C 500 mg, stop if rash', 'Stop if rash'],
      ['Testmed C 500 mg, do not stop', 'Do not stop'],
    ] as const) {
      expect(medicineStopLine('Testmed C', instructions, line)).toBeNull();
    }
    expect(medicineStopLine('Testmed C', null, 'Stop Testmed C 5 mg, start Testmed C 10 mg')).toMatchObject({ mixed: true });
  });

  it('a note that says stop has to be checked before the record is Verified', () => {
    const note = { group: 'diagnoses_notes', kind: 'note', state: 'needs_check', fields: [{ key: 'text', readValue: 'Stop Testmed C', userValue: null, source: 'read' as const, unclear: false }] };
    expect(computeVerification('prescription', [note] as never, {}).progress.total).toBe(computeVerification('prescription', [], {}).progress.total + 1);
  });
});

describe('R2-N1: reconcile', () => {
  useDb();
  let app: Express;
  let a: TestPatient;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    app = createApp({ storageProvider: new MemoryStorageProvider(), readingAutoStart: false });
  });

  type Spec = { group: string; kind: string; state?: string; fields: Record<string, string> };
  async function seed(items: Spec[]): Promise<string> {
    const recordId = crypto.randomUUID();
    const readingId = crypto.randomUUID();
    const pid = a.patientProfileId;
    await sys(async () => {
      const prisma = getPrismaClient();
      await prisma.healthRecord.create({ data: { id: recordId, patientProfileId: pid, documentType: 'prescription', typeConfirmedAt: new Date(), savedAt: new Date(), documentDate: new Date('2026-12-01T00:00:00Z') } });
      await prisma.recordReading.create({ data: { id: readingId, recordId, patientProfileId: pid, requestedByUserId: a.userId, status: 'read', extractedType: 'prescription', contentRead: true, completedAt: new Date() } });
      for (const [position, it] of items.entries()) {
        await prisma.recordReadingItem.create({
          data: {
            readingId, recordId, patientProfileId: pid, groupKey: it.group, kind: it.kind, position, sourcePage: 1, state: it.state ?? 'confirmed',
            fields: { create: Object.entries(it.fields).map(([key, value], i) => ({ recordId, patientProfileId: pid, key, position: i, asWritten: value, readValue: value, source: 'read' })) },
          },
        });
      }
    });
    return recordId;
  }
  const reconcileOf = async (recordId: string) => {
    const res = await request(app).get(`${API}/records/${recordId}/reconcile`).set('Authorization', a.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };

  const taking: Spec = { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed C', strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day' } };

  it.each([
    ['moved to the notes by the reading', { group: 'diagnoses_notes', kind: 'note', fields: { text: '- Stop Testmed C' } }],
    ['still a medicine item from an older reading', { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed C', instructions: 'Stop' } }],
  ])('a stop line %s gives one stop change, flags the other line and offers no Track', async (_label, stop) => {
    const data = await reconcileOf(await seed([taking, stop]));
    expect(data.medicines).toHaveLength(1);
    expect(data.notReady).toEqual([]);
    expect(data.changes).toHaveLength(1);
    expect(data.changes[0]).toMatchObject({ action: 'stop', medicineAsWritten: 'Testmed C' });
    expect(data.changes[0].allowedDecisions).not.toContain('track');
    expect(data.medicines[0].labels.map((l: { code: string }) => l.code)).toContain('instructions_disagree');
    expect(data.medicines[0].allowedDecisions).toEqual(['record_only', 'decide_later']);
  });

  it('an unchecked stop line makes no card, but still holds back Track on the same medicine', async () => {
    const data = await reconcileOf(await seed([taking, { group: 'diagnoses_notes', kind: 'note', state: 'needs_check', fields: { text: 'Stop: Testmed C' } }]));
    expect(data.changes).toEqual([]);
    expect(data.medicines[0].allowedDecisions).not.toContain('track');
  });
});
