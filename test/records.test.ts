import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { defaultRecordTitle } from '../src/modules/records/records.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { PLANTED } from './invariants/helpers.js';

const API = '/api/v1';

/** A valid 64x64 grey PNG built in memory (synthetic, no real image). */
function makePng(seed = 0): Buffer {
  const crcTable = (buf: Buffer) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(zlib.crc32(buf) >>> 0);
    return c;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([len, body, crcTable(body)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(64, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const rows = Buffer.alloc(64 * 65, seed % 256);
  for (let y = 0; y < 64; y++) rows[y * 65] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function makePdf(pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([400, 600]).drawText(`Testmed page ${i + 1}`);
  return Buffer.from(await pdf.save());
}

describe('Plan v2 Phase 4 T1: health records', () => {
  useDb();
  let app: Express;
  let storage: MemoryStorageProvider;
  let a: TestPatient;
  let b: TestPatient;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    storage = new MemoryStorageProvider();
    // Reading is covered in reading.test.ts; here it stays queued so these tests are deterministic.
    app = createApp({ storageProvider: storage, readingAutoStart: false });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    patch: (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', p.token).send(body),
    del: (url: string) => request(app).delete(`${API}${url}`).set('Authorization', p.token),
  });

  /** Upload one file through the real intent, PUT (memory) and confirm steps; returns the document id. */
  async function upload(p: TestPatient, bytes: Buffer, mimeType: string, filename = 'scan.png'): Promise<string> {
    const intent = await as(p).post('/documents/upload-intent', { filename, mimeType, fileSizeBytes: bytes.length });
    expect(intent.status).toBe(200);
    const storageKey: string = intent.body.data.storageKey;
    await storage.putObject(storageKey, p.patientProfileId, bytes, mimeType);
    const confirm = await as(p).post('/documents/confirm-upload', {
      storageKey,
      clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex'),
    });
    expect(confirm.status).toBe(201);
    return confirm.body.data.id;
  }
  const uploadImages = async (p: TestPatient, n: number, start = 0) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await upload(p, makePng(start + i), 'image/png'));
    return ids;
  };

  describe('create and read', () => {
    it('makes a record from image pages, in the order sent, with the default title, and a reading queued', async () => {
      const ids = await uploadImages(a, 3);
      const res = await as(a).post('/records', { documentIds: [ids[2], ids[0], ids[1]] });
      expect(res.status).toBe(201);
      const rec = res.body.data;
      expect(rec).toMatchObject({ status: 'READING', readingStatus: 'reading', verificationStatus: 'unverified', fileType: 'IMAGES', pageCount: 3, documentDate: null, titleIsDefault: true });
      expect(rec.title).toBe(defaultRecordTitle(new Date(rec.createdAt)));
      expect(rec.title).toMatch(/^Health record · \d{1,2} [A-Z][a-z]{2} \d{4}$/);
      expect(rec.pages.map((p: any) => p.position)).toEqual([1, 2, 3]);
      expect(rec.pages.every((p: any) => p.mimeType === 'image/png' && p.imageWidth === 64)).toBe(true);
      // The pages are in the order the ids were sent.
      const rows = await sys(() => getPrismaClient().healthRecordPage.findMany({ where: { recordId: rec.id }, orderBy: { position: 'asc' } }));
      expect(rows.map((r) => r.documentId)).toEqual([ids[2], ids[0], ids[1]]);
      // No file names or storage keys reach the client.
      expect(JSON.stringify(rec)).not.toMatch(/scan\.png|documents\//);
    });

    it('makes a record from exactly one PDF of up to 10 pages', async () => {
      const id = await upload(a, await makePdf(10), 'application/pdf', 'rx.pdf');
      const res = await as(a).post('/records', { documentIds: [id] });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ fileType: 'PDF', pageCount: 10 });
      expect(res.body.data.pages).toHaveLength(1);
      expect(res.body.data.pages[0]).toMatchObject({ mimeType: 'application/pdf', pdfPageCount: 10 });
    });

    it('accepts 10 image pages and refuses 11 with TOO_MANY_PAGES', async () => {
      const ids = await uploadImages(a, 11);
      const tooMany = await as(a).post('/records', { documentIds: ids });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error.code).toBe('TOO_MANY_PAGES');
      expect((await as(a).get('/records')).body.data).toEqual([]);
      const ok = await as(a).post('/records', { documentIds: ids.slice(0, 10) });
      expect(ok.status).toBe(201);
      expect(ok.body.data.pageCount).toBe(10);
    });

    it('refuses a PDF mixed with images, two PDFs, an empty list, repeats and unknown fields', async () => {
      const [img] = await uploadImages(a, 1);
      const pdf1 = await upload(a, await makePdf(1), 'application/pdf');
      const pdf2 = await upload(a, await makePdf(2), 'application/pdf');
      const mixed = await as(a).post('/records', { documentIds: [img, pdf1] });
      expect(mixed.status).toBe(400);
      expect(mixed.body.error.code).toBe('MIXED_PAGE_TYPES');
      expect((await as(a).post('/records', { documentIds: [pdf1, pdf2] })).status).toBe(400);
      expect((await as(a).post('/records', { documentIds: [] })).status).toBe(400);
      expect((await as(a).post('/records', { documentIds: [img, img] })).status).toBe(400);
      expect((await as(a).post('/records', { documentIds: ['not-a-uuid'] })).status).toBe(400);
      expect((await as(a).post('/records', { documentIds: [img], patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await as(a).get('/records')).body.data).toEqual([]);
    });

    it("refuses another patient's upload, an unconfirmed or unknown id, and a generated report, all as 404", async () => {
      const [theirs] = await uploadImages(b, 1);
      const [mine] = await uploadImages(a, 1);
      const foreign = await as(a).post('/records', { documentIds: [mine, theirs] });
      expect(foreign.status).toBe(404);
      const unknown = await as(a).post('/records', { documentIds: [crypto.randomUUID()] });
      expect(unknown.status).toBe(404);
      expect(unknown.body).toEqual(foreign.body);
      // An intent that was never confirmed has no document row.
      const intent = await as(a).post('/documents/upload-intent', { filename: 'x.png', mimeType: 'image/png', fileSizeBytes: 100 });
      expect(intent.status).toBe(200);
      // A generated report PDF is not an upload.
      const report = await sys(() =>
        getPrismaClient().document.create({
          data: { patientProfileId: a.patientProfileId, storageKey: `documents/${a.patientProfileId}/${crypto.randomUUID()}`, originalFilename: 'r.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, sha256Checksum: 'x', status: 'CONFIRMED', kind: 'REPORT', pageCount: 1 },
        }),
      );
      expect((await as(a).post('/records', { documentIds: [report.id] })).status).toBe(404);
      // Nothing of theirs was claimed: B can still use it.
      expect((await as(b).post('/records', { documentIds: [theirs] })).status).toBe(201);
    });

    it('refuses an upload that is already in a record, including a deleted one (files are kept)', async () => {
      const [id] = await uploadImages(a, 1);
      const first = await as(a).post('/records', { documentIds: [id] });
      expect(first.status).toBe(201);
      const again = await as(a).post('/records', { documentIds: [id] });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('UPLOAD_ALREADY_USED');
      await as(a).del(`/records/${first.body.data.id}`);
      expect((await as(a).post('/records', { documentIds: [id] })).status).toBe(409);
    });

    it('two requests racing for the same upload: one wins, the other gets 409', async () => {
      const [id] = await uploadImages(a, 1);
      const results = await Promise.all([as(a).post('/records', { documentIds: [id] }), as(a).post('/records', { documentIds: [id] })]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect((await as(a).get('/records')).body.data).toHaveLength(1);
    });
  });

  describe('list, get, rename', () => {
    it('lists newest first, only the patient\'s own, and leaves out old report PDFs', async () => {
      const ids = await uploadImages(a, 3);
      const r1 = (await as(a).post('/records', { documentIds: [ids[0]] })).body.data;
      const r2 = (await as(a).post('/records', { documentIds: [ids[1], ids[2]] })).body.data;
      await sys(() =>
        getPrismaClient().document.create({
          data: { patientProfileId: a.patientProfileId, storageKey: `documents/${a.patientProfileId}/${crypto.randomUUID()}`, originalFilename: 'report.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, sha256Checksum: 'x', status: 'CONFIRMED', kind: 'REPORT', pageCount: 1 },
        }),
      );
      const list = (await as(a).get('/records')).body.data;
      expect(list.map((r: any) => r.id)).toEqual([r2.id, r1.id]);
      expect(list[0]).toMatchObject({ status: 'READING', pageCount: 2, documentDate: null });
      expect(list[0].pages).toBeUndefined();
      expect((await as(b).get('/records')).body.data).toEqual([]);
    });

    it('gets one record with its pages', async () => {
      const ids = await uploadImages(a, 2);
      const created = (await as(a).post('/records', { documentIds: ids })).body.data;
      const got = await as(a).get(`/records/${created.id}`);
      expect(got.status).toBe(200);
      expect(got.body.data).toEqual(created);
    });

    it('renames with a trimmed 1 to 100 character title, and the default title goes away', async () => {
      const [id] = await uploadImages(a, 1);
      const rec = (await as(a).post('/records', { documentIds: [id] })).body.data;
      const res = await as(a).patch(`/records/${rec.id}`, { title: '  Testmed blood test  ' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ title: 'Testmed blood test', titleIsDefault: false });
      expect((await as(a).get('/records')).body.data[0].title).toBe('Testmed blood test');
      expect((await as(a).patch(`/records/${rec.id}`, { title: 'x'.repeat(100) })).status).toBe(200);
      for (const bad of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(101) }, { title: 5 }, {}, { title: 'ok', patientProfileId: b.patientProfileId }]) {
        const r = await as(a).patch(`/records/${rec.id}`, bad as object);
        expect(r.status).toBe(400);
      }
    });
  });

  describe('delete and signed URLs', () => {
    it('signs a URL per page that lasts at most 15 minutes', async () => {
      const ids = await uploadImages(a, 2);
      const rec = (await as(a).post('/records', { documentIds: ids })).body.data;
      for (const page of rec.pages) {
        const res = await as(a).get(`/records/${rec.id}/pages/${page.id}/signed-url`);
        expect(res.status).toBe(200);
        expect(res.body.data.expiresInSeconds).toBeLessThanOrEqual(900);
        expect(res.body.data.signedUrl).toMatch(/^https:\/\//);
        expect(res.body.data.mimeType).toBe('image/png');
      }
      // A page id under the wrong record is a 404.
      const other = (await as(a).post('/records', { documentIds: await uploadImages(a, 1, 50) })).body.data;
      expect((await as(a).get(`/records/${other.id}/pages/${rec.pages[0].id}/signed-url`)).status).toBe(404);
    });

    it('soft deletes: gone from the list and get, its page URLs 404, stored files and rows kept', async () => {
      const ids = await uploadImages(a, 2);
      const rec = (await as(a).post('/records', { documentIds: ids })).body.data;
      const keys = (await sys(() => getPrismaClient().document.findMany({ where: { id: { in: ids } } }))).map((d) => d.storageKey);
      expect((await as(a).del(`/records/${rec.id}`)).status).toBe(204);
      expect((await as(a).get('/records')).body.data).toEqual([]);
      expect((await as(a).get(`/records/${rec.id}`)).status).toBe(404);
      expect((await as(a).patch(`/records/${rec.id}`, { title: 'back?' })).status).toBe(404);
      expect((await as(a).del(`/records/${rec.id}`)).status).toBe(404);
      for (const page of rec.pages) expect((await as(a).get(`/records/${rec.id}/pages/${page.id}/signed-url`)).status).toBe(404);
      // D3: the record row and the files are kept.
      const row = await sys(() => getPrismaClient().healthRecord.findUnique({ where: { id: rec.id } }));
      expect(row?.deletedAt).toBeInstanceOf(Date);
      for (const k of keys) expect((await storage.checkObjectExists(k, a.patientProfileId)).exists).toBe(true);
    });

    it('the old document routes stop serving a page of a deleted record', async () => {
      const ids = await uploadImages(a, 2);
      const rec = (await as(a).post('/records', { documentIds: ids })).body.data;
      expect((await as(a).get(`/documents/${ids[0]}/signed-url`)).status).toBe(200);
      await as(a).del(`/records/${rec.id}`);
      for (const id of ids) {
        const res = await as(a).get(`/documents/${id}/signed-url`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
        // Extraction reads bytes through the same service, so it is refused too.
        expect((await as(a).post('/prescriptions/extract-job', { documentId: id })).status).toBe(404);
      }
    });
  });

  describe('isolation (rules 3 and 4)', () => {
    it('answers 404 to the other patient on every record route, and malformed ids 404 too', async () => {
      const ids = await uploadImages(a, 1);
      const rec = (await as(a).post('/records', { documentIds: ids })).body.data;
      const page = rec.pages[0].id;
      const notFound = [
        await as(b).get(`/records/${rec.id}`),
        await as(b).patch(`/records/${rec.id}`, { title: 'hijack' }),
        await as(b).del(`/records/${rec.id}`),
        await as(b).get(`/records/${rec.id}/pages/${page}/signed-url`),
        await as(b).post('/records', { documentIds: ids }),
        await as(a).get('/records/not-a-uuid'),
        await as(a).patch('/records/not-a-uuid', { title: 'x' }),
        await as(a).del('/records/12345'),
        await as(a).get(`/records/${rec.id}/pages/not-a-uuid/signed-url`),
        await as(a).get(`/records/not-a-uuid/pages/${page}/signed-url`),
        await as(a).get(`/records/${crypto.randomUUID()}`),
        await as(a).get(`/records/${rec.id}/pages/${crypto.randomUUID()}/signed-url`),
      ];
      for (const r of notFound) {
        expect(r.status).toBe(404);
        expect(r.body.error.code).toBe('NOT_FOUND');
      }
      // A's record is untouched.
      const still = await as(a).get(`/records/${rec.id}`);
      expect(still.status).toBe(200);
      expect(still.body.data.titleIsDefault).toBe(true);
      expect((await as(b).get('/records')).body.data).toEqual([]);
    });

    it('needs a sign-in on every route', async () => {
      for (const [m, url] of [['get', '/records'], ['post', '/records'], ['get', `/records/${crypto.randomUUID()}`], ['patch', `/records/${crypto.randomUUID()}`], ['delete', `/records/${crypto.randomUUID()}`]] as const) {
        expect((await (request(app) as any)[m](`${API}${url}`)).status).toBe(401);
      }
    });
  });

  describe('no titles or file names in logs or audit rows (rule 8)', () => {
    it('writes audit rows with ids and action codes only, and logs nothing planted', async () => {
      const lines: string[] = [];
      const orig = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
      const grab = (chunk: any) => { lines.push(String(chunk)); };
      const logs = ['log', 'info', 'warn', 'error', 'debug'] as const;
      const saved = logs.map((l) => (console as any)[l]);
      logs.forEach((l) => { (console as any)[l] = (...args: unknown[]) => lines.push(args.map(String).join(' ')); });
      (process.stdout as any).write = (c: any, ...r: any[]) => { grab(c); return orig.out(c, ...r); };
      (process.stderr as any).write = (c: any, ...r: any[]) => { grab(c); return orig.err(c, ...r); };
      let rec: any;
      try {
        const id = await upload(a, makePng(7), 'image/png', PLANTED.filename);
        rec = (await as(a).post('/records', { documentIds: [id] })).body.data;
        await as(a).patch(`/records/${rec.id}`, { title: PLANTED.diagnosis });
        await as(a).get(`/records/${rec.id}/pages/${rec.pages[0].id}/signed-url`);
        await as(a).del(`/records/${rec.id}`);
      } finally {
        logs.forEach((l, i) => { (console as any)[l] = saved[i]; });
        (process.stdout as any).write = orig.out;
        (process.stderr as any).write = orig.err;
      }
      const audit = await sys(() => getPrismaClient().auditEvent.findMany({ where: { resourceType: 'HEALTH_RECORD' }, orderBy: { createdAt: 'asc' } }));
      expect(audit.map((r) => r.action)).toEqual(['HEALTH_RECORD_CREATED', 'HEALTH_RECORD_READING_QUEUED', 'HEALTH_RECORD_RENAMED', 'HEALTH_RECORD_DELETED']);
      for (const row of audit) {
        expect(row.userId).toBe(a.userId);
        expect(row.resourceId).toBe(rec.id);
        expect(Object.keys(row).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
      }
      const everything = JSON.stringify(audit) + lines.join('\n');
      for (const planted of [PLANTED.filename, PLANTED.diagnosis]) expect(everything).not.toContain(planted);
    });
  });
});
