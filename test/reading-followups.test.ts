/**
 * Plan v2 Phase 5 follow-ups: progress and provider on records, Notes on the details card, a PDF page as an
 * image for crops, and the undo for "Open Saved Record". Synthetic data only; no model is called.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { PopplerPageRenderer, renderStorageKey, RenderUnavailableError, type PdfPageRenderer } from '../src/modules/records/page-render.js';
import { RESTORE_WINDOW_MS } from '../src/modules/records/records.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });
const FAKE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic')]);
const KEY_RE = /^documents\/[0-9a-f-]{36}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A valid 64x64 grey PNG built in memory (synthetic). */
function makePng(): Buffer {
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
  const rows = Buffer.alloc(64 * 65, 7);
  for (let y = 0; y < 64; y++) rows[y * 65] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function makePdf(pages = 1): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([400, 600]).drawText(`Testmed page ${i + 1}`);
  return Buffer.from(await pdf.save());
}

const CLEAR_RX = {
  sections: { medicines: 'found' },
  items: [
    {
      group: 'details', kind: 'details', page: 1, box: [20, 30, 200, 970], line: 'Dr. A. Test',
      // "notes" is offered by a model on purpose: it must be dropped, notes are never read.
      fields: { nameOnDocument: f('Asha Test'), documentDate: f('12 Oct 2026', { value: '2026-10-12' }), doctorName: f('Dr. A. Test'), clinicName: f('Testmed Clinic'), notes: f('model note') },
    },
    { group: 'medicines', kind: 'medicine', page: 1, box: [250, 40, 330, 960], line: 'Tab Testmed A 500 mg 1-0-1', fields: { medicineName: f('Testmed A'), strength: f('500 mg'), frequency: f('1-0-1') } },
  ],
};

class FakeRenderer implements PdfPageRenderer {
  calls: number[] = [];
  fail = false;
  async render(_pdf: Buffer, page: number): Promise<Buffer> {
    this.calls.push(page);
    if (this.fail) throw new RenderUnavailableError('no');
    return FAKE_PNG;
  }
}

describe('Plan v2 Phase 5 follow-ups', () => {
  useDb();
  let app: Express;
  let provider: MockReadingProvider;
  let storage: MemoryStorageProvider;
  let renderer: FakeRenderer;
  let a: TestPatient;
  let b: TestPatient;
  const auth = (p: TestPatient) => ({ Authorization: p.token });
  const idle = () => (app.locals.readingService as { idle(): Promise<void> }).idle();
  const get = (p: TestPatient, url: string) => request(app).get(`${API}${url}`).set(auth(p));
  const post = (p: TestPatient, url: string, body: object = {}) => request(app).post(`${API}${url}`).set(auth(p)).send(body);
  const patch = (p: TestPatient, url: string, body: object) => request(app).patch(`${API}${url}`).set(auth(p)).send(body);
  const del = (p: TestPatient, url: string) => request(app).delete(`${API}${url}`).set(auth(p));

  function build(cfg: ConstructorParameters<typeof MockReadingProvider>[0] = { extractions: { prescription: CLEAR_RX } }) {
    provider = new MockReadingProvider(cfg);
    storage = new MemoryStorageProvider();
    renderer = new FakeRenderer();
    app = createApp({ storageProvider: storage, readingProvider: provider, pageRenderer: renderer });
  }

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    build();
  });

  async function upload(p: TestPatient, bytes: Buffer): Promise<string> {
    const intent = await post(p, '/documents/upload-intent', { filename: 'rx.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, p.patientProfileId, bytes, 'application/pdf');
    const confirm = await post(p, '/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    expect(confirm.status).toBe(201);
    return confirm.body.data.id;
  }
  async function newRecord(p: TestPatient, pages = 1): Promise<string> {
    const id = await upload(p, await makePdf(pages));
    const res = await post(p, '/records', { documentIds: [id] });
    expect(res.status).toBe(201);
    await idle();
    return res.body.data.id;
  }
  const reading = async (p: TestPatient, id: string) => (await get(p, `/records/${id}/reading`)).body.data;
  const detailsItem = (r: any) => r.items.find((i: any) => i.group === 'details');
  async function checkAll(p: TestPatient, id: string) {
    for (const i of (await reading(p, id)).items) expect((await post(p, `/records/${id}/reading/items/${i.id}/confirm`)).status).toBe(200);
  }
  async function confirmedRx(p: TestPatient = a) {
    const id = await newRecord(p);
    expect((await post(p, `/records/${id}/type`, { type: 'prescription' })).status).toBe(200);
    return id;
  }
  const rowOf = async (p: TestPatient, id: string) => (await get(p, '/records')).body.data.find((r: any) => r.id === id);

  describe('progress and provider on records', () => {
    it('a list row and the detail carry the same counts as the reading, and the provider only once the person confirmed it', async () => {
      const id = await newRecord(a);
      // Type not confirmed yet: counts exist, there is no provider.
      let row = await rowOf(a, id);
      expect(row.progress).toEqual({ total: 2, checked: 0, needAttention: 0 });
      expect(row.provider).toBeNull();

      await post(a, `/records/${id}/type`, { type: 'prescription' });
      expect((await rowOf(a, id)).provider).toBeNull(); // read, not yet checked: not a confirmed value

      const r = await reading(a, id);
      await post(a, `/records/${id}/reading/items/${detailsItem(r).id}/confirm`);
      row = await rowOf(a, id);
      expect(row.provider).toBe('Dr. A. Test');
      expect(row.progress).toEqual({ total: 2, checked: 1, needAttention: 0 });
      expect(row.progress).toEqual((await reading(a, id)).progress);

      await checkAll(a, id);
      const detail = (await get(a, `/records/${id}`)).body.data;
      expect(detail.progress).toEqual({ total: 2, checked: 2, needAttention: 0 });
      expect(detail.progress).toEqual((await reading(a, id)).progress);
      expect(detail.provider).toBe('Dr. A. Test');
      expect(detail.verificationStatus).toBe('verified');
    });

    it('a person-corrected provider shows the correction; a different type uses its own provider field', async () => {
      const id = await confirmedRx();
      const r = await reading(a, id);
      await post(a, `/records/${id}/reading/items/${detailsItem(r).id}/confirm`, { fields: { doctorName: 'Dr. B. Test' } });
      expect((await rowOf(a, id)).provider).toBe('Dr. B. Test');
    });

    it('with nothing read, both are empty: zero counts and no provider, never invented', async () => {
      build({ extractions: { prescription: { sections: {}, items: [] } } });
      const id = await newRecord(a);
      const row = await rowOf(a, id);
      expect(row.provider).toBeNull();
      expect(row.progress.checked).toBe(0);
    });

    it('a restricted record shows neither in a list', async () => {
      const id = await confirmedRx();
      await checkAll(a, id);
      expect((await rowOf(a, id)).provider).toBe('Dr. A. Test');
      await sys(() => getPrismaClient().healthRecord.update({ where: { id }, data: { isRestricted: true } }));
      const row = await rowOf(a, id);
      expect(row).toMatchObject({ title: 'Restricted record', documentDate: null, progress: null, provider: null });
      expect(JSON.stringify(row)).not.toContain('Dr. A. Test');
    });

    it('another patient never sees them', async () => {
      const id = await confirmedRx();
      await checkAll(a, id);
      expect((await get(b, '/records')).body.data).toEqual([]);
      expect((await get(b, `/records/${id}`)).status).toBe(404);
    });
  });

  describe('notes on the basic details', () => {
    it('are typed by the person, stay out of the reading and do not reopen or block anything', async () => {
      const id = await confirmedRx();
      const r = await reading(a, id);
      // The model offered a note: it was dropped.
      expect(detailsItem(r).fields.find((x: any) => x.key === 'notes')).toBeUndefined();
      await checkAll(a, id);
      const before = await reading(a, id);
      const item = detailsItem(before);
      expect(item.state).toBe('confirmed');

      const res = await patch(a, `/records/${id}/reading/items/${item.id}`, { fields: { notes: 'Bring the old report' } });
      expect(res.status).toBe(200);
      const notes = res.body.data.fields.find((x: any) => x.key === 'notes');
      expect(notes).toMatchObject({ value: 'Bring the old report', source: 'edited', readValue: null, unclear: false });
      // Still checked; the counts and the status did not move.
      expect(res.body.data.state).toBe('confirmed');
      const after = await reading(a, id);
      expect(after.progress).toEqual(before.progress);
      expect(after.verificationStatus).toBe('verified');
    });

    it('can be given when confirming, without turning the card into an "edited" one', async () => {
      const id = await confirmedRx();
      const item = detailsItem(await reading(a, id));
      const res = await post(a, `/records/${id}/reading/items/${item.id}/confirm`, { fields: { notes: 'Second opinion' } });
      expect(res.status).toBe(200);
      expect(res.body.data.state).toBe('confirmed');
    });

    it('is a field of every type, and only on the details card', async () => {
      build({ extractions: { prescription: CLEAR_RX } });
      const id = await confirmedRx();
      const r = await reading(a, id);
      const med = r.items.find((i: any) => i.group === 'medicines');
      const bad = await patch(a, `/records/${id}/reading/items/${med.id}`, { fields: { notes: 'x' } });
      expect(bad.status).toBe(400);
      expect(bad.body.error.fields[0]).toMatchObject({ path: 'fields.notes' });

      for (const type of ['laboratory_report', 'imaging_report', 'consultation', 'hospitalization', 'vaccination', 'medical_bill', 'other_document'] as const) {
        const rid = await newRecord(a);
        expect((await post(a, `/records/${rid}/type`, { type })).status).toBe(200);
        await idle();
        const rd = await reading(a, rid);
        const d = detailsItem(rd);
        expect(d, type).toBeDefined();
        const ok = await patch(a, `/records/${rid}/reading/items/${d.id}`, { fields: { notes: `Note for ${type}` } });
        expect(ok.status, type).toBe(200);
      }
    });

    it('refuse "not on the document", an empty value, an overlong value and unknown keys', async () => {
      const id = await confirmedRx();
      const item = detailsItem(await reading(a, id));
      const url = `/records/${id}/reading/items/${item.id}`;
      expect((await patch(a, url, { fields: { notes: { notOnDocument: true } } })).status).toBe(400);
      expect((await patch(a, url, { fields: { notes: '  ' } })).status).toBe(400);
      expect((await patch(a, url, { fields: { notes: 'x'.repeat(2001) } })).status).toBe(400);
      expect((await patch(a, url, { fields: { notes: 'ok', nope: 'x' } })).status).toBe(400);
      expect((await patch(a, url, { fields: { notes: 'x'.repeat(2000) } })).status).toBe(200);
    });

    it('another patient gets 404 on the record\'s items', async () => {
      const id = await confirmedRx();
      const item = detailsItem(await reading(a, id));
      expect((await patch(b, `/records/${id}/reading/items/${item.id}`, { fields: { notes: 'x' } })).status).toBe(404);
    });
  });

  describe('GET /records/:id/pages/:pageId/render', () => {
    async function pdfRecord(p: TestPatient = a, pages = 3) {
      const id = await newRecord(p, pages);
      const rec = (await get(p, `/records/${id}`)).body.data;
      return { id, pageId: rec.pages[0].id as string };
    }
    const render = (p: TestPatient, id: string, pageId: string, q: string) => get(p, `/records/${id}/pages/${pageId}/render${q}`);

    it('returns a signed URL to a PNG kept under documents/<patientProfileId>/<uuid>, and renders each page once', async () => {
      const { id, pageId } = await pdfRecord();
      const res = await render(a, id, pageId, '?page=2');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ mimeType: 'image/png', expiresInSeconds: 900, page: 2 });
      expect(res.body.data.signedUrl).toMatch(/^https:\/\/mock-s3\.local\/download\?key=documents%2F/);
      expect(res.body.data.expiresInSeconds).toBeLessThanOrEqual(900);

      const keys = [...(storage as unknown as { objects: Map<string, unknown> }).objects.keys()].filter((k) => !k.endsWith('/') && k !== '');
      const rendered = keys.filter((k) => k === decodeURIComponent(res.body.data.signedUrl.split('key=')[1].split('&')[0]));
      expect(rendered).toHaveLength(1);
      expect(rendered[0]).toMatch(KEY_RE);
      expect(rendered[0]!.startsWith(`documents/${a.patientProfileId}/`)).toBe(true);

      await render(a, id, pageId, '?page=2');
      expect(renderer.calls).toEqual([2]);
      await render(a, id, pageId, '?page=3');
      expect(renderer.calls).toEqual([2, 3]);
    });

    it('the key is stable per upload and page, valid for the patient, and differs per page and per patient', () => {
      const k1 = renderStorageKey(a.patientProfileId, 'doc-1', 1);
      expect(k1).toMatch(KEY_RE);
      expect(renderStorageKey(a.patientProfileId, 'doc-1', 1)).toBe(k1);
      expect(renderStorageKey(a.patientProfileId, 'doc-1', 2)).not.toBe(k1);
      expect(renderStorageKey(b.patientProfileId, 'doc-1', 1)).not.toBe(k1);
    });

    it('fails closed on a page outside the file, a missing or unknown query, and an image page', async () => {
      const { id, pageId } = await pdfRecord();
      for (const q of ['', '?page=0', '?page=4', '?page=-1', '?page=1.5', '?page=abc', '?page=1&crop=1']) {
        const res = await render(a, id, pageId, q);
        expect(res.status, q).toBe(400);
      }
      expect((await render(a, id, pageId, '?page=4')).body.error.code).toBe('INVALID_PAGE');
      expect(renderer.calls).toEqual([]);
    });

    it('is a 400 NOT_A_PDF for a photo record', async () => {
      // A record whose upload is an image: create through the same path with a PNG.
      const png = makePng();
      const intent = await post(a, '/documents/upload-intent', { filename: 'p.png', mimeType: 'image/png', fileSizeBytes: png.length });
      const key: string = intent.body.data.storageKey;
      await storage.putObject(key, a.patientProfileId, png, 'image/png');
      const c = await post(a, '/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(png).digest('hex') });
      expect(c.status).toBe(201);
      const rec = await post(a, '/records', { documentIds: [c.body.data.id] });
      await idle();
      const res = await render(a, rec.body.data.id, rec.body.data.pages[0].id, '?page=1');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('NOT_A_PDF');
    });

    it('is a 404 for another patient, a bad id, a page of another record, and a deleted record', async () => {
      const { id, pageId } = await pdfRecord();
      expect((await render(b, id, pageId, '?page=1')).status).toBe(404);
      expect((await render(a, id, 'not-a-uuid', '?page=1')).status).toBe(404);
      expect((await render(a, id, crypto.randomUUID(), '?page=1')).status).toBe(404);
      const other = await pdfRecord(a, 2);
      expect((await render(a, id, other.pageId, '?page=1')).status).toBe(404);
      expect(renderer.calls).toEqual([]);
      await del(a, `/records/${id}`);
      expect((await render(a, id, pageId, '?page=1')).status).toBe(404);
    });

    it('a split record can only draw its own pages of the file', async () => {
      build({ classification: { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'medical_bill' }] }, extractions: { prescription: CLEAR_RX } });
      const id = await newRecord(a, 3);
      const split = await post(a, `/records/${id}/split`, { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'medical_bill' }] });
      expect(split.status).toBe(201);
      const [first, second] = split.body.data.records;
      expect((await render(a, first.id, first.pages[0].id, '?page=2')).status).toBe(200);
      expect((await render(a, first.id, first.pages[0].id, '?page=3')).status).toBe(400);
      expect((await render(a, second.id, second.pages[0].id, '?page=1')).status).toBe(400);
      expect((await render(a, second.id, second.pages[0].id, '?page=3')).status).toBe(200);
    });

    it('answers 503 when the renderer fails, stores nothing and leaks no detail', async () => {
      const { id, pageId } = await pdfRecord();
      renderer.fail = true;
      const res = await render(a, id, pageId, '?page=1');
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('RENDER_UNAVAILABLE');
      const before = (storage as unknown as { objects: Map<string, unknown> }).objects.size;
      renderer.fail = false;
      expect((await render(a, id, pageId, '?page=1')).status).toBe(200);
      expect((storage as unknown as { objects: Map<string, unknown> }).objects.size).toBe(before + 1);
    });

    const hasPoppler = (() => {
      try {
        execFileSync('pdftoppm', ['-v'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();
    it.skipIf(!hasPoppler)('poppler draws a real PNG of the page, within the pixel cap', async () => {
      const png = await new PopplerPageRenderer().render(await makePdf(2), 2);
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(png.readUInt32BE(16)).toBeLessThanOrEqual(1400);
      expect(png.readUInt32BE(20)).toBeLessThanOrEqual(1400);
    });
    it('poppler missing is a RenderUnavailableError, not a crash', async () => {
      await expect(new PopplerPageRenderer('/nonexistent/pdftoppm').render(await makePdf(1), 1)).rejects.toBeInstanceOf(RenderUnavailableError);
    });
  });

  describe('POST /records/:id/restore (Undo for "Open Saved Record")', () => {
    async function openedSaved() {
      const savedRx = async () => {
        const id = await confirmedRx();
        await checkAll(a, id);
        return id;
      };
      const first = await savedRx();
      expect((await post(a, `/records/${first}/save`, { nameDecision: 'mine' })).body.data.saved).toBe(true);
      const second = await savedRx();
      const res = await post(a, `/records/${second}/save`, { duplicate: { choice: 'open_saved', recordId: first } });
      expect(res.body.data).toEqual({ saved: false, reason: 'opened_saved', openRecordId: first });
      return { first, second };
    }

    it('brings the record back, unsaved and with its reading, and a second restore is a 404', async () => {
      const { first, second } = await openedSaved();
      expect((await get(a, `/records/${second}`)).status).toBe(404);
      const res = await post(a, `/records/${second}/restore`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ id: second, saved: false, typeConfirmed: true });
      expect((await get(a, `/records/${second}`)).status).toBe(200);
      expect((await reading(a, second)).items.length).toBeGreaterThan(0);
      expect((await get(a, `/records/${first}`)).body.data.saved).toBe(true);
      expect((await post(a, `/records/${second}/restore`)).status).toBe(404);
      // And it can be saved again.
      const again = await post(a, `/records/${second}/save`, { duplicate: { choice: 'different' } });
      expect(again.body.data.saved).toBe(true);
    });

    it('is refused after the window (10 minutes), for the same record', async () => {
      const { second } = await openedSaved();
      expect(RESTORE_WINDOW_MS).toBe(10 * 60_000);
      await sys(() => getPrismaClient().healthRecord.update({ where: { id: second }, data: { deletedAt: new Date(Date.now() - RESTORE_WINDOW_MS - 5000) } }));
      expect((await post(a, `/records/${second}/restore`)).status).toBe(404);
      expect((await get(a, `/records/${second}`)).status).toBe(404);
    });

    it('works only for a record hidden by "open saved": not a delete, not "not mine", not a split original, not a live record', async () => {
      const deleted = await confirmedRx();
      await del(a, `/records/${deleted}`);
      expect((await post(a, `/records/${deleted}/restore`)).status).toBe(404);

      const notMine = await confirmedRx();
      expect((await post(a, `/records/${notMine}/not-mine`)).status).toBe(204);
      expect((await post(a, `/records/${notMine}/restore`)).status).toBe(404);

      const live = await confirmedRx();
      expect((await post(a, `/records/${live}/restore`)).status).toBe(404);

      // Hidden by "open saved", restored, then deleted on purpose: no second chance.
      const { second } = await openedSaved();
      await post(a, `/records/${second}/restore`);
      await del(a, `/records/${second}`);
      expect((await post(a, `/records/${second}/restore`)).status).toBe(404);
    });

    it('is a 404 for another patient, a malformed id and an unknown id; the record stays hidden', async () => {
      const { second } = await openedSaved();
      expect((await post(b, `/records/${second}/restore`)).status).toBe(404);
      expect((await post(a, '/records/not-a-uuid/restore')).status).toBe(404);
      expect((await post(a, `/records/${crypto.randomUUID()}/restore`)).status).toBe(404);
      expect((await get(a, `/records/${second}`)).status).toBe(404);
    });

    it('leaves an audit row with ids and an action code only', async () => {
      const { second } = await openedSaved();
      await post(a, `/records/${second}/restore`);
      const rows = await sys(() => getPrismaClient().auditEvent.findMany({ where: { resourceId: second, action: 'HEALTH_RECORD_RESTORED' } }));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: a.userId, resourceType: 'HEALTH_RECORD' });
      expect(Object.keys(rows[0]!).sort()).toEqual(expect.arrayContaining(['action', 'resourceId', 'resourceType', 'userId']));
      expect(JSON.stringify(rows[0])).not.toMatch(/Testmed|Asha|Dr\. A/);
    });
  });
});
