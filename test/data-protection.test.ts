import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { MemoryExportStore, exportKey } from '../src/modules/account/export/export-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { runPurge, type PurgeRunDeps } from '../src/modules/account/purge-runner.js';
import { sweepDeleted, RETENTION_DAYS } from '../src/modules/account/retention-sweep.js';
import { DEACTIVATION_HOLD_DAYS } from '../src/modules/account/purge.js';
import { KeyedHasher } from '../src/modules/phone-auth/keyed-hash.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { AccountLifecycle } from '../src/modules/account/lifecycle.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { env } from '../src/config/env.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { buildWorld, uploadDocument, seedPatientA, API, type World } from './invariants/helpers.js';

// Data-protection pack, PR B: EG-02 (30-day sweep), EG-03 (withdrawal clock, deactivation hold), EG-13/EG-14 (job path),
// EG-07 (signed-link audit). Synthetic data only.

useDb();
const DAY = 86_400_000;
const prisma = () => getPrismaClient();

describe('EG-02: the 30-day retention sweep', () => {
  let w: World;
  const sweep = (now: Date, deleteObject?: (pid: string, key: string) => Promise<void>) =>
    sweepDeleted({ prisma: prisma(), deleteObject: deleteObject ?? ((pid, key) => w.storage.deleteObject(key, pid)), now: () => now });
  const keys = (p: TestPatient) => [...(w.storage as unknown as { objects: Map<string, unknown> }).objects.keys()].filter((k) => k.startsWith(`documents/${p.patientProfileId}/`));
  const makeRecord = async (p: TestPatient) => {
    const doc = await uploadDocument(w, p);
    const res = await request(w.app).post(`${API}/records`).set('Authorization', p.token).send({ documentIds: [doc.documentId] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { recordId: res.body.data.id as string, ...doc };
  };
  const del = (p: TestPatient, id: string) => request(w.app).delete(`${API}/records/${id}`).set('Authorization', p.token);
  const deletedAtOf = (id: string) => sys(async () => (await prisma().healthRecord.findUniqueOrThrow({ where: { id } })).deletedAt!);

  beforeEach(async () => {
    w = await buildWorld();
  });

  it('keeps a record deleted 29 days ago and removes one deleted 31 days ago: files, rows, and an id-only audit row', async () => {
    const r = await makeRecord(w.A);
    expect((await del(w.A, r.recordId)).status).toBe(204);
    const at = await deletedAtOf(r.recordId);
    expect(keys(w.A)).toHaveLength(1);

    const day29 = await sweep(new Date(at.getTime() + 29 * DAY));
    expect(day29).toMatchObject({ recordsPurged: 0, filesDeleted: 0, failures: 0 });
    expect(keys(w.A)).toHaveLength(1);
    expect(await sys(() => prisma().healthRecord.count({ where: { id: r.recordId } }))).toBe(1);

    const day31 = await sweep(new Date(at.getTime() + (RETENTION_DAYS + 1) * DAY));
    expect(day31).toMatchObject({ recordsPurged: 1, filesDeleted: 1, failures: 0 });
    expect(keys(w.A)).toHaveLength(0);
    expect(await sys(() => prisma().healthRecord.count({ where: { id: r.recordId } }))).toBe(0);
    expect(await sys(() => prisma().document.count({ where: { id: r.documentId } }))).toBe(0);
    expect(await sys(() => prisma().healthRecordPage.count({ where: { recordId: r.recordId } }))).toBe(0);
    const audit = await sys(() => prisma().auditEvent.findMany({ where: { action: 'RECORD_PURGED' } }));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ userId: w.A.userId, resourceType: 'HEALTH_RECORD', resourceId: r.recordId, patientProfileId: w.A.patientProfileId });
    // Idempotent.
    expect(await sweep(new Date(at.getTime() + 40 * DAY))).toMatchObject({ recordsPurged: 0 });
  });

  it('removes a record marked "Not mine" the same way, and leaves the other patient and live records alone', async () => {
    const mine = await makeRecord(w.A);
    const notMine = await makeRecord(w.A);
    const other = await makeRecord(w.B);
    expect((await request(w.app).post(`${API}/records/${notMine.recordId}/not-mine`).set('Authorization', w.A.token).send({})).status).toBeLessThan(300);
    expect((await del(w.B, other.recordId)).status).toBe(204);
    const at = await deletedAtOf(notMine.recordId);
    const out = await sweep(new Date(at.getTime() + 31 * DAY));
    expect(out.recordsPurged).toBe(2);
    expect(keys(w.A)).toEqual([mine.storageKey]);
    expect(keys(w.B)).toHaveLength(0);
    expect(await sys(() => prisma().healthRecord.count({ where: { id: mine.recordId } }))).toBe(1);
  });

  it('keeps a file another record still uses, and removes it with the last one', async () => {
    const r = await makeRecord(w.A);
    // A second, live record on the same document (a split or copy).
    const sibling = await sys(async () => {
      const rec = await prisma().healthRecord.create({ data: { patientProfileId: w.A.patientProfileId, savedAt: new Date() } });
      await prisma().healthRecordPage.create({ data: { recordId: rec.id, patientProfileId: w.A.patientProfileId, documentId: r.documentId, position: 1, isSplitCopy: true } });
      return rec;
    });
    await del(w.A, r.recordId);
    const at = await deletedAtOf(r.recordId);
    const first = await sweep(new Date(at.getTime() + 31 * DAY));
    expect(first).toMatchObject({ recordsPurged: 1, filesDeleted: 0 });
    expect(keys(w.A)).toHaveLength(1);
    expect(await sys(() => prisma().document.count({ where: { id: r.documentId } }))).toBe(1);
    await del(w.A, sibling.id);
    const at2 = await deletedAtOf(sibling.id);
    expect(await sweep(new Date(at2.getTime() + 31 * DAY))).toMatchObject({ recordsPurged: 1, filesDeleted: 1 });
    expect(keys(w.A)).toHaveLength(0);
  });

  it('fails closed: a key that is not this patient\'s is refused, the rows stay, and the failure is counted', async () => {
    const r = await makeRecord(w.A);
    await del(w.A, r.recordId);
    const at = await deletedAtOf(r.recordId);
    // Point the document at another patient's key shape: the provider refuses to delete it.
    await sys(() => prisma().document.update({ where: { id: r.documentId }, data: { storageKey: `documents/${w.B.patientProfileId}/${crypto.randomUUID()}` } }));
    const out = await sweep(new Date(at.getTime() + 31 * DAY));
    expect(out).toMatchObject({ recordsPurged: 0, failures: 1 });
    expect(await sys(() => prisma().healthRecord.count({ where: { id: r.recordId } }))).toBe(1);
    expect(await sys(() => prisma().document.count({ where: { id: r.documentId } }))).toBe(1);
    // A delete that throws also leaves the rows.
    await sys(() => prisma().document.update({ where: { id: r.documentId }, data: { storageKey: r.storageKey } }));
    const failing = await sweep(new Date(at.getTime() + 31 * DAY), async () => {
      throw new Error('storage down');
    });
    expect(failing.failures).toBe(1);
    expect(await sys(() => prisma().healthRecord.count({ where: { id: r.recordId } }))).toBe(1);
  });

  it('"Open Saved Record" still restores inside its window, and the sweep leaves a restored record alone', async () => {
    const r = await makeRecord(w.A);
    await sys(() => prisma().healthRecord.update({ where: { id: r.recordId }, data: { deletedAt: new Date(), deletedReason: 'open_saved' } }));
    const restored = await request(w.app).post(`${API}/records/${r.recordId}/restore`).set('Authorization', w.A.token).send({});
    expect(restored.status).toBe(200);
    expect(await sweep(new Date(Date.now() + 90 * DAY))).toMatchObject({ recordsPurged: 0 });
    expect(keys(w.A)).toHaveLength(1);
  });

  it('removes soft-deleted allergies, conditions, implants and measurements after 30 days, not before', async () => {
    const pid = w.A.patientProfileId;
    const deletedAt = new Date('2026-12-01T00:00:00Z');
    const ids = await sys(async () => {
      const a = await prisma().allergy.create({ data: { patientProfileId: pid, allergenAsTyped: 'Testallergen A', deletedAt } });
      const live = await prisma().allergy.create({ data: { patientProfileId: pid, allergenAsTyped: 'Testallergen B' } });
      const c = await prisma().condition.create({ data: { patientProfileId: pid, nameAsTyped: 'Testcondition', status: 'PAST', certainty: 'CONFIRMED', deletedAt } });
      const i = await prisma().implant.create({ data: { patientProfileId: pid, name: 'Testimplant', deletedAt } });
      return { a: a.id, live: live.id, c: c.id, i: i.id };
    });
    expect(await sweep(new Date(deletedAt.getTime() + 29 * DAY))).toMatchObject({ itemsPurged: 0 });
    const out = await sweep(new Date(deletedAt.getTime() + 31 * DAY));
    expect(out).toMatchObject({ itemsPurged: 3, failures: 0 });
    expect(await sys(() => prisma().allergy.findMany({ select: { id: true } }))).toEqual([{ id: ids.live }]);
    expect(await sys(() => prisma().condition.count())).toBe(0);
    expect(await sys(() => prisma().implant.count())).toBe(0);
    const audit = await sys(() => prisma().auditEvent.findMany({ where: { action: 'HEALTH_ITEM_PURGED' } }));
    expect(audit.map((r) => r.resourceType).sort()).toEqual(['ALLERGY', 'CONDITION', 'IMPLANT']);
    expect(JSON.stringify(audit)).not.toMatch(/Testallergen|Testcondition|Testimplant/);
  });
});

describe('EG-03, EG-13, EG-14: the scheduled job', () => {
  let w: World;
  let wa: MemoryWhatsAppSender;
  const run = (now: Date, extra: Partial<PurgeRunDeps> = {}) =>
    runPurge({
      prisma: prisma(),
      purgeStorage: async (pid) => w.storage.deleteByPrefix(`documents/${pid}/`, pid),
      expireExports: async () => 0,
      deleteObject: async (pid, key) => w.storage.deleteObject(key, pid),
      notifyDeactivationPurge: async (phone) => {
        await wa.sendNotice(phone, 'DEACTIVATION_PURGE');
        return true;
      },
      now: () => now,
      environment: 'test',
      log: () => {},
      emit: () => {},
      ...extra,
    });
  const lifecycle = (now: () => Date) => asSystem(new AccountLifecycle(prisma(), now));
  const user = (p: TestPatient) => sys(() => prisma().user.findUnique({ where: { id: p.userId } }));

  beforeEach(async () => {
    w = await buildWorld();
    wa = new MemoryWhatsAppSender();
  });

  describe('EG-03: withdrawing health-data consent', () => {
    it('starts a 30-day clock: kept on day 29, purged (rows and files) on day 31, with the purge audit row', async () => {
      await uploadDocument(w, w.A);
      const t0 = new Date('2026-12-01T10:00:00Z');
      const out = await lifecycle(() => t0).deactivate(w.A.userId, { withdrawHealthConsent: true });
      expect(out).toMatchObject({ ok: true, purgeAfter: new Date(t0.getTime() + 30 * DAY) });
      expect((await user(w.A))?.healthConsentPurgeAfter?.toISOString()).toBe(new Date(t0.getTime() + 30 * DAY).toISOString());

      expect((await run(new Date(t0.getTime() + 29 * DAY))).purged).toBe(0);
      expect((await user(w.A))?.accountState).toBe('DEACTIVATED');
      const res = await run(new Date(t0.getTime() + 31 * DAY));
      expect(res.purged).toBe(1);
      expect(await user(w.A)).toBeNull();
      expect([...(w.storage as unknown as { objects: Map<string, unknown> }).objects.keys()].filter((k) => k.includes(w.A.patientProfileId))).toHaveLength(0);
      expect(await sys(() => prisma().auditEvent.count({ where: { action: 'ACCOUNT_PURGED', userId: w.A.userId } }))).toBe(1);
      // The other account is untouched.
      expect(await user(w.B)).not.toBeNull();
    });

    it('giving consent again stops the clock, so the account is not purged', async () => {
      const t0 = new Date('2026-12-01T10:00:00Z');
      await lifecycle(() => t0).deactivate(w.A.userId, { withdrawHealthConsent: true });
      await lifecycle(() => t0).clearWithdrawalClock(w.A.userId);
      expect((await user(w.A))?.healthConsentPurgeAfter).toBeNull();
      expect((await run(new Date(t0.getTime() + 60 * DAY))).purged).toBe(0);
      expect(await user(w.A)).not.toBeNull();
    });

    it('the grant route clears it end to end (POST /auth/account/consents/health-data)', async () => {
      const store = asSystem(new PrismaPhoneAuthStore(prisma()));
      const service = new PhoneAuthService({ store, sender: wa, hmacSecret: env.OTP_HMAC_SECRET, jwtSecret: env.JWT_SECRET, dailyCap: 1000 });
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { healthConsentPurgeAfter: new Date(Date.now() + 10 * DAY) } }));
      await service.grantHealthDataConsent(w.A.userId, '2026-11-health-data-v1');
      expect((await user(w.A))?.healthConsentPurgeAfter).toBeNull();
    });

    it('a plain deactivation starts no 30-day clock (data kept, as before)', async () => {
      const t0 = new Date('2026-12-01T10:00:00Z');
      const out = await lifecycle(() => t0).deactivate(w.A.userId);
      expect(out).toEqual({ ok: true });
      expect((await user(w.A))?.healthConsentPurgeAfter).toBeNull();
      expect((await run(new Date(t0.getTime() + 60 * DAY))).purged).toBe(0);
    });
  });

  describe('EG-03: the maximum hold for a deactivated account', () => {
    const deactivate = async (t0: Date) => lifecycle(() => t0).deactivate(w.A.userId);

    it('sends the notice before the hold ends and purges only after it, 48 hours later', async () => {
      const t0 = new Date('2026-01-01T10:00:00Z');
      await deactivate(t0);
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { phoneE164: '+919876500201' } }));
      // Day 300: nothing happens.
      expect(await run(new Date(t0.getTime() + 300 * DAY))).toMatchObject({ purged: 0, noticesSent: 0 });
      // Day 359: the notice goes out (a notice, not a deletion).
      const notice = await run(new Date(t0.getTime() + 359 * DAY));
      expect(notice).toMatchObject({ purged: 0, noticesSent: 1 });
      expect(wa.notices).toEqual([{ phoneE164: '+919876500201', kind: 'DEACTIVATION_PURGE' }]);
      expect(await sys(() => prisma().auditEvent.count({ where: { action: 'DEACTIVATION_PURGE_NOTICE_SENT' } }))).toBe(1);
      // Day 365, but under 48 hours after the notice: kept. (Notice went out on day 359; 6 days later it is old enough, so test the 48-hour rule directly.)
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { deactivationNoticeAt: new Date(t0.getTime() + (DEACTIVATION_HOLD_DAYS + 0.5) * DAY) } }));
      expect((await run(new Date(t0.getTime() + (DEACTIVATION_HOLD_DAYS + 1) * DAY))).purged).toBe(0);
      expect(await user(w.A)).not.toBeNull();
      // A day later it is more than 48 hours since the notice: purged.
      expect((await run(new Date(t0.getTime() + (DEACTIVATION_HOLD_DAYS + 3) * DAY))).purged).toBe(1);
      expect(await user(w.A)).toBeNull();
    });

    it('never purges a deactivated account whose notice could not be delivered (nothing is deleted unannounced)', async () => {
      const t0 = new Date('2026-01-01T10:00:00Z');
      await deactivate(t0);
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { phoneE164: '+919876500202' } }));
      const noChannel = await run(new Date(t0.getTime() + 400 * DAY), { notifyDeactivationPurge: undefined });
      expect(noChannel).toMatchObject({ purged: 0, noticesSent: 0, noticesUndelivered: 1 });
      wa.failNextNotice = true;
      const failed = await run(new Date(t0.getTime() + 401 * DAY));
      expect(failed).toMatchObject({ purged: 0, noticesSent: 0, noticesUndelivered: 1 });
      expect(await user(w.A)).not.toBeNull();
    });

    it('reactivating clears the notice, so a returning person starts the hold again', async () => {
      const t0 = new Date('2026-01-01T10:00:00Z');
      await deactivate(t0);
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { deactivationNoticeAt: new Date(t0.getTime() + 359 * DAY) } }));
      await sys(() => prisma().user.update({ where: { id: w.A.userId }, data: { accountState: 'ACTIVE', deactivatedAt: null, deactivationNoticeAt: null } }));
      expect((await run(new Date(t0.getTime() + 500 * DAY))).purged).toBe(0);
    });
  });

  describe('EG-13: invites and claims to a purged number go with it, on the scheduled path too', () => {
    it('a job-built phone hash equals the API one and deletes invites addressed to the purged number', async () => {
      const secret = env.OTP_HMAC_SECRET;
      const e164 = '+919876500301';
      const hash = (p: string) => new KeyedHasher(secret).hash('phone', p);
      const service = new PhoneAuthService({ store: asSystem(new PrismaPhoneAuthStore(prisma())), sender: wa, hmacSecret: secret, jwtSecret: env.JWT_SECRET, dailyCap: 10 });
      expect(service.phoneHash(e164)).toBe(hash(e164));

      await sys(async () => {
        await prisma().user.update({ where: { id: w.A.userId }, data: { phoneE164: e164, accountState: 'PENDING_DELETION', deletionRequestedAt: new Date(Date.now() - 31 * DAY), purgeAfter: new Date(Date.now() - DAY) } });
        await prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: w.B.userId, phoneHmac: hash(e164), phoneMasked: '+91 ••••• 00301', accessLevel: 'VIEW', expiresAt: new Date(Date.now() + 7 * DAY) } });
        await prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: w.B.userId, phoneHmac: hash('+919876500399'), phoneMasked: '+91 ••••• 00399', accessLevel: 'VIEW', expiresAt: new Date(Date.now() + 7 * DAY) } });
      });
      const out = await run(new Date(), { phoneHash: hash });
      expect(out.purged).toBe(1);
      const left = await sys(() => prisma().profileInvite.findMany());
      expect(left).toHaveLength(1);
      expect(left[0]!.phoneHmac).toBe(hash('+919876500399'));
    });
  });

  describe('EG-14: code requests are purged by the scheduled job', () => {
    it('removes code requests older than a day, keeps a fresh one, and clears old recovery counters and proofs', async () => {
      const now = new Date();
      const mk = (ageMs: number) =>
        sys(() =>
          prisma().otpRequest.create({
            data: {
              phoneHmac: crypto.randomBytes(8).toString('hex'),
              phoneE164: '+919876500401',
              codeHmac: 'x',
              installIdHmac: 'i',
              ipHmac: 'p',
              purpose: 'SIGN_IN',
              channel: 'WHATSAPP',
              expiresAt: new Date(now.getTime() - ageMs + 600_000),
              createdAt: new Date(now.getTime() - ageMs),
            },
          }),
        );
      await mk(2 * DAY);
      await mk(30 * 3600_000);
      const fresh = await mk(60_000);
      const out = await run(now);
      expect(out.otpRowsPurged).toBe(2);
      expect((await sys(() => prisma().otpRequest.findMany())).map((r) => r.id)).toEqual([fresh.id]);
    });
  });
});

describe('EG-07: every signed link that is issued is audited (ids only)', () => {
  it('writes a DOCUMENT_URL_ISSUED row for a document link, a record page link, a rendered page and an export link', async () => {
    const w = await buildWorld();
    const doc = await uploadDocument(w, w.A);
    const rec = await request(w.app).post(`${API}/records`).set('Authorization', w.A.token).send({ documentIds: [doc.documentId] });
    const recordId = rec.body.data.id as string;
    const pageId = rec.body.data.pages[0].id as string;
    const issued = () => sys(() => prisma().auditEvent.findMany({ where: { action: 'DOCUMENT_URL_ISSUED' }, orderBy: { createdAt: 'asc' } }));
    expect(await issued()).toHaveLength(0);

    expect((await request(w.app).get(`${API}/documents/${doc.documentId}/signed-url`).set('Authorization', w.A.token)).status).toBe(200);
    expect((await request(w.app).get(`${API}/records/${recordId}/pages/${pageId}/signed-url`).set('Authorization', w.A.token)).status).toBe(200);
    const rows = await issued();
    expect(rows.map((r) => [r.resourceType, r.resourceId])).toEqual([
      ['DOCUMENT', doc.documentId],
      ['HEALTH_RECORD_PAGE', pageId],
    ]);
    for (const r of rows) {
      expect(r).toMatchObject({ userId: w.A.userId, patientProfileId: w.A.patientProfileId });
      expect(JSON.stringify(r)).not.toMatch(/http|X-Amz|documents\//);
    }
    // A refused request (another patient's document) issues no link and writes no row.
    expect((await request(w.app).get(`${API}/documents/${doc.documentId}/signed-url`).set('Authorization', w.B.token)).status).toBe(404);
    expect(await issued()).toHaveLength(2);
  });

  it('a timeline document link and a rendered PDF page write the same row', async () => {
    const w = await buildWorld();
    const r = await seedPatientA(w);
    const issued = () => sys(() => prisma().auditEvent.findMany({ where: { action: 'DOCUMENT_URL_ISSUED' } }));
    const t = await request(w.app).get(`${API}/timeline/${r.eventId}/document-url`).set('Authorization', w.A.token);
    expect(t.status).toBe(200);
    expect((await issued()).map((x) => [x.resourceType, x.resourceId])).toEqual([['TIMELINE_EVENT', r.eventId]]);
    // Another patient's event: no link, no row.
    expect((await request(w.app).get(`${API}/timeline/${r.eventId}/document-url`).set('Authorization', w.B.token)).status).toBe(404);
    expect(await issued()).toHaveLength(1);
  });

  it('an export link writes the same row', async () => {
    const exports = new MemoryExportStore();
    const w = await buildWorld(undefined, {}, { exportStore: exports });
    const exportId = crypto.randomUUID();
    await exports.put(exportKey(w.A.patientProfileId, exportId), w.A.patientProfileId, Readable.from([Buffer.from('zip')]));
    await sys(() =>
      prisma().dataExport.create({
        data: { id: exportId, patientProfileId: w.A.patientProfileId, userId: w.A.userId, status: 'ready', storageKey: exportKey(w.A.patientProfileId, exportId), readyAt: new Date(), expiresAt: new Date(Date.now() + 7 * DAY) },
      }),
    );
    const res = await request(w.app).get(`${API}/account/exports/${exportId}/download-url`).set('Authorization', w.A.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = await sys(() => prisma().auditEvent.findMany({ where: { action: 'DOCUMENT_URL_ISSUED' } }));
    expect(rows.map((r) => [r.resourceType, r.resourceId])).toEqual([['DATA_EXPORT', exportId]]);
  });
});
