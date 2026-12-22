/**
 * Side track D, B2: the exact-copy answer on confirm-upload, GET /records/:id/links, and remindersOn on reconcile
 * medicine lines. Synthetic data only ("Asha Test", "Testmed A 500 mg").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { defaultRecordTitle } from '../src/modules/records/records.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';

/** A valid 64x64 grey PNG; a different seed gives different bytes. */
function makePng(seed = 0): Buffer {
  const crc = (buf: Buffer) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(zlib.crc32(buf) >>> 0);
    return c;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([len, body, crc(body)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(64, 4);
  ihdr[8] = 8;
  const rows = Buffer.alloc(64 * 65, seed % 256);
  for (let y = 0; y < 64; y++) rows[y * 65] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

describe('B2: exact-copy answer, linked records, reminders on medicine lines', () => {
  useDb();
  let app: Express;
  let storage: MemoryStorageProvider;
  let a: TestPatient;
  let b: TestPatient;
  const prisma = () => getPrismaClient();

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage, readingAutoStart: false });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    patch: (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', p.token).send(body),
  });

  /** The real three steps; returns the confirm-upload reply data. */
  async function confirmUpload(p: TestPatient, bytes: Buffer) {
    const intent = await as(p).post('/documents/upload-intent', { filename: 'scan.png', mimeType: 'image/png', fileSizeBytes: bytes.length });
    expect(intent.status).toBe(200);
    const storageKey: string = intent.body.data.storageKey;
    await storage.putObject(storageKey, p.patientProfileId, bytes, 'image/png');
    const res = await as(p).post('/documents/confirm-upload', { storageKey, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    expect(res.status).toBe(201);
    return res.body.data;
  }

  /** A record of the given pages, created through the API and then saved the way the person's save does. */
  async function savedRecord(p: TestPatient, seeds: number[], opts: Record<string, unknown> = {}): Promise<string> {
    const ids: string[] = [];
    for (const s of seeds) ids.push((await confirmUpload(p, makePng(s))).id);
    const res = await as(p).post('/records', { documentIds: ids });
    expect(res.status).toBe(201);
    await sys(() => prisma().healthRecord.update({ where: { id: res.body.data.id }, data: { savedAt: new Date('2026-12-05T10:00:00Z'), ...opts } }));
    return res.body.data.id;
  }

  describe('1. exact copy on confirm-upload', () => {
    it('names the saved record when the same patient uploads the same bytes', async () => {
      const recordId = await savedRecord(a, [1, 2], { documentType: 'laboratory_report', documentDate: new Date('2026-11-20T00:00:00Z') });
      const again = await confirmUpload(a, makePng(2));
      expect(again.duplicateOf).toEqual({
        recordId,
        title: defaultRecordTitle(new Date((await as(a).get(`/records/${recordId}`)).body.data.createdAt)),
        documentType: 'laboratory_report',
        documentDate: '2026-11-20',
        savedAt: '2026-12-05T10:00:00.000Z',
        pageCount: 2,
      });
      // The upload itself is unchanged and not blocked: it can still be made into a record.
      expect(again.status).toBe('UPLOADED');
      expect((await as(a).post('/records', { documentIds: [again.id] })).status).toBe(201);
    });

    it('uses the title the person gave it', async () => {
      const recordId = await savedRecord(a, [3]);
      await as(a).patch(`/records/${recordId}`, { title: 'Blood test, Testmed Lab' });
      expect((await confirmUpload(a, makePng(3))).duplicateOf).toMatchObject({ recordId, title: 'Blood test, Testmed Lab', documentType: null, documentDate: null, pageCount: 1 });
    });

    it('says nothing for different bytes, and the field is absent', async () => {
      await savedRecord(a, [4]);
      const other = await confirmUpload(a, makePng(5));
      expect('duplicateOf' in other).toBe(false);
    });

    it('never names another patient\'s record (rule 4)', async () => {
      await savedRecord(a, [6]);
      const theirs = await confirmUpload(b, makePng(6));
      expect('duplicateOf' in theirs).toBe(false);
      expect(JSON.stringify(theirs)).not.toContain(a.patientProfileId);
    });

    it('ignores a deleted record, and one that is not saved yet', async () => {
      const gone = await savedRecord(a, [7]);
      await sys(() => prisma().healthRecord.update({ where: { id: gone }, data: { deletedAt: new Date() } }));
      expect('duplicateOf' in (await confirmUpload(a, makePng(7)))).toBe(false);

      const doc = await confirmUpload(a, makePng(8));
      expect((await as(a).post('/records', { documentIds: [doc.id] })).status).toBe(201); // created, never saved
      expect('duplicateOf' in (await confirmUpload(a, makePng(8)))).toBe(false);
    });

    it('names a restricted record the way the list does, without its date', async () => {
      const recordId = await savedRecord(a, [9], { documentType: 'genetic_report', isRestricted: true, documentDate: new Date('2026-11-20T00:00:00Z') });
      expect((await confirmUpload(a, makePng(9))).duplicateOf).toMatchObject({ recordId, title: 'Restricted record', documentDate: null });
    });

    it('does not change the other upload answers', async () => {
      const first = await confirmUpload(a, makePng(10));
      expect(Object.keys(first).sort()).toEqual(['id', 'imageHeight', 'imageWidth', 'kind', 'mimeType', 'fileSizeBytes', 'originalFilename', 'patientProfileId', 'sha256Checksum', 'status', 'storageKey', 'updatedAt', 'uploadedAt'].sort());
    });
  });

  describe('2. GET /records/:id/links', () => {
    const rec = async (p: TestPatient, extra: Record<string, unknown> = {}) => {
      const id = crypto.randomUUID();
      await sys(() => prisma().healthRecord.create({ data: { id, patientProfileId: p.patientProfileId, savedAt: new Date(), ...extra } }));
      return id;
    };
    const condition = async (p: TestPatient, recordIds: string[], extra: Record<string, unknown> = {}) => {
      const id = crypto.randomUUID();
      await sys(async () => {
        await prisma().condition.create({ data: { id, patientProfileId: p.patientProfileId, nameAsTyped: 'Testcondition', status: 'CURRENT', certainty: 'CONFIRMED', ...extra } });
        for (const recordId of recordIds) await prisma().conditionRecordLink.create({ data: { patientProfileId: p.patientProfileId, conditionId: id, recordId } });
      });
      return id;
    };
    const decide = async (p: TestPatient, recordId: string, courseId: string) => {
      await sys(async () => {
        const readingId = crypto.randomUUID();
        const itemId = crypto.randomUUID();
        await prisma().recordReading.create({ data: { id: readingId, recordId, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: 'prescription', contentRead: true } });
        await prisma().recordReadingItem.create({ data: { id: itemId, readingId, recordId, patientProfileId: p.patientProfileId, groupKey: 'medicines', kind: 'medicine', position: 0, state: 'confirmed' } });
        await prisma().reconcileDecision.create({ data: { patientProfileId: p.patientProfileId, recordId, itemId, decision: 'track', courseId } });
      });
    };
    const course = async (p: TestPatient) => {
      const id = crypto.randomUUID();
      await sys(() => prisma().course.create({ data: { id, patientProfileId: p.patientProfileId, kind: 'medicine', nameAsWritten: 'Testmed A' } }));
      return id;
    };
    const links = async (p: TestPatient, id: string) => {
      const res = await as(p).get(`/records/${id}/links`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data as Array<{ recordId: string; title: string; documentType: string | null; documentDate: string | null; relation: string }>;
    };

    it('is empty for a record with no links', async () => {
      expect(await links(a, await rec(a))).toEqual([]);
    });

    it('lists versions, splits, shared conditions and shared medicines, each from this record\'s side', async () => {
      const old = await rec(a, { title: 'Old copy', documentType: 'laboratory_report', documentDate: new Date('2026-10-01T00:00:00Z') });
      const cur = await rec(a, { documentType: 'laboratory_report', previousVersionId: old, splitFromRecordId: null });
      const next = await rec(a, { title: 'Newer copy', previousVersionId: cur });
      const parent = await rec(a, { title: 'Mixed file' });
      const piece = await rec(a, { title: 'Piece', splitFromRecordId: cur });
      await sys(() => prisma().healthRecord.update({ where: { id: cur }, data: { splitFromRecordId: parent } }));
      const sharedCondition = await rec(a, { title: 'Clinic note', documentType: 'consultation', documentDate: new Date('2026-11-02T00:00:00Z') });
      await condition(a, [cur, sharedCondition]);
      const sameDrug = await rec(a, { title: 'Refill', documentType: 'prescription', documentDate: new Date('2026-12-01T00:00:00Z') });
      const courseId = await course(a);
      await decide(a, cur, courseId);
      await decide(a, sameDrug, courseId);

      const got = await links(a, cur);
      expect(got.map((l) => [l.relation, l.recordId])).toEqual([
        ['previous_version', old],
        ['newer_version', next],
        ['split_from', parent],
        ['split_into', piece],
        ['same_condition', sharedCondition],
        ['same_medicine', sameDrug],
      ]);
      expect(got[0]).toEqual({ recordId: old, title: 'Old copy', documentType: 'laboratory_report', documentDate: '2026-10-01', relation: 'previous_version' });
      // The other side sees the mirror relation.
      expect((await links(a, old)).map((l) => [l.relation, l.recordId])).toEqual([['newer_version', cur]]);
      expect((await links(a, sameDrug)).map((l) => [l.relation, l.recordId])).toEqual([['same_medicine', cur]]);
    });

    it('uses the default title when the person never renamed, and one condition source counts', async () => {
      const x = await rec(a);
      const y = await rec(a);
      const cid = await condition(a, [x]);
      await sys(() => prisma().condition.update({ where: { id: cid }, data: { sourceRecordId: y } }));
      const got = await links(a, x);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ recordId: y, relation: 'same_condition', documentType: null, documentDate: null });
      expect(got[0]!.title).toMatch(/^Health record · \d{1,2} [A-Z][a-z]{2} \d{4}$/);
    });

    it('leaves out deleted and unsaved records, and a removed condition', async () => {
      const x = await rec(a);
      const deleted = await rec(a, { previousVersionId: x, deletedAt: new Date() });
      const unsaved = await rec(a, { splitFromRecordId: x, savedAt: null });
      const viaGone = await rec(a);
      await condition(a, [x, viaGone, deleted], { deletedAt: new Date() });
      expect(await links(a, x)).toEqual([]);
    });

    it('names a restricted record as the list does, without its date', async () => {
      const x = await rec(a);
      await rec(a, { previousVersionId: x, title: 'Genetic result', isRestricted: true, documentType: 'genetic_report', documentDate: new Date('2026-11-20T00:00:00Z') });
      const got = await links(a, x);
      expect(got).toEqual([{ recordId: got[0]!.recordId, title: 'Restricted record', documentType: 'genetic_report', documentDate: null, relation: 'newer_version' }]);
      expect(JSON.stringify(got)).not.toContain('Genetic result');
    });

    it('never links across patients, and answers 404 for another patient\'s, a deleted, an unknown or a malformed id', async () => {
      const mine = await rec(a);
      const theirs = await rec(b);
      // A forged cross-patient pointer (it cannot be made through the API) is still never shown.
      await sys(() => prisma().healthRecord.update({ where: { id: mine }, data: { previousVersionId: theirs } }));
      expect(await links(a, mine)).toEqual([]);
      expect((await as(a).get(`/records/${theirs}/links`)).status).toBe(404);
      expect((await as(b).get(`/records/${mine}/links`)).status).toBe(404);
      expect((await as(a).get(`/records/${crypto.randomUUID()}/links`)).status).toBe(404);
      expect((await as(a).get('/records/not-a-uuid/links')).status).toBe(404);
      const gone = await rec(a, { deletedAt: new Date() });
      expect((await as(a).get(`/records/${gone}/links`)).status).toBe(404);
      const noToken = await request(app).get(`${API}/records/${mine}/links`);
      expect(noToken.status).toBe(401);
    });
  });

  describe('3. remindersOn on reconcile medicine lines', () => {
    async function prescription(p: TestPatient, names: string[]) {
      const recordId = crypto.randomUUID();
      const readingId = crypto.randomUUID();
      const itemIds: string[] = [];
      await sys(async () => {
        await prisma().healthRecord.create({ data: { id: recordId, patientProfileId: p.patientProfileId, documentType: 'prescription', typeConfirmedAt: new Date(), savedAt: new Date(), documentDate: new Date('2026-12-01T00:00:00Z') } });
        await prisma().recordReading.create({ data: { id: readingId, recordId, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: 'prescription', contentRead: true, completedAt: new Date() } });
        for (const [position, name] of names.entries()) {
          const id = crypto.randomUUID();
          itemIds.push(id);
          const f = { medicineName: name, strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral' };
          await prisma().recordReadingItem.create({
            data: {
              id, readingId, recordId, patientProfileId: p.patientProfileId, groupKey: 'medicines', kind: 'medicine', position, sourcePage: 1, state: 'confirmed',
              fields: { create: Object.entries(f).map(([key, value], i) => ({ recordId, patientProfileId: p.patientProfileId, key, position: i, asWritten: value, readValue: value, source: 'read', unclear: false })) },
            },
          });
        }
      });
      return recordId;
    }
    const lines = async (p: TestPatient, recordId: string) => {
      const res = await as(p).get(`/records/${recordId}/reconcile`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return Object.fromEntries((res.body.data.medicines as any[]).map((m) => [m.name, m])) as Record<string, any>;
    };
    const decideAll = (p: TestPatient, recordId: string, byName: Record<string, any>, decisions: Record<string, object>) =>
      as(p).post(`/records/${recordId}/reconcile/confirm`, {
        idempotencyKey: crypto.randomUUID(),
        decisions: Object.entries(decisions).map(([name, d]) => ({ lineId: byName[name].lineId, basis: byName[name].basis, currentUse: 'yes', ...d })),
      });

    it('shows the switch of the tracked course\'s current schedule, and nothing for lines that are not tracked', async () => {
      const recordId = await prescription(a, ['Testmed A', 'Testmed B', 'Testmed C', 'Testmed D']);
      const before = await lines(a, recordId);
      expect(Object.values(before).every((l) => !('remindersOn' in l))).toBe(true);

      const res = await decideAll(a, recordId, before, {
        'Testmed A': { decision: 'track', schedule: { times: ['09:00'], remindersOn: true } },
        'Testmed B': { decision: 'track', schedule: { times: ['10:00'], remindersOn: false } },
        'Testmed C': { decision: 'record_only' },
        'Testmed D': { decision: 'decide_later' },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await lines(a, recordId);
      expect(after['Testmed A'].remindersOn).toBe(true);
      expect(after['Testmed B'].remindersOn).toBe(false);
      expect('remindersOn' in after['Testmed C']).toBe(false); // "Prescribed, not started": no schedule yet
      expect('remindersOn' in after['Testmed D']).toBe(false);

      // It follows the course's current schedule version.
      const courseB = after['Testmed B'].decision.courseId;
      expect((await as(a).patch(`/courses/${courseB}/reminders`, { remindersOn: true })).status).toBe(200);
      expect((await lines(a, recordId))['Testmed B'].remindersOn).toBe(true);
      const courseA = after['Testmed A'].decision.courseId;
      expect((await as(a).patch(`/courses/${courseA}/reminders`, { remindersOn: false })).status).toBe(200);
      expect((await lines(a, recordId))['Testmed A'].remindersOn).toBe(false);
    });

    it('keeps every existing field of a line', async () => {
      const recordId = await prescription(a, ['Testmed A']);
      const line = (await lines(a, recordId))['Testmed A'];
      expect(Object.keys(line)).toEqual(expect.arrayContaining(['lineId', 'position', 'sourcePage', 'name', 'fields', 'asNeeded', 'ready', 'labels', 'hasSafetyLabel', 'allowedDecisions', 'matches', 'comparison', 'currentUse', 'requires', 'decision', 'basis']));
    });

    it('never shows another patient\'s course schedule', async () => {
      const recordId = await prescription(a, ['Testmed A']);
      const line = (await lines(a, recordId))['Testmed A'];
      // A forged decision that points at the other patient's course is never read through.
      const theirCourse = crypto.randomUUID();
      await sys(async () => {
        await prisma().course.create({ data: { id: theirCourse, patientProfileId: b.patientProfileId, kind: 'medicine', nameAsWritten: 'Testmed A' } });
        await prisma().scheduleVersion.create({ data: { courseId: theirCourse, patientProfileId: b.patientProfileId, version: 1, timesOfDay: ['08:00'], daysOfWeek: [], startDate: new Date('2026-12-01T00:00:00Z'), remindersOn: true } });
        await prisma().reconcileDecision.create({ data: { patientProfileId: a.patientProfileId, recordId, itemId: line.lineId, decision: 'link', courseId: theirCourse } });
      });
      expect('remindersOn' in (await lines(a, recordId))['Testmed A']).toBe(false);
    });
  });
});
