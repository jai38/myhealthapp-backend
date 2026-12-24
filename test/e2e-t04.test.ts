/**
 * End-to-end lane T04 regressions: records split originals, stop and hold lines, disagreeing instructions, blank pages,
 * shared planned tasks, one medicine on two lines, and the provider on a list row. Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { RenderUnavailableError, type PdfPageRenderer, type RenderOptions } from '../src/modules/records/page-render.js';
import { partStorageKey } from '../src/modules/records/part-original.js';
import { parseChange, sameMedicine } from '../src/modules/reconcile/rules.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { runReading } from '../src/modules/ai-extraction/pipeline.js';
import type { ReadingWorkMessage } from '../src/modules/ai-extraction/messages.js';
import type { ReadingInput } from '../src/modules/ai-extraction/provider.js';
import { describeFailure } from '../src/modules/ai-extraction/extraction-worker.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';

type FieldSpec = string | { value?: string | null; source?: 'read' | 'edited' | 'unable' | 'not_on_document'; unclear?: boolean };
interface ItemSpec {
  group: string;
  kind: string;
  state?: string;
  fields: Record<string, FieldSpec>;
  page?: number;
}
const med = (name: string, f: Record<string, FieldSpec> = {}, extra: Partial<ItemSpec> = {}): ItemSpec => ({
  group: 'medicines',
  kind: 'medicine',
  fields: { medicineName: name, strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral', ...f },
  ...extra,
});
const test_ = (title: string, timing?: string): ItemSpec => ({ group: 'tests_followups', kind: 'test', fields: { text: title, ...(timing ? { timing } : {}) } });

function makePng(seed = 0): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(64, 4);
  ihdr[8] = 8;
  const rows = Buffer.alloc(64 * 65, seed % 256);
  for (let y = 0; y < 64; y++) rows[y * 65] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

class FakeRenderer implements PdfPageRenderer {
  calls: number[] = [];
  fail = false;
  async render(_pdf: Buffer, page: number, _options?: RenderOptions): Promise<Buffer> {
    if (this.fail) throw new RenderUnavailableError('no renderer');
    this.calls.push(page);
    return makePng(page);
  }
}

async function threePagePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of ['Testmed A 500 mg', 'Testmed B 5 mg', 'Synthetic genetic report']) pdf.addPage([300, 400]).drawText(text, { x: 20, y: 200, size: 14, font });
  return Buffer.from(await pdf.save());
}

describe('e2e T04: records and reconcile', () => {
  useDb();
  let app: Express;
  let storage: MemoryStorageProvider;
  let renderer: FakeRenderer;
  let a: TestPatient;
  let b: TestPatient;
  const prisma = () => getPrismaClient();

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    storage = new MemoryStorageProvider();
    renderer = new FakeRenderer();
    app = createApp({ storageProvider: storage, readingAutoStart: false, pageRenderer: renderer });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    del: (url: string) => request(app).delete(`${API}${url}`).set('Authorization', p.token),
  });

  async function seed(p: TestPatient, type: string, items: ItemSpec[], opts: { saved?: boolean; documentDate?: string | null } = {}): Promise<{ recordId: string; itemIds: string[] }> {
    const recordId = crypto.randomUUID();
    const readingId = crypto.randomUUID();
    const itemIds: string[] = [];
    await sys(async () => {
      await prisma().healthRecord.create({
        data: {
          id: recordId, patientProfileId: p.patientProfileId, documentType: type, typeConfirmedAt: new Date(),
          savedAt: opts.saved === false ? null : new Date(), documentDate: opts.documentDate === null ? null : new Date(`${opts.documentDate ?? '2026-12-01'}T00:00:00Z`),
        },
      });
      await prisma().recordReading.create({
        data: { id: readingId, recordId, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: type, contentRead: true, completedAt: new Date() },
      });
      let position = 0;
      for (const it of items) {
        const id = crypto.randomUUID();
        itemIds.push(id);
        await prisma().recordReadingItem.create({
          data: {
            id, readingId, recordId, patientProfileId: p.patientProfileId, groupKey: it.group, kind: it.kind, position: position++,
            sourcePage: it.page ?? 1, state: it.state ?? 'confirmed',
            fields: {
              create: Object.entries(it.fields).map(([key, spec], i) => {
                const o = typeof spec === 'string' ? { value: spec } : spec;
                const source = o.source ?? 'read';
                return {
                  recordId, patientProfileId: p.patientProfileId, key, position: i,
                  asWritten: o.value ?? null, readValue: source === 'read' ? o.value ?? null : null, userValue: source === 'edited' ? o.value ?? null : null,
                  source, unclear: o.unclear === true,
                };
              }),
            },
          },
        });
      }
    });
    return { recordId, itemIds };
  }

  const reconcileOf = async (recordId: string) => {
    const res = await as(a).get(`/records/${recordId}/reconcile`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };
  const confirm = (recordId: string, decisions: object[]) => as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: crypto.randomUUID(), decisions });
  const track = (line: any, schedule: object = { times: ['09:00'], days: [], asNeeded: false }, extra: object = {}) => ({ lineId: line.lineId, decision: 'track', basis: line.basis, currentUse: 'yes', schedule, ...extra });
  const courses = () => sys(() => prisma().course.findMany({ where: { patientProfileId: a.patientProfileId }, include: { schedules: true } }));

  describe('T04-09: the original of a split part holds only its own pages', () => {
    async function splitPdf() {
      const bytes = await threePagePdf();
      const intent = await as(a).post('/documents/upload-intent', { filename: 'mixed.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
      const storageKey: string = intent.body.data.storageKey;
      await storage.putObject(storageKey, a.patientProfileId, bytes, 'application/pdf');
      const up = await as(a).post('/documents/confirm-upload', { storageKey });
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      const rec = await as(a).post('/records', { documentIds: [up.body.data.id] });
      const res = await as(a).post(`/records/${rec.body.data.id}/split`, { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'genetic_report' }] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const [plain, genetic] = res.body.data.records;
      return { documentId: up.body.data.id as string, storageKey, plain, genetic };
    }
    const url = (r: any) => `/records/${r.id}/pages/${r.pages[0].id}/signed-url`;

    it('signs a file of the part, never the whole upload', async () => {
      const { documentId, storageKey, plain } = await splitPdf();
      const res = await as(a).get(url(plain));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ mimeType: 'application/pdf', expiresInSeconds: 900 });
      const key = partStorageKey(a.patientProfileId, documentId, 1, 2);
      expect(key).toMatch(new RegExp(`^documents/${a.patientProfileId}/[0-9a-f-]{36}$`));
      expect(res.body.data.signedUrl).toContain(encodeURIComponent(key));
      expect(res.body.data.signedUrl).not.toContain(encodeURIComponent(storageKey));
      expect(renderer.calls).toEqual([1, 2]);
      expect((await PDFDocument.load(await storage.getObjectBuffer(key, a.patientProfileId))).getPageCount()).toBe(2);
      // Made once.
      await as(a).get(url(plain));
      expect(renderer.calls).toEqual([1, 2]);
    });

    it('refuses the whole upload by its document id once a part is restricted, and is a 404 to another patient', async () => {
      const { documentId, plain } = await splitPdf();
      expect((await as(a).get(`/documents/${documentId}/signed-url`)).status).toBe(404);
      expect((await as(b).get(url(plain))).status).toBe(404);
      expect(renderer.calls).toEqual([]);
    });

    it('draws the part with poppler: a valid file that carries none of the other pages', async () => {
      app = createApp({ storageProvider: storage, readingAutoStart: false });
      const { documentId, plain } = await splitPdf();
      expect((await as(a).get(url(plain))).status).toBe(200);
      const bytes = await storage.getObjectBuffer(partStorageKey(a.patientProfileId, documentId, 1, 2), a.patientProfileId);
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
    });

    it('fails closed when the pages cannot be drawn', async () => {
      const { plain } = await splitPdf();
      renderer.fail = true;
      const res = await as(a).get(url(plain));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('RENDER_UNAVAILABLE');
      expect(JSON.stringify(res.body)).not.toContain('signedUrl');
    });
  });

  describe('CLR-08: what the reading provider is sent', () => {
    let provider: MockReadingProvider;
    let seen: Array<{ op: string; pdfPages: number[] }>;

    beforeEach(() => {
      provider = new MockReadingProvider({
        extractions: {
          prescription: { sections: {}, items: [{ group: 'medicines', kind: 'medicine', page: 2, line: 'Testmed A', fields: { medicineName: { text: 'Testmed A' } } }] },
        },
      });
      seen = [];
      const record = (op: 'classify' | 'extract') => {
        const inner = provider[op].bind(provider) as (i: ReadingInput, t?: any) => Promise<unknown>;
        (provider as any)[op] = async (input: ReadingInput, type?: any) => {
          const pdfPages: number[] = [];
          for (const p of input.pages) pdfPages.push(p.mimeType === 'application/pdf' ? (await PDFDocument.load(p.data)).getPageCount() : 1);
          seen.push({ op, pdfPages });
          return inner(input, type);
        };
      };
      record('classify');
      record('extract');
      app = createApp({ storageProvider: storage, pageRenderer: renderer, readingProvider: provider });
    });

    const idle = async () => {
      // Readings start by themselves; wait until none is queued or running.
      for (let i = 0; i < 200; i++) {
        const left = await sys(() => prisma().recordReading.count({ where: { supersededAt: null, status: { in: ['queued', 'reading'] } } }));
        if (left === 0) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('reading did not finish');
    };

    async function upload() {
      const bytes = await threePagePdf();
      const intent = await as(a).post('/documents/upload-intent', { filename: 'mixed.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
      await storage.putObject(intent.body.data.storageKey, a.patientProfileId, bytes, 'application/pdf');
      const up = await as(a).post('/documents/confirm-upload', { storageKey: intent.body.data.storageKey });
      const rec = await as(a).post('/records', { documentIds: [up.body.data.id] });
      await idle();
      return rec.body.data.id as string;
    }

    it('sends a split part only its own pages, keeps upload page numbers, and never sends a genetic part', async () => {
      provider.config.classification = { segments: [{ fromPage: 1, toPage: 1, type: 'genetic_report' }, { fromPage: 2, toPage: 3, type: 'prescription' }] };
      const id = await upload();
      // The first classification is the one time the whole upload is seen: classification only, and the file is restricted.
      expect(seen).toEqual([{ op: 'classify', pdfPages: [3] }]);
      expect((await as(a).get(`/records/${id}`)).body.data.isRestricted).toBe(true);
      seen.length = 0;
      const res = await as(a).post(`/records/${id}/split`, { segments: [{ fromPage: 1, toPage: 1, type: 'genetic_report' }, { fromPage: 2, toPage: 3, type: 'prescription' }] });
      await idle();
      expect(seen).toEqual([{ op: 'extract', pdfPages: [2] }]);
      expect(renderer.calls).toEqual([2, 3]);
      const reading = (await as(a).get(`/records/${res.body.data.records[1].id}/reading`)).body.data;
      // Page 2 of the part is page 3 of the upload.
      expect(reading.items.find((i: any) => i.group === 'medicines').sourcePage).toBe(3);
    });

    it('gives the worker the key of the part file, never the upload', async () => {
      const sent: ReadingWorkMessage[] = [];
      app = createApp({ storageProvider: storage, pageRenderer: renderer, readingProvider: provider, readingDispatcher: { dispatch: async (m) => void sent.push(m) } });
      const bytes = await threePagePdf();
      const intent = await as(a).post('/documents/upload-intent', { filename: 'mixed.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
      const storageKey: string = intent.body.data.storageKey;
      await storage.putObject(storageKey, a.patientProfileId, bytes, 'application/pdf');
      const up = await as(a).post('/documents/confirm-upload', { storageKey });
      const rec = await as(a).post('/records', { documentIds: [up.body.data.id], read: false });
      const split = await as(a).post(`/records/${rec.body.data.id}/split`, { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'genetic_report' }] });
      await as(a).post(`/records/${split.body.data.records[0].id}/read`);
      for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      const key = partStorageKey(a.patientProfileId, up.body.data.id, 1, 2);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ pageCount: 2, pages: [{ storageKey: key, mimeType: 'application/pdf' }] });
      expect(sent[0]!.pageRange).toBeUndefined();
    });

    it('never reads the content of a mixed file with a genetic part that is kept as one record', async () => {
      provider.config.classification = { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'genetic_report' }] };
      const id = await upload();
      seen.length = 0;
      const res = await as(a).post(`/records/${id}/type`, { type: 'prescription' });
      await idle();
      expect(res.body.data).toMatchObject({ readingStatus: 'read', contentRead: false });
      expect(seen).toEqual([]);
    });

    it('does not read a genetic report whose type is changed while it stays restricted', async () => {
      provider.config.classification = { type: 'genetic_report' };
      const id = await upload();
      await as(a).post(`/records/${id}/type`, { type: 'laboratory_report' });
      await as(a).post(`/records/${id}/read`, { discardChecked: true });
      await idle();
      expect(seen.map((s) => s.op)).toEqual(['classify']);
      await as(a).post(`/records/${id}/type`, { type: 'prescription', removeRestriction: true });
      await idle();
      expect(seen.map((s) => s.op)).toEqual(['classify', 'extract']);
    });
  });

  describe('T04-03: a stop or hold line behind a list marker', () => {
    it.each(['- Stop Testmed G', '• Hold Testmed G', '* Stop Testmed G', '1. Stop Testmed G', '2) Stop Testmed G', '(a) Stop Testmed G', '– Discontinue Testmed G', '☐ Stop Testmed G', '-Stop Testmed G'])('%s', (text) => {
      expect(parseChange(text)?.medicine).toBe('Testmed G');
    });
    it('still needs the verb first, and a decimal is not a list number', () => {
      expect(parseChange('- Do stop by the clinic')).toBeNull();
      expect(parseChange('1.5 stop Testmed G')).toBeNull();
    });
    it('gives the card', async () => {
      const { recordId } = await seed(a, 'hospitalization', [{ group: 'medicine_changes', kind: 'medicine_change', fields: { text: '- Stop Testmed G' } }]);
      expect((await reconcileOf(recordId)).changes[0]).toMatchObject({ action: 'stop', medicineAsWritten: 'Testmed G' });
    });
  });

  describe('T04-04: disagreeing instructions block tracking', () => {
    const summary = (change: string) => seed(a, 'hospitalization', [med('Testmed T'), { group: 'medicine_changes', kind: 'medicine_change', fields: { text: change } }]);

    it('labels the medicine line, refuses track with a clear code, and offers no other medicine for the stop', async () => {
      await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed Other', schedule: { times: ['08:00'], days: [], asNeeded: false } });
      const { recordId } = await summary('- Stop Testmed T 5 mg');
      const data = await reconcileOf(recordId);
      const line = data.medicines[0];
      expect(line.labels.map((l: any) => l.code)).toContain('instructions_disagree');
      expect(line.allowedDecisions).toEqual(['record_only', 'decide_later']);
      expect(data.changes[0]).toMatchObject({ matchState: 'not_tracked', candidates: [], requires: { checkedWithDoctor: true } });
      const res = await confirm(recordId, [track(line)]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'INSTRUCTIONS_DISAGREE' });
      expect(await courses()).toHaveLength(1);
    });

    it('is resolved by keeping the medicine after checking with the doctor, and only then', async () => {
      const { recordId } = await summary('Stop Testmed T');
      const card = (await reconcileOf(recordId)).changes[0];
      await confirm(recordId, [{ lineId: card.lineId, decision: 'keep_existing' }]);
      expect((await reconcileOf(recordId)).medicines[0].allowedDecisions).not.toContain('track');
      await confirm(recordId, [{ lineId: card.lineId, decision: 'keep_existing', checkedWithDoctor: true }]);
      const line = (await reconcileOf(recordId)).medicines[0];
      expect((await confirm(recordId, [track(line)])).body.data.results[0].status).toBe('applied');
    });

    it('still offers the tracked medicine of that name to stop', async () => {
      const made = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed T', schedule: { times: ['08:00'], days: [], asNeeded: false } });
      const { recordId } = await summary('Stop Testmed T 5 mg');
      expect((await reconcileOf(recordId)).changes[0]).toMatchObject({ matchState: 'ask', candidates: [{ courseId: made.body.data.id }] });
    });

    it('matches the strength-bearing wording without matching another medicine', () => {
      expect(sameMedicine('Testmed T 5 mg', 'Testmed T')).toBe(true);
      expect(sameMedicine('Testmed TX', 'Testmed T')).toBe(false);
    });
  });

  describe('T04-18: blank and broken pages are unreadable, never "no medicines"', () => {
    const input = { pages: [{ mimeType: 'image/png', data: makePng() }], pageCount: 1 };
    const emptyNone = { sections: { medicines: 'none', tests_followups: 'none', diagnoses_notes: 'none' }, items: [{ group: 'details', kind: 'details', fields: {} }] };

    it('fails the reading when nothing was read, whatever the model says about sections', async () => {
      const error = await runReading(new MockReadingProvider({ extractions: { prescription: emptyNone } }), input, 'prescription').catch((e) => e);
      expect(describeFailure(error)).toBe('UNREADABLE_FILE');
      const atClassify = await runReading(new MockReadingProvider({ classification: { type: 'unreadable' } }), input, null).catch((e) => e);
      expect(describeFailure(atClassify)).toBe('UNREADABLE_FILE');
    });

    it('keeps "none" when the page itself says there is nothing', async () => {
      const nil = { sections: {}, items: [{ group: 'medicines', kind: 'medicine', line: 'Nil', fields: { medicineName: { text: 'Nil' } } }] };
      const out = await runReading(new MockReadingProvider({ extractions: { prescription: nil } }), input, 'prescription');
      expect(out.sections.medicines).toBe('none');
    });
  });

  describe('T04-06: a planned task another record also planned stays', () => {
    it('moves to the other record when the first is deleted', async () => {
      const x = await seed(a, 'prescription', [test_('CBC')]);
      const y = await seed(a, 'prescription', [test_('CBC')]);
      const plan = async (recordId: string) => {
        const line = (await reconcileOf(recordId)).tests[0];
        return (await confirm(recordId, [{ lineId: line.lineId, decision: 'add_to_plan' }])).body.data.results[0].taskId as string;
      };
      const taskId = await plan(x.recordId);
      expect(await plan(y.recordId)).toBe(taskId);
      expect((await as(a).get(`/records/${y.recordId}/tasks`)).body.data.map((t: any) => t.id)).toEqual([taskId]);
      expect((await as(a).del(`/records/${x.recordId}`)).status).toBe(204);
      expect((await as(a).get('/tasks')).body.data).toMatchObject([{ id: taskId, recordId: y.recordId }]);
      expect((await as(a).del(`/records/${y.recordId}`)).status).toBe(204);
      expect((await as(a).get('/tasks')).body.data).toEqual([]);
    });
  });

  describe('T04-14: saying a line is the same as a tracked medicine', () => {
    const tracked = async (p: TestPatient) => (await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testbrand Q', schedule: { times: ['08:00'], days: [], asNeeded: false } })).body.data.id as string;
    const lineOf = async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      return { recordId, line: (await reconcileOf(recordId)).medicines[0] };
    };

    it('offers link on an unmatched line and records it without a new course or any change', async () => {
      const id = await tracked(a);
      const { recordId, line } = await lineOf();
      expect(line.allowedDecisions).toEqual(['track', 'link', 'record_only', 'decide_later']);
      const before = await courses();
      const res = await confirm(recordId, [{ lineId: line.lineId, decision: 'link', basis: line.basis, courseId: id }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'applied', courseId: id });
      expect(await courses()).toEqual(before);
      expect((await reconcileOf(recordId)).medicines[0].decision).toMatchObject({ decision: 'link', courseId: id });
    });

    it('is not offered with nothing tracked, and never takes another patient\'s medicine', async () => {
      const theirs = await tracked(b);
      const first = await lineOf();
      expect(first.line.allowedDecisions).not.toContain('link');
      await tracked(a);
      const { recordId, line } = await lineOf();
      const res = await confirm(recordId, [{ lineId: line.lineId, decision: 'link', basis: line.basis, courseId: theirs }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'COURSE_NOT_FOUND' });
    });
  });

  describe('T04-12: one medicine on two lines is one schedule with several doses', () => {
    const two = (second: Record<string, FieldSpec> = {}) =>
      seed(a, 'prescription', [med('Testmed A', { amount: '1 tablet', frequency: 'morning' }), med('Testmed A', { amount: '2 tablets', frequency: 'night', ...second })]);
    const schedule = { times: ['08:00', '21:00'], days: [], asNeeded: false, amounts: { '08:00': '1 tablet', '21:00': '2 tablets' } };

    it('tracks both lines as one course with the amount at each time', async () => {
      const { recordId, itemIds } = await two();
      const data = await reconcileOf(recordId);
      expect(data.medicines[0].labels.find((l: any) => l.code === 'several_instructions')).toMatchObject({ combinable: true, lineIds: itemIds });
      const [m1, m2] = data.medicines;
      const missing = await confirm(recordId, [track(m1, { times: ['08:00', '21:00'], days: [], asNeeded: false }, { withLineIds: [m2.lineId] })]);
      expect(missing.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'DOSE_AMOUNTS_REQUIRED' });
      const res = await confirm(recordId, [track(m1, schedule, { withLineIds: [m2.lineId] })]);
      expect(res.body.data.results[0].status, JSON.stringify(res.body)).toBe('applied');
      const made = await courses();
      expect(made).toHaveLength(1);
      expect(made[0]!.amountPerDose).toBeNull();
      expect(made[0]!.schedules[0]).toMatchObject({ timesOfDay: ['08:00', '21:00'], timeAmounts: schedule.amounts });
      const after = await reconcileOf(recordId);
      expect(after.medicines.map((m: any) => m.decision.courseId)).toEqual([made[0]!.id, made[0]!.id]);
    });

    it('keeps lines of different strengths apart', async () => {
      const { recordId } = await two({ strength: '250 mg' });
      const [m1, m2] = (await reconcileOf(recordId)).medicines;
      expect(m1.labels.find((l: any) => l.code === 'several_instructions').combinable).toBe(false);
      const res = await confirm(recordId, [track(m1, schedule, { withLineIds: [m2.lineId] })]);
      expect(res.body.data.results[0].code).toBe('LINES_NOT_COMBINABLE');
      expect(await courses()).toHaveLength(0);
    });
  });

  describe('T04-29: the list row carries the doctor the app searches', () => {
    it('gives the confirmed doctor as provider', async () => {
      await seed(a, 'prescription', [{ group: 'details', kind: 'details', fields: { doctorName: 'Dr. Anil Rao Test, MBBS' } }]);
      const res = await as(a).get('/records');
      expect(res.body.data[0].provider).toBe('Dr. Anil Rao Test, MBBS');
    });
  });
});
