/**
 * Save without reading, the "needs checking" list, and the rule 13 safety net. Uses the fake reading provider;
 * synthetic data only ("Asha Test", "Testmed A 500 mg").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { normalizeExtraction, reparseReadingOutput } from '../src/modules/ai-extraction/reading-output.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';

describe('save without reading', () => {
  useDb();
  let app: Express;
  let provider: MockReadingProvider;
  let storage: MemoryStorageProvider;
  let a: TestPatient;
  let b: TestPatient;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    provider = new MockReadingProvider();
    storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage, readingProvider: provider });
  });

  const idle = () => (app.locals.readingService as { idle(): Promise<void> }).idle();
  const get = (p: TestPatient, url: string) => request(app).get(`${API}${url}`).set({ Authorization: p.token });
  const post = (p: TestPatient, url: string, body: object = {}) => request(app).post(`${API}${url}`).set({ Authorization: p.token }).send(body);

  async function upload(p: TestPatient, pages = 1): Promise<string> {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage([400, 600]).drawText(`Testmed page ${i + 1}`);
    const bytes = Buffer.from(await pdf.save());
    const intent = await post(p, '/documents/upload-intent', { filename: 'rx.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, p.patientProfileId, bytes, 'application/pdf');
    const confirm = await post(p, '/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    expect(confirm.status).toBe(201);
    return confirm.body.data.id;
  }
  async function newRecord(p: TestPatient, body: object = {}, pages = 1): Promise<string> {
    const res = await post(p, '/records', { documentIds: [await upload(p, pages)], ...body });
    expect(res.status).toBe(201);
    await idle();
    return res.body.data.id;
  }
  const readings = (recordId: string) => sys(() => getPrismaClient().recordReading.findMany({ where: { recordId } }));
  const audits = (recordId: string) => sys(() => getPrismaClient().auditEvent.findMany({ where: { resourceId: recordId } }));
  const pending = async (p: TestPatient) => (await get(p, '/records?pending=true')).body.data.map((r: any) => r.id).sort();

  it('read: false creates no reading, calls no provider and leaves the record not_read', async () => {
    const id = await newRecord(a, { read: false });
    expect(provider.calls).toEqual([]);
    expect(await readings(id)).toEqual([]);
    expect((await get(a, `/records/${id}`)).body.data.readingStatus).toBe('not_read');
    expect((await get(a, `/records/${id}/reading`)).body.data).toBeNull();
    const actions = (await audits(id)).map((r) => r.action).sort();
    expect(actions).toEqual(['HEALTH_RECORD_CREATED', 'HEALTH_RECORD_READING_DECLINED']);
  });

  it('read defaults to true and must be a boolean', async () => {
    const id = await newRecord(a);
    expect(provider.calls.map((c) => c.op)).toEqual(['classify', 'extract']);
    expect((await get(a, `/records/${id}`)).body.data.readingStatus).toBe('read');
    expect((await post(a, '/records', { documentIds: [await upload(a)], read: 'false' })).status).toBe(400);
  });

  it('confirming a type on an unread record sends nothing to the provider, and it can still be saved', async () => {
    const id = await newRecord(a, { read: false });
    const typed = await post(a, `/records/${id}/type`, { type: 'prescription' });
    expect(typed.status).toBe(200);
    await idle();
    expect(typed.body.data).toMatchObject({ readingStatus: 'failed' });
    expect(typed.body.data.failureCode).toBeUndefined();
    await post(a, `/records/${id}/type`, { type: 'laboratory_report' });
    expect((await post(a, `/records/${id}/save`)).body.data.saved).toBe(true);
    await idle();
    expect(provider.calls).toEqual([]);
    expect((await audits(id)).map((r) => r.action)).not.toContain('HEALTH_RECORD_READING_QUEUED');
  });

  it('splitting an unread record keeps the parts unread', async () => {
    const id = await newRecord(a, { read: false }, 2);
    const split = await post(a, `/records/${id}/split`, { segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 2, toPage: 2, type: 'medical_bill' }] });
    expect(split.status).toBe(201);
    await idle();
    for (const r of split.body.data.records) await post(a, `/records/${r.id}/type`, { type: 'laboratory_report' });
    await idle();
    expect(provider.calls).toEqual([]);
  });

  it('"Read this document" (POST /records/:id/read) reads it when the person asks, and only for them', async () => {
    const id = await newRecord(a, { read: false });
    expect((await post(b, `/records/${id}/read`)).status).toBe(404);
    expect(provider.calls).toEqual([]);
    expect((await post(a, `/records/${id}/read`)).status).toBe(202);
    await idle();
    expect(provider.calls.map((c) => c.op)).toEqual(['classify', 'extract']);
    expect((await get(a, `/records/${id}`)).body.data.readingStatus).toBe('read');
  });

  it('"Read this document" also works after a type was confirmed, and later type changes read again', async () => {
    const id = await newRecord(a, { read: false });
    await post(a, `/records/${id}/type`, { type: 'prescription' });
    expect((await post(a, `/records/${id}/read`)).status).toBe(202);
    await idle();
    await post(a, `/records/${id}/type`, { type: 'laboratory_report' });
    await idle();
    expect(provider.calls).toMatchObject([{ op: 'extract', type: 'prescription' }, { op: 'extract', type: 'laboratory_report' }]);
  });

  it('queue mode dispatches no job for read: false', async () => {
    const dispatched: unknown[] = [];
    app = createApp({ storageProvider: storage, readingProvider: provider, readingDispatcher: { dispatch: async (m) => void dispatched.push(m) } });
    const id = await newRecord(a, { read: false });
    await post(a, `/records/${id}/type`, { type: 'prescription' });
    await idle();
    expect(dispatched).toEqual([]);
    await newRecord(a);
    expect(dispatched).toHaveLength(1);
  });

  it('?pending=true includes finished readings never saved, and leaves out unread ones', async () => {
    const unsaved = await newRecord(a);
    await newRecord(a, { read: false });
    const saved = await newRecord(a);
    await post(a, `/records/${saved}/type`, { type: 'prescription' });
    expect((await post(a, `/records/${saved}/save`, { nameDecision: 'mine', duplicate: { choice: 'different' } })).body.data.saved).toBe(true);
    await newRecord(b);
    expect(await pending(a)).toEqual([unsaved, saved].sort());
    // Paging keeps the filter.
    const first = await get(a, '/records?pending=true&limit=1');
    const second = await get(a, `/records?pending=true&limit=1&cursor=${first.body.nextCursor}`);
    expect([first.body.data[0].id, second.body.data[0].id].sort()).toEqual([unsaved, saved].sort());
    expect(second.body.nextCursor).toBeNull();
    await request(app).delete(`${API}/records/${unsaved}`).set({ Authorization: a.token });
    expect(await pending(a)).toEqual([saved]);
  });
});

describe('rule 13 safety net: doubtful medicine values are flagged, never changed', () => {
  const rx = (fields: Record<string, unknown>, line = 'Tab Testmed A') =>
    normalizeExtraction('prescription', { items: [{ group: 'medicines', kind: 'medicine', line, fields: { medicineName: { text: 'Testmed A' }, ...fields } }] }, 1);
  const field = (out: ReturnType<typeof rx>, key: string) => out.items.find((i) => i.group === 'medicines')!.fields.find((f) => f.key === key)!;

  it.each([
    ['a value with a digit the text does not have', { text: '6?5 mg', value: '675 mg' }, 'Tab Testmed A', '6?5 mg'],
    ['a value whose number differs from the text', { text: '500 mg', value: '560 mg' }, 'Tab Testmed A', '500 mg'],
    ['a question mark in the text', { text: '6?5 mg' }, 'Tab Testmed A', '6?5 mg'],
    ['an illegible marker in the text', { text: '5 [illegible]' }, 'Tab Testmed A', '5 [illegible]'],
    ['a marked line that does not have the number', { text: '675 mg' }, 'Tab Testmed A 6?5 mg', '675 mg'],
  ])('flags %s', (_name, strength, line, kept) => {
    const f = field(rx({ strength }, line), 'strength');
    expect(f).toMatchObject({ unclear: true, asWritten: kept, readValue: kept });
  });

  it.each([
    [{ text: '500 mg' }, 'Tab Testmed A 500 mg 1-0-1'],
    [{ text: '500 mg', value: '500' }, 'Tab Testmed A 500 mg'],
    [{ text: '1,000 mg', value: '1000 mg' }, 'Tab Testmed A 1,000 mg'],
    [{ text: '500 mg' }, 'Tab Testmed A 500 mg ? days'],
  ])('leaves a clear value alone (%o)', (strength, line) => {
    expect(field(rx({ strength }, line), 'strength').unclear).toBe(false);
  });

  it('keeps the flag through the second check the API runs on a worker result', () => {
    const out = rx({ strength: { text: '500 mg', value: '560 mg' } });
    const again = reparseReadingOutput(
      { suggestedType: 'prescription', typeUncertain: false, segments: null, extractedType: 'prescription', contentRead: true, ...out },
      1,
    );
    expect(field(again, 'strength')).toMatchObject({ unclear: true, readValue: '500 mg' });
  });
});
