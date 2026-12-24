import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import AdmZip from 'adm-zip';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { InMemoryMessageQueue } from '../src/modules/ai-extraction/message-queue.js';
import { MemoryExportStore, assertExportKey, exportKey } from '../src/modules/account/export/export-store.js';
import type { ExportService } from '../src/modules/account/export/service.js';
import { csv } from '../src/modules/account/export/builder.js';
import { validateProductionConfig } from '../src/config/env.js';
import { createPatient, sys, useDb } from './support/db.js';
import { API, PLANTED, seedPatientA, uploadDocument, type World, type PatientAResources } from './invariants/helpers.js';

// Plan v2 Phase 10 T3: "Download my data" (D8, D9, D16). Synthetic data only ("Asha Test", "Testmed A 500 mg").

useDb();

interface Ctx extends World {
  exports: MemoryExportStore;
  service: ExportService;
  clock: { now: Date };
  logs: string[];
}

async function build(opts: { queue?: InMemoryMessageQueue } = {}): Promise<Ctx> {
  const A = await createPatient();
  const B = await createPatient({ fullName: 'Ravi Test' });
  const storage = new MemoryStorageProvider();
  const exports = new MemoryExportStore();
  const clock = { now: new Date() };
  const app = createApp({ storageProvider: storage, readingProvider: new MockReadingProvider(), exportStore: exports, exportQueue: opts.queue, now: () => clock.now });
  const service = app.locals.exportService as ExportService;
  const logs: string[] = [];
  (service as unknown as { log: (l: string) => void }).log = (l: string) => logs.push(l);
  return { app, storage, A, B, exports, service, clock, logs, revokeAccess: async () => {}, grantAccess: async () => {} };
}

const as = (c: Ctx, token: string) => ({
  get: (url: string) => request(c.app).get(`${API}${url}`).set('Authorization', token),
  post: (url: string, body: object = {}) => request(c.app).post(`${API}${url}`).set('Authorization', token).send(body),
});

/** Asks for an export and waits for it to be built. Returns the ZIP. */
async function exportFor(c: Ctx, token: string, body: object = { includeGenetic: false }) {
  const r = await as(c, token).post('/account/exports', body);
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  await c.service.whenIdle();
  const latest = await as(c, token).get('/account/exports/latest');
  expect(latest.body.data.status).toBe('ready');
  const row = await sys(() => getPrismaClient().dataExport.findUniqueOrThrow({ where: { id: r.body.data.id } }));
  return { id: r.body.data.id as string, row, zip: new AdmZip(c.exports.read(row.storageKey!)!) };
}

/** A genetic report, saved and restricted (CLR-08), with one confirmed and one planted item. */
async function geneticRecord(c: Ctx): Promise<string> {
  const doc = await uploadDocument(c, c.A, 'genetic.pdf');
  const rec = await as(c, c.A.token).post('/records', { documentIds: [doc.documentId] });
  expect(rec.status).toBe(201);
  // A new record starts its reading in the background. Wait for it, so it never writes while the next test resets
  // the database (that overlap was a deadlock in CI).
  await (c.app.locals.readingService as { idle(): Promise<void> }).idle();
  await sys(() => getPrismaClient().healthRecord.update({ where: { id: rec.body.data.id }, data: { isRestricted: true, documentType: 'genetic_report', title: 'Planted-GENETIC-title' } }));
  return rec.body.data.id;
}

describe('Phase 10 T3: data export', () => {
  let c: Ctx;
  let res: PatientAResources;

  beforeEach(async () => {
    c = await build();
    res = await seedPatientA(c);
    await sys(() => getPrismaClient().emergencyContact.upsert({ where: { patientProfileId: c.A.patientProfileId }, create: { patientProfileId: c.A.patientProfileId, name: 'Ravi Test', relationship: 'Brother', phoneE164: '+919999000001' }, update: { name: 'Ravi Test' } }));
  });

  it('contains every D8 file, implants and the emergency contact included', async () => {
    const { zip } = await exportFor(c, c.A.token);
    const names = zip.getEntries().map((e) => e.entryName);
    for (const n of ['README.txt', 'summary.pdf', 'data/account.json', 'data/implants.json', 'data/emergency-contact.json', 'data/records.json', 'data/doses.json', 'data/consents.json', 'data/devices.json', 'data/account-pauses.json', 'csv/medicines.csv', 'csv/doses.csv', 'csv/implants.csv', 'csv/records.csv']) {
      expect(names, n).toContain(n);
    }
    expect(names.some((n) => /^files\/\d{4}-\d{2}-\d{2}_[a-z_]+_[0-9a-f]{8}\/page-01\.pdf$/.test(n))).toBe(true);
    // T01-20: a receipt reads back with its text hash and language (null on receipts made before the registry).
    for (const row of JSON.parse(zip.readAsText('data/consents.json'))) {
      expect(row).toHaveProperty('textSha256');
      expect(row).toHaveProperty('language');
    }
    expect(JSON.parse(zip.readAsText('data/implants.json'))[0].name).toBe('Testmed pacemaker A');
    expect(JSON.parse(zip.readAsText('data/emergency-contact.json')).name).toBe('Ravi Test');
    expect(zip.getEntry('summary.pdf')!.getData().subarray(0, 5).toString()).toBe('%PDF-');
    // No file is named from a title or an original filename.
    expect(names.join('\n')).not.toContain(PLANTED.filename.replace('.pdf', ''));
  });

  it('leaves genetic records out completely unless included, JSON rows too', async () => {
    const gid = await geneticRecord(c);
    const off = await exportFor(c, c.A.token);
    const all = off.zip.getEntries().map((e) => (e.isDirectory ? '' : e.entryName + '\n' + e.getData().toString('latin1'))).join('\n');
    expect(all).not.toContain(gid);
    expect(all).not.toContain('Planted-GENETIC-title');
    expect(off.zip.readAsText('README.txt')).toContain('1 genetic report was not included');
    expect(JSON.parse(off.zip.readAsText('data/export-info.json')).geneticRecordsLeftOut).toBe(1);

    await sys(() => getPrismaClient().dataExport.updateMany({ data: { requestedAt: new Date(Date.now() - 2 * 86_400_000) } }));
    const on = await exportFor(c, c.A.token, { includeGenetic: true });
    expect(on.zip.readAsText('data/records.json')).toContain(gid);
  });

  it('T1-07: a PDF that a genetic record was cut from is left out whole, unless genetic reports are included', async () => {
    const gid = await geneticRecord(c);
    const page = await sys(() => getPrismaClient().healthRecordPage.findFirstOrThrow({ where: { recordId: gid } }));
    const part = await sys(() => getPrismaClient().healthRecord.create({ data: { patientProfileId: c.A.patientProfileId, title: 'Testmed other part', splitFromRecordId: gid, savedAt: new Date() } }));
    await sys(() => getPrismaClient().healthRecordPage.create({ data: { recordId: part.id, patientProfileId: c.A.patientProfileId, documentId: page.documentId, position: 0, isSplitCopy: true, pdfPageFrom: 2, pdfPageTo: 2 } }));
    const partOf = (zip: AdmZip) => (JSON.parse(zip.readAsText('data/records.json')) as Array<{ id: string; files: string[]; pages: Array<{ file: string | null }> }>).find((r) => r.id === part.id)!;

    const off = await exportFor(c, c.A.token);
    expect(partOf(off.zip)).toMatchObject({ files: [], pages: [{ file: null }] });

    await sys(() => getPrismaClient().dataExport.updateMany({ data: { requestedAt: new Date(Date.now() - 2 * 86_400_000) } }));
    const on = await exportFor(c, c.A.token, { includeGenetic: true });
    expect(partOf(on.zip).pages[0]!.file).toMatch(/^files\//);
  });

  describe('EG-08: the fuller file', () => {
    const prisma = () => getPrismaClient();

    it('lists prescriptions, plan tasks and what was decided, with prescription lines kept inactive (rule 11)', async () => {
      const rec = res.readRecordId;
      await sys(() => prisma().recordTask.create({ data: { patientProfileId: c.A.patientProfileId, recordId: rec, kind: 'test', title: 'Testmed lab test', dedupeKey: 'test:testmed' } }));
      const { zip } = await exportFor(c, c.A.token);
      const rx = JSON.parse(zip.readAsText('data/prescriptions.json')) as Array<{ doctorName: string; items: Array<{ nameAsWritten: string; isActiveMedication: boolean }> }>;
      expect(rx.length).toBeGreaterThan(0);
      expect(rx[0]!.doctorName).toBe(PLANTED.doctor);
      expect(rx[0]!.items[0]!.nameAsWritten).toBe(PLANTED.drug);
      expect(rx[0]!.items[0]!.isActiveMedication).toBe(false);
      expect(JSON.parse(zip.readAsText('data/plan-tasks.json')).map((t: { title: string }) => t.title)).toContain('Testmed lab test');
      expect(zip.getEntry('data/reconcile.json')).toBeTruthy();
    });

    it('shows the AI provenance: provider, read time, what was read and what was kept', async () => {
      const { zip } = await exportFor(c, c.A.token);
      const records = JSON.parse(zip.readAsText('data/records.json')) as Array<{ id: string; reading: { provider: string | null; status: string } | null; notChecked?: { items: Array<{ detail: Record<string, { readByAi: string | null; yourValue: string | null; source: string }> }> } }>;
      const read = records.find((r) => r.id === res.readRecordId)!;
      expect(read.reading?.status).toBe('read');
      const detail = read.notChecked!.items.flatMap((i) => Object.values(i.detail));
      expect(detail.length).toBeGreaterThan(0);
      expect(detail.some((f) => typeof f.readByAi === 'string')).toBe(true);
      const processing = JSON.parse(zip.readAsText('data/processing.json')) as { processors: Array<{ name: string }>; aiReadings: unknown[] };
      expect(processing.processors.map((p) => p.name)).toContain('Amazon Web Services');
      expect(processing.aiReadings.length).toBeGreaterThan(0);
    });

    it('gives a split record a reference to the file it was cut from, not a second copy', async () => {
      const page = await sys(() => prisma().healthRecordPage.findFirstOrThrow({ where: { recordId: res.readRecordId } }));
      const split = await sys(() =>
        prisma().healthRecord.create({ data: { patientProfileId: c.A.patientProfileId, title: 'Testmed split part', splitFromRecordId: res.readRecordId, savedAt: new Date() } }),
      );
      await sys(() => prisma().healthRecordPage.create({ data: { recordId: split.id, patientProfileId: c.A.patientProfileId, documentId: page.documentId, position: 1, isSplitCopy: true, pdfPageFrom: 2, pdfPageTo: 3 } }));
      const { zip } = await exportFor(c, c.A.token);
      const records = JSON.parse(zip.readAsText('data/records.json')) as Array<{ id: string; files: string[]; pages: Array<{ file: string | null; splitCopy: boolean; pdfPageFrom: number | null; pdfPageTo: number | null }> }>;
      const orig = records.find((r) => r.id === res.readRecordId)!;
      const part = records.find((r) => r.id === split.id)!;
      expect(part.pages[0]).toMatchObject({ splitCopy: true, pdfPageFrom: 2, pdfPageTo: 3 });
      expect(part.pages[0]!.file).toBe(orig.files[0]);
      const names = zip.getEntries().map((e) => e.entryName).filter((n) => n.startsWith('files/'));
      expect(new Set(names).size).toBe(names.length);
    });

    it('adds local times next to UTC in JSON and CSV, and keeps calendar dates plain', async () => {
      const { zip } = await exportFor(c, c.A.token);
      const info = JSON.parse(zip.readAsText('data/export-info.json'));
      expect(info.timeZone).toBe('Asia/Kolkata');
      const doses = JSON.parse(zip.readAsText('data/doses.json')) as Array<Record<string, string>>;
      const d = doses.find((x) => x.id === res.intakeId)!;
      expect(d.occurredAt).toMatch(/Z$/);
      // T1-23: no user ids of whoever recorded a dose or reading (it can be a family member's).
      for (const file of ['data/doses.json', 'data/measurements.json']) expect(zip.readAsText(file)).not.toMatch(/recordedByUserId|createdByUserId|clientEntryId/);
      expect(d.occurredAtLocal).toMatch(/\+05:30$/);
      // The same instant: 5 h 30 min apart.
      const a = Date.parse(d.occurredAt!);
      const b = Date.parse(d.occurredAtLocal!);
      expect(b).toBe(Math.floor(a / 1000) * 1000);
      expect(Object.keys(d).some((k) => k === 'scheduledDateLocal')).toBe(false);
      expect(zip.readAsText('csv/doses.csv').split('\r\n')[0]).toContain('taken_or_recorded_at_local');
      expect(zip.readAsText('data/README-fields.txt')).toContain('xxxAtLocal');
      expect(zip.readAsText('README.txt')).toContain('Asia/Kolkata');
    });

    it('lists profiles this person manages, invites sent and blocked numbers (masked), and who acted', async () => {
      const grant = await sys(() =>
        prisma().profileGrant.create({ data: { patientProfileId: c.B.patientProfileId, granteeUserId: c.A.userId, role: 'MANAGER', accessLevel: 'VIEW', status: 'ACTIVE', consentMethod: 'ADULT_OTP', consentedAt: new Date(), grantedByUserId: c.B.userId, requesterDisplayName: 'Testmed Friend' } }),
      );
      await sys(() => prisma().profileGrantEvent.create({ data: { grantId: grant.id, patientProfileId: c.B.patientProfileId, actorUserId: c.A.userId, event: 'REQUESTED' } }));
      await sys(() => prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: c.A.userId, phoneHmac: 'h', phoneMasked: '+91 ••••• 00009', accessLevel: 'VIEW', expiresAt: new Date(Date.now() + 86_400_000) } }));
      void grant;
      await sys(() => prisma().profileBlockedNumber.create({ data: { patientProfileId: c.A.patientProfileId, phoneHmac: 'blocked-h', phoneMasked: '+91 ••••• 00008' } }));
      const { zip } = await exportFor(c, c.A.token);
      const access = JSON.parse(zip.readAsText('data/access.json'));
      expect(access.managing).toHaveLength(1);
      expect(access.managing[0]).toMatchObject({ profileName: 'Ravi Test', role: 'MANAGER', accessLevel: 'VIEW', yourLabel: 'Testmed Friend' });
      expect(JSON.stringify(access.managing)).not.toContain(c.B.patientProfileId);
      expect(access.invitesSent[0]).toMatchObject({ number: '+91 ••••• 00009', kind: 'ADULT_MANAGE' });
      expect(JSON.stringify(access)).not.toContain('"h"');
      expect(access.blockedNumbers[0].number).toBe('+91 ••••• 00008');
      // The other person's export lists the manager, and never leaks A's own numbers.
      const bExport = await exportFor(c, c.B.token);
      const bAccess = JSON.parse(bExport.zip.readAsText('data/access.json'));
      expect(bAccess.managers).toHaveLength(1);
      expect(bAccess.events[0]).toMatchObject({ event: 'REQUESTED', by: 'the manager' });
      expect(bAccess.blockedNumbers).toEqual([]);
      expect(bAccess.managing).toEqual([]);
    });
  });

  it('keeps unchecked reading values only under notChecked, never in the PDF or CSVs (rule 10)', async () => {
    const { zip } = await exportFor(c, c.A.token);
    const records = JSON.parse(zip.readAsText('data/records.json')) as Array<{ id: string; checked: unknown[]; notChecked?: { label: string; items: unknown[] } }>;
    const read = records.find((r) => r.id === res.readRecordId)!;
    expect(read.notChecked?.label).toBe('Read from your document. Not checked by you');
    expect(read.notChecked!.items.length).toBeGreaterThan(0);
    expect(read.checked).toEqual([]);
    const values = (read.notChecked!.items as Array<{ fields: Record<string, string | null> }>)
      .flatMap((i) => Object.values(i.fields))
      .filter((v): v is string => typeof v === 'string' && v.length > 5);
    expect(values.length).toBeGreaterThan(0);
    const csvText = zip.getEntries().filter((e) => e.entryName.startsWith('csv/')).map((e) => e.getData().toString('utf8')).join('\n');
    for (const v of values) expect(csvText, v).not.toContain(v);
  });

  it('exports only recorded doses: no made-up Not confirmed or Missed rows (rule 15)', async () => {
    const { zip } = await exportFor(c, c.A.token);
    const doses = JSON.parse(zip.readAsText('data/doses.json')) as Array<{ id: string; status: string }>;
    const recorded = await sys(() => getPrismaClient().intakeEntry.count({ where: { patientProfileId: c.A.patientProfileId } }));
    expect(doses).toHaveLength(recorded);
    expect(doses.map((d) => d.id)).toContain(res.intakeId);
    expect(zip.readAsText('csv/doses.csv')).not.toMatch(/NOT_CONFIRMED|Not confirmed/);
  });

  it('signs the download for 900 s or less with the attachment name, and stores keys in the exact pattern', async () => {
    const { id, row } = await exportFor(c, c.A.token);
    expect(row.storageKey).toBe(`exports/${c.A.patientProfileId}/${id}`);
    expect(() => assertExportKey(row.storageKey!, c.A.patientProfileId)).not.toThrow();
    const u = await as(c, c.A.token).get(`/account/exports/${id}/download-url`);
    expect(u.status).toBe(200);
    expect(u.body.data.expiresInSeconds).toBeLessThanOrEqual(900);
    const url = new URL(u.body.data.url);
    expect(Number(url.searchParams.get('expires'))).toBeLessThanOrEqual(900);
    expect(url.searchParams.get('response-content-disposition')).toMatch(/^attachment; filename="ayoreni-export-\d{4}-\d{2}-\d{2}\.zip"$/);
    expect(u.headers['cache-control']).toBe('no-store');
  });

  it('expires a file after 7 days: 410 and the object is gone', async () => {
    const { id, row } = await exportFor(c, c.A.token);
    c.clock.now = new Date(Date.now() + 7 * 86_400_000 + 60_000);
    const u = await as(c, c.A.token).get(`/account/exports/${id}/download-url`);
    expect(u.status).toBe(410);
    expect(u.body.error.code).toBe('EXPORT_EXPIRED');
    expect(c.exports.read(row.storageKey!)).toBeUndefined();
    expect((await as(c, c.A.token).get('/account/exports/latest')).body.data.status).toBe('expired');
  });

  it("answers 404 for another patient's export id and for a malformed one (rule 4)", async () => {
    const { id } = await exportFor(c, c.A.token);
    expect((await as(c, c.B.token).get(`/account/exports/${id}/download-url`)).status).toBe(404);
    expect((await as(c, c.A.token).get('/account/exports/not-a-uuid/download-url')).status).toBe(404);
    expect((await as(c, c.A.token).get(`/account/exports/${crypto.randomUUID()}/download-url`)).status).toBe(404);
    expect((await as(c, c.B.token).get('/account/exports/latest')).status).toBe(404);
  });

  it('refuses a second request while one is running (409) and a fourth in a day (429)', async () => {
    const q = new InMemoryMessageQueue();
    const s = await build({ queue: q });
    const first = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
    expect(first.status).toBe(202);
    const again = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('EXPORT_IN_PROGRESS');
    // The queue carries the export id only.
    const [msg] = await q.receive({ maxMessages: 1 });
    expect(JSON.parse(msg!.body)).toEqual({ exportId: first.body.data.id });
    await s.service.build(first.body.data.id);
    for (let i = 0; i < 2; i++) {
      const r = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
      expect(r.status).toBe(202);
      await s.service.build(r.body.data.id);
    }
    const fourth = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('RATE_LIMITED');
  });

  it('lets a redelivered message take over a build abandoned mid-way, and never a live one', async () => {
    const q = new InMemoryMessageQueue();
    const s = await build({ queue: q });
    const r = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
    const id = r.body.data.id as string;
    // The process claimed it, then stopped: a building row with no file.
    await sys(() => getPrismaClient().dataExport.update({ where: { id }, data: { status: 'building', startedAt: new Date(s.clock.now.getTime() - 60_000) } }));
    await s.service.build(id);
    expect((await sys(() => getPrismaClient().dataExport.findUniqueOrThrow({ where: { id } }))).status).toBe('building');
    // Fifteen minutes on, SQS delivers the message again and the build completes.
    s.clock.now = new Date(s.clock.now.getTime() + 15 * 60_000);
    await s.service.build(id);
    expect((await as(s, s.A.token).get('/account/exports/latest')).body.data.status).toBe('ready');
  });

  it('does not let an abandoned build or a lost request block the person for good', async () => {
    const q = new InMemoryMessageQueue();
    const s = await build({ queue: q });
    const r = await as(s, s.A.token).post('/account/exports', { includeGenetic: false });
    await sys(() => getPrismaClient().dataExport.update({ where: { id: r.body.data.id }, data: { status: 'building', startedAt: s.clock.now } }));
    expect((await as(s, s.A.token).post('/account/exports', { includeGenetic: false })).status).toBe(409);
    s.clock.now = new Date(s.clock.now.getTime() + 11 * 60_000);
    expect((await as(s, s.A.token).post('/account/exports', { includeGenetic: false })).status).toBe(202);
    expect((await sys(() => getPrismaClient().dataExport.findUniqueOrThrow({ where: { id: r.body.data.id } }))).status).toBe('failed');
  });

  it('marks the request failed when the queue refuses it, so asking again works', async () => {
    const q = new InMemoryMessageQueue();
    const s = await build({ queue: q });
    const send = q.send.bind(q);
    q.send = async () => {
      throw new Error('queue unavailable');
    };
    expect((await as(s, s.A.token).post('/account/exports', { includeGenetic: false })).status).toBe(500);
    expect((await as(s, s.A.token).get('/account/exports/latest')).body.data.status).toBe('failed');
    q.send = send;
    expect((await as(s, s.A.token).post('/account/exports', { includeGenetic: false })).status).toBe(202);
  });

  it('rejects unknown body keys, patientProfileId included (rule 3)', async () => {
    const r = await as(c, c.A.token).post('/account/exports', { includeGenetic: false, patientProfileId: c.B.patientProfileId });
    expect(r.status).toBe(400);
    expect((await as(c, c.A.token).post('/account/exports', {})).status).toBe(400);
  });

  it('estimates the stored files plus 5%, and counts genetic records apart', async () => {
    await geneticRecord(c);
    const e = await as(c, c.A.token).get('/account/export/estimate');
    expect(e.status).toBe(200);
    const docs = await sys(() => getPrismaClient().healthRecordPage.findMany({ where: { patientProfileId: c.A.patientProfileId, isSplitCopy: false, record: { isRestricted: false } }, include: { document: true } }));
    const sum = docs.reduce((n, p) => n + p.document.fileSizeBytes, 0);
    expect(e.body.data.sizeBytes).toBe(Math.ceil(sum * 1.05));
    expect(e.body.data.includesGeneticCount).toBe(1);
  });

  it('creates one generic "file is ready" item, done once downloaded', async () => {
    const { id } = await exportFor(c, c.A.token);
    const items = await sys(() => getPrismaClient().notification.findMany({ where: { patientProfileId: c.A.patientProfileId, type: 'download_ready' } }));
    expect(items).toHaveLength(1);
    expect(items[0]!.params).toEqual({});
    const feed = await as(c, c.A.token).get('/notifications');
    expect(JSON.stringify(feed.body)).toContain('Your Ayoreni file is ready');
    await as(c, c.A.token).get(`/account/exports/${id}/download-url`);
    const after = await sys(() => getPrismaClient().notification.findFirstOrThrow({ where: { patientProfileId: c.A.patientProfileId, type: 'download_ready' } }));
    expect(after.doneReason).toBe('downloaded');
  });

  it('logs ids, codes, bytes and times only: no file names, titles or contents (rule 8)', async () => {
    await geneticRecord(c);
    await exportFor(c, c.A.token, { includeGenetic: true });
    const text = c.logs.join('\n');
    expect(c.logs.length).toBeGreaterThan(0);
    for (const v of Object.values(PLANTED)) expect(text).not.toContain(v);
    expect(text).not.toContain('Planted-GENETIC-title');
    for (const line of c.logs) expect(line).toMatch(/^export [0-9a-f-]{36} (queued|ready bytes=\d+ ms=\d+|failed code=\w+ ms=\d+)$/);
    const audits = await sys(() => getPrismaClient().auditEvent.findMany({ where: { resourceType: 'DATA_EXPORT' } }));
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) expect(JSON.stringify(a)).not.toMatch(/Planted|Testmed/);
  });

  it('marks a build that cannot store its file as failed, and allows asking again', async () => {
    c.exports.failNextPut = true;
    const r = await as(c, c.A.token).post('/account/exports', { includeGenetic: false });
    await c.service.whenIdle();
    expect((await as(c, c.A.token).get('/account/exports/latest')).body.data.status).toBe('failed');
    expect((await as(c, c.A.token).get(`/account/exports/${r.body.data.id}/download-url`)).status).toBe(409);
    expect((await as(c, c.A.token).post('/account/exports', { includeGenetic: false })).status).toBe(202);
  });
});

describe('Phase 10 T3: export keys and config', () => {
  it('accepts only exports/<this patient>/<uuid>', () => {
    const pid = crypto.randomUUID();
    const id = crypto.randomUUID();
    expect(exportKey(pid, id)).toBe(`exports/${pid}/${id}`);
    for (const bad of [`exports/${crypto.randomUUID()}/${id}`, `documents/${pid}/${id}`, `exports/${pid}/${id}.zip`, `exports/${pid}/../${id}`, `exports/${pid.toUpperCase()}/${id}`, `exports/${pid}/`]) {
      expect(() => assertExportKey(bad, pid), bad).toThrow();
    }
    expect(() => exportKey('nope', id)).toThrow();
  });

  it('neutralises spreadsheet formulas in CSV cells', () => {
    expect(csv(['a'], [['=HYPERLINK("x")'], ['-1+2'], ['plain, "quoted"']])).toBe('a\r\n"\'=HYPERLINK(""x"")"\r\n\'-1+2\r\n"plain, ""quoted"""\r\n');
  });

  it('validateProductionConfig refuses EXPORT_MODE=sqs without a real queue URL, and still fails closed', () => {
    const base = { NODE_ENV: 'production', EXPORT_MODE: 'sqs', EXPORTS_QUEUE_URL: 'http://localhost/q' };
    const out = (() => {
      try {
        validateProductionConfig(base as never);
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    })();
    expect(out ?? '').toContain('EXPORTS_QUEUE_URL');
  });
});

describe('Phase 10 T3: deletion waiting for the file (D3)', () => {
  it('shows deletionWaiting while a for-deletion export exists, until Cancel Deletion', async () => {
    const c = await build();
    // The mock-token account has no phone session, so read the service directly.
    expect(await c.service.deletionWaiting(c.A.userId)).toBeNull();
    const r = await as(c, c.A.token).post('/account/exports', { includeGenetic: false, forDeletion: true });
    expect(r.status).toBe(202);
    await c.service.whenIdle();
    expect(await c.service.deletionWaiting(c.A.userId)).toEqual({ exportId: r.body.data.id });
    expect((await as(c, c.A.token).post('/account/deletion/cancel-waiting')).status).toBe(200);
    expect(await c.service.deletionWaiting(c.A.userId)).toBeNull();
  });
});
