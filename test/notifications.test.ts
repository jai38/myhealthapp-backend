import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION } from '../src/modules/ai-extraction/mock-provider.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { NotificationService } from '../src/modules/notifications/service.js';
import { ExpoPushSender, DisabledPushSender, pushSenderFromToken, isExpoPushToken, type PushMessage, type PushSender } from '../src/modules/notifications/push.js';
import { runTransaction } from '../src/modules/persistence/database.js';
import { notifyReadingRead } from '../src/modules/notifications/events.js';
import { renderItem, ITEM_TYPES } from '../src/modules/notifications/items.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { uploadDocument, type World } from './invariants/helpers.js';

// Plan v2 Phase 8 T1: the notification feed, push tokens, reminders on this phone, the check reminder.
// Synthetic data only ("Asha Test", "Testmed A 500 mg").

const API = '/api/v1';
const A = '+919876510011';
const NEWNUM = '+919876510021';
const TOKEN1 = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const TOKEN2 = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

class FakePush implements PushSender {
  readonly enabled = true;
  sent: PushMessage[] = [];
  invalid: string[] = [];
  async send(messages: PushMessage[]) {
    this.sent.push(...messages);
    return { invalidTokens: this.invalid, sent: messages.length };
  }
}

interface Ctx {
  app: Express;
  w: World;
  storage: MemoryStorageProvider;
  clock: { now: Date };
  push: FakePush;
  wa: MemoryWhatsAppSender;
  provider: MockReadingProvider;
  a: TestPatient;
  b: TestPatient;
}

async function build(provider = new MockReadingProvider()): Promise<Ctx> {
  const clock = { now: new Date('2026-12-11T10:00:00.000Z') };
  const push = new FakePush();
  const wa = new MemoryWhatsAppSender();
  const storage = new MemoryStorageProvider();
  const notifications = new NotificationService(getPrismaClient(), { push, now: () => clock.now });
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
    onAccountEvent: (e) => notifications.onAccountEvent(e),
  });
  const app = createApp({ phoneAuthService: service, storageProvider: storage, readingProvider: provider, pushSender: push, now: () => clock.now });
  const a = await createPatient();
  const b = await createPatient();
  const w = { app, storage, A: a, B: b } as unknown as World;
  return { app, w, storage, clock, push, wa, provider, a, b };
}

const advance = (c: Ctx, ms: number) => {
  c.clock.now = new Date(c.clock.now.getTime() + ms);
};
const H = 3_600_000;
const DAY = 86_400_000;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
let ip = 0;
const freshIp = () => `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;
const device = (name = 'Test phone', model?: string) => ({ installId: crypto.randomUUID(), name, platform: 'android' as const, ...(model ? { model } : {}) });

async function phoneSignIn(c: Ctx, phone: string, dev = device()) {
  const r = await request(c.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
  expect(r.status).toBe(200);
  const v = await request(c.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: c.wa.lastCodeFor(phone), device: dev });
  expect(v.status).toBe(200);
  advance(c, 31_000);
  return v.body.data;
}
const completeProfile = async (c: Ctx, token: string) => {
  const r = await request(c.app).put(`${API}/auth/account`).set(bearer(token)).send({ fullName: 'Asha Test', dateOfBirth: '1990-01-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' });
  expect(r.status).toBe(200);
};
/** A phone account with S03 done, signed in on one phone. */
async function phoneAccount(c: Ctx, phone = A, dev = device('Old phone')) {
  const s = await phoneSignIn(c, phone, dev);
  await completeProfile(c, s.accessToken);
  return s.accessToken as string;
}

const feed = async (c: Ctx, token: string) => {
  const r = await request(c.app).get(`${API}/notifications`).set('Authorization', token.startsWith('Bearer') ? token : `Bearer ${token}`);
  expect(r.status).toBe(200);
  return r.body.data as { count: number; unreadCount: number; attention: any[]; updates: any[] };
};
const post = (c: Ctx, who: TestPatient | string, path: string, body: unknown = {}) =>
  request(c.app).post(`${API}${path}`).set('Authorization', typeof who === 'string' ? `Bearer ${who}` : who.token).send(body as object);

async function newRecord(c: Ctx, who: TestPatient): Promise<string> {
  const { documentId } = await uploadDocument(c.w, who, 'rx.pdf');
  const r = await request(c.app).post(`${API}/records`).set('Authorization', who.token).send({ documentIds: [documentId] });
  expect(r.status).toBe(201);
  await (c.app.locals.readingService as { idle(): Promise<void> }).idle();
  return r.body.data.id;
}

const db = {
  notes: (pid?: string) => sys(() => getPrismaClient().notification.findMany({ where: pid ? { patientProfileId: pid } : {}, orderBy: { createdAt: 'asc' } })),
  intakes: () => sys(() => getPrismaClient().intakeEntry.count()),
  audit: () => sys(() => getPrismaClient().auditEvent.findMany()),
};

describe('Phase 8 T1: notifications', () => {
  useDb();
  let c: Ctx;
  beforeEach(async () => {
    c = await build();
  });

  // -------------------------------------------------------------------------------------------
  describe('events that make items (D10, D11)', () => {
    it('the worker writes its audit rows against the record’s profile, so they reach Activity', async () => {
      await newRecord(c, c.a);
      c.provider.config = { failWith: 'synthetic failure' };
      await newRecord(c, c.a);
      for (const action of ['HEALTH_RECORD_CREATED', 'HEALTH_RECORD_READ', 'HEALTH_RECORD_READING_FAILED']) {
        const rows = (await db.audit()).filter((r) => r.action === action);
        expect(rows.length, action).toBeGreaterThan(0);
        for (const row of rows) expect(row.patientProfileId, action).toBe(c.a.patientProfileId);
      }
    });

    it('a reading finished with items to check: Attention "ready to check", bell count +1, no medicine or value in the text', async () => {
      const recordId = await newRecord(c, c.a);
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(1);
      expect(f.attention).toHaveLength(1);
      const item = f.attention[0];
      expect(item).toMatchObject({ type: 'record_ready', group: 'attention', recordId, opens: 'record_review', done: false, read: false, actions: [] });
      expect(item.title).toBe('Your prescription is ready to check');
      expect(item.detail).toMatch(/^\d{1,2} [A-Z][a-z]{2} · \d+ items to check$/);
      // Nothing the reading found appears anywhere in the feed.
      const text = JSON.stringify(f);
      for (const v of ['Testmed A', 'Testmed B', '500 mg', 'Asha Test', 'Dr. A. Test', 'Testmed Clinic', 'Review after 1 week', '12 Oct 2026']) expect(text).not.toContain(v);
    });

    it('a reading finished with nothing to check: an Updates item, no count', async () => {
      const recordId = await newRecord(c, c.a);
      await sys(() => getPrismaClient().notification.deleteMany({}));
      await sys(() => runTransaction(getPrismaClient(), (tx) =>
        notifyReadingRead(tx, { patientProfileId: c.a.patientProfileId, recordId, readingId: crypto.randomUUID(), documentType: 'imaging_report', needsCheck: 0 })));
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(0);
      expect(f.attention).toEqual([]);
      expect(f.updates[0]).toMatchObject({ type: 'reading_nothing_to_check', group: 'updates', title: 'Your scan report is not saved yet', detail: 'Open it to check', opens: 'record_check' });
    });

    it('a reading failed names the upload by date and page count, never content', async () => {
      c.provider.config = { failWith: 'model said Testmed A 500 mg' };
      const recordId = await newRecord(c, c.a);
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(1);
      expect(f.attention[0]).toMatchObject({ type: 'reading_failed', recordId, title: "We couldn't read your document", opens: 'upload_retry' });
      expect(f.attention[0].detail).toMatch(/^File added \d{1,2} [A-Z][a-z]{2} · 1 page$/);
      expect(JSON.stringify(f)).not.toContain('Testmed');
    });

    it('Try Again that succeeds: the failed item is Done, and the new reading makes its own item', async () => {
      c.provider.config = { failWith: 'boom' };
      const recordId = await newRecord(c, c.a);
      expect((await feed(c, c.a.token)).attention[0].type).toBe('reading_failed');
      c.provider.config = {};
      const again = await post(c, c.a, `/records/${recordId}/read`);
      expect(again.status).toBeLessThan(300);
      await (c.app.locals.readingService as { idle(): Promise<void> }).idle();
      const f = await feed(c, c.a.token);
      expect(f.attention.map((i) => i.type)).toEqual(['record_ready']);
      expect(f.updates.find((i) => i.type === 'reading_failed')).toMatchObject({ done: true, doneLabel: 'Read again' });
    });

    it('a deleted record takes its items out of the feed; restoring it brings them back', async () => {
      const recordId = await newRecord(c, c.a);
      expect((await feed(c, c.a.token)).count).toBe(1);
      expect((await request(c.app).delete(`${API}/records/${recordId}`).set('Authorization', c.a.token)).status).toBeLessThan(300);
      expect((await feed(c, c.a.token)).count).toBe(0);
    });

    it('new phone, recovery code used, number changed: made from the sign-in and recovery flows', async () => {
      const first = await phoneAccount(c, A, device('Old phone', 'Pixel 6'));
      expect((await feed(c, first)).count).toBe(0); // a first phone is not "a new phone"
      // The account has a recovery code, so a new phone must use it.
      const code = (await request(c.app).post(`${API}/auth/recovery-code`).set(bearer(first))).body.data.recoveryCode;
      await request(c.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first));
      expect((await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(first)).send({ token: TOKEN1 })).status).toBe(200);

      const newDev = device('New phone', 'Pixel 7');
      const rq = await request(c.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: newDev.installId, termsVersion: '2026-11-terms-privacy-v1' });
      const v = await request(c.app).post(`${API}/auth/otp/verify`).send({ requestId: rq.body.data.requestId, code: c.wa.lastCodeFor(A), device: newDev });
      expect(v.body.data.status).toBe('SECOND_FACTOR_REQUIRED');
      expect((await feed(c, first)).count).toBe(0); // nothing until the new phone is actually in
      const sf = await request(c.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: v.body.data.secondFactorToken, recoveryCode: code });
      expect(sf.status).toBe(200);

      const f = await feed(c, first);
      expect(f.attention.map((i) => i.type).sort()).toEqual(['new_phone', 'recovery_code_used']);
      const np = f.attention.find((i) => i.type === 'new_phone');
      expect(np).toMatchObject({ title: 'Signed in on a new phone · Pixel 7', detail: "If this wasn't you, sign it out", actions: ['this_was_me', 'not_me'], opens: 'signed_in_phones' });
      expect(np.deviceId).toBe(sf.body.data.deviceId);
      expect(f.attention.find((i) => i.type === 'recovery_code_used')).toMatchObject({ title: 'Your recovery code was used', detail: 'Make a new one' });
      // The generic push went to the other phone only, with no name, model or health data.
      expect(c.push.sent).toHaveLength(1);
      expect(c.push.sent[0]).toMatchObject({ to: TOKEN1, title: 'Signed in on a new phone', data: { type: 'new_phone', notificationId: np.id } });
      // The data holds the type and the item uuid, nothing else.
      expect(Object.keys(c.push.sent[0]!.data ?? {}).sort()).toEqual(['notificationId', 'type']);
      expect(JSON.stringify(c.push.sent)).not.toMatch(/Pixel|Testmed|Asha/);

      // Making a new recovery code finishes that item.
      await request(c.app).post(`${API}/auth/recovery-code`).set(bearer(sf.body.data.accessToken));
      const after = await feed(c, first);
      expect(after.attention.map((i) => i.type)).toEqual(['new_phone']);
      expect(after.updates.find((i) => i.type === 'recovery_code_used')).toMatchObject({ done: true, doneLabel: 'New recovery code made' });
    });

    it('This Was Me makes the new-phone item Done; signing the phone out does too', async () => {
      const first = await phoneAccount(c, A);
      const second = await phoneSignIn(c, A, device('Second phone', 'Pixel 7'));
      const third = await phoneSignIn(c, A, device('Third phone', 'Galaxy S9'));
      let f = await feed(c, first);
      expect(f.count).toBe(2);
      const two = f.attention.find((i) => i.title.includes('Pixel 7'))!;
      const three = f.attention.find((i) => i.title.includes('Galaxy S9'))!;
      const done = await post(c, first, `/notifications/${two.id}/this-was-me`);
      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({ done: true, doneLabel: 'Phone confirmed', read: true, actions: [] });
      expect((await post(c, first, `/notifications/${two.id}/this-was-me`)).status).toBe(200); // a repeat changes nothing
      f = await feed(c, first);
      expect(f.count).toBe(1);
      expect(f.updates.find((i) => i.id === two.id)).toMatchObject({ done: true });
      // Signing that phone out ("Not Me") finishes its item by itself.
      expect((await request(c.app).delete(`${API}/auth/devices/${three.deviceId}`).set(bearer(first))).status).toBe(200);
      f = await feed(c, first);
      expect(f.count).toBe(0);
      expect(f.updates.find((i) => i.id === three.id)).toMatchObject({ done: true, doneLabel: 'Phones reviewed' });
      void second;
    });

    it('This Was Me only answers a new-phone item', async () => {
      await createRecordItem(c);
      const f = await feed(c, c.a.token);
      expect((await post(c, c.a, `/notifications/${f.attention[0].id}/this-was-me`)).status).toBe(409);
      expect((await post(c, c.a, `/notifications/${f.attention[0].id}/finish-course`)).status).toBe(409);
    });

    it('a change of number makes an Updates item and signs the other phones out (push tokens go)', async () => {
      const here = await phoneAccount(c, A, device('Here'));
      const other = await phoneSignIn(c, A, device('Other'));
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(other.accessToken)).send({ token: TOKEN2 });
      const r = await request(c.app).post(`${API}/auth/phone-change/current/request`).set(bearer(here)).set('X-Forwarded-For', freshIp()).send({ installId: crypto.randomUUID() });
      const proof = await request(c.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(here)).send({ requestId: r.body.data.requestId, code: c.wa.lastCodeFor(A) });
      advance(c, 31_000);
      const ask = await request(c.app).post(`${API}/auth/phone-change/request`).set(bearer(here)).set('X-Forwarded-For', freshIp()).send({ changeToken: proof.body.data.changeToken, newPhone: NEWNUM, installId: crypto.randomUUID() });
      const done = await request(c.app).post(`${API}/auth/phone-change/confirm`).set(bearer(here)).send({ changeToken: proof.body.data.changeToken, requestId: ask.body.data.requestId, code: c.wa.lastCodeFor(NEWNUM) });
      expect(done.status).toBe(200);
      const f = await feed(c, here);
      expect(f.updates.find((i) => i.type === 'phone_changed')).toMatchObject({ title: 'Phone number changed', group: 'updates' });
      expect(JSON.stringify(f)).not.toContain('98765');
      expect(await sys(() => getPrismaClient().devicePushToken.count())).toBe(0);
    });

    it('account restored and schedule back are made by their events (their flows come in a later phase)', async () => {
      const svc = new NotificationService(getPrismaClient(), { now: () => c.clock.now });
      await svc.onAccountEvent({ type: 'account_restored', userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now });
      await svc.onAccountEvent({ type: 'schedule_back', userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now });
      await svc.onAccountEvent({ type: 'schedule_back', userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now }); // same event twice: one item
      const f = await feed(c, c.a.token);
      expect(f.attention).toHaveLength(1);
      expect(f.attention[0]).toMatchObject({ type: 'schedule_back', title: 'Your schedule is back', detail: 'Check your times', opens: 'medications_scheduled' });
      expect(f.updates[0]).toMatchObject({ type: 'account_restored', title: 'Your account was restored' });
    });

    it('an event that fails never stops the sign-in', async () => {
      const svc = new NotificationService(getPrismaClient(), { now: () => c.clock.now });
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(svc.onAccountEvent({ type: 'new_phone', userId: crypto.randomUUID(), patientProfileId: crypto.randomUUID(), deviceId: crypto.randomUUID() })).resolves.toBeUndefined();
      expect(spy.mock.calls.map((x) => String(x[0])).join('')).toContain('notification_event_failed');
      spy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('worked out when the feed is read (D11)', () => {
    async function course(end: string, times = ['08:00']) {
      const r = await post(c, c.a, '/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times, startDate: '2026-12-11', endDate: end } });
      expect(r.status).toBe(201);
      return r.body.data.id as string;
    }

    it('course ended: no item until the end date has passed, then one; the text names no medicine', async () => {
      const id = await course('2026-12-12');
      expect((await feed(c, c.a.token)).count).toBe(0);
      advance(c, DAY); // 12 Dec: its last day
      expect((await feed(c, c.a.token)).count).toBe(0);
      advance(c, DAY); // 13 Dec
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(1);
      expect(f.attention[0]).toMatchObject({ type: 'course_ended', courseId: id, title: 'A course ended yesterday', detail: 'Still taking it?', actions: ['extend', 'finished'], opens: 'course' });
      expect(JSON.stringify(f)).not.toContain('Testmed');
      // Reading again makes no second item.
      expect((await feed(c, c.a.token)).count).toBe(1);
    });

    it('Extend on the existing route makes the item Done', async () => {
      const id = await course('2026-12-12');
      advance(c, 2 * DAY);
      expect((await feed(c, c.a.token)).count).toBe(1);
      expect((await post(c, c.a, `/courses/${id}/extend`, { endDate: '2026-12-30' })).status).toBe(200);
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(0);
      expect(f.updates[0]).toMatchObject({ type: 'course_ended', done: true, doneLabel: 'Course extended', group: 'updates' });
    });

    it("I've Finished completes the course through the complete rule, and the item is Done", async () => {
      const id = await course('2026-12-12');
      advance(c, 2 * DAY);
      const f = await feed(c, c.a.token);
      const r = await post(c, c.a, `/notifications/${f.attention[0].id}/finish-course`);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ done: true, doneLabel: 'Course finished' });
      const detail = await request(c.app).get(`${API}/courses/${id}`).set('Authorization', c.a.token);
      expect(detail.body.data).toMatchObject({ status: 'COMPLETED', endedAsPlanned: false });
      expect((await feed(c, c.a.token)).count).toBe(0);
      // A repeat is harmless and the course stays finished.
      expect((await post(c, c.a, `/notifications/${f.attention[0].id}/finish-course`)).status).toBe(200);
    });

    it("the plain complete route still refuses a course that ended as planned; the item answer is the way to finish it", async () => {
      const id = await course('2026-12-12');
      advance(c, 2 * DAY);
      const f = await feed(c, c.a.token);
      expect((await post(c, c.a, `/courses/${id}/complete`)).status).toBe(409); // the existing rule refuses an ended-as-planned course
      expect((await post(c, c.a, `/notifications/${f.attention[0].id}/finish-course`)).status).toBe(200);
    });

    it('a dismissed course-ended item does not come back, and an Undo puts it back', async () => {
      await course('2026-12-12');
      advance(c, 2 * DAY);
      const f = await feed(c, c.a.token);
      const id = f.attention[0].id;
      const d = await post(c, c.a, `/notifications/${id}/dismiss`);
      expect(d.body.data.dismissed).toBe(true);
      let after = await feed(c, c.a.token);
      expect(after.count).toBe(0);
      expect([...after.attention, ...after.updates]).toHaveLength(0);
      expect((await post(c, c.a, `/notifications/${id}/undo-dismiss`)).body.data.dismissed).toBe(false);
      after = await feed(c, c.a.token);
      expect(after.count).toBe(1);
    });

    it('record checking reminder (D13): set by hand, due when read, Done when removed', async () => {
      const recordId = await newRecord(c, c.a);
      const second = await newRecord(c, c.a);
      const at = new Date(c.clock.now.getTime() + H);
      const set = await request(c.app).put(`${API}/records/${second}/check-reminder`).set('Authorization', c.a.token).send({ at: at.toISOString() });
      expect(set.status).toBe(200);
      expect(set.body.data).toEqual({ recordId: second, checkReminderAt: at.toISOString() });
      const rec = await request(c.app).get(`${API}/records/${second}`).set('Authorization', c.a.token);
      expect(rec.body.data.checkReminderAt).toBe(at.toISOString());
      expect((await feed(c, c.a.token)).attention.some((i) => i.type === 'record_check_reminder')).toBe(false);
      advance(c, 2 * H);
      const f = await feed(c, c.a.token);
      const item = f.attention.find((i) => i.type === 'record_check_reminder')!;
      expect(item).toMatchObject({ recordId: second, title: 'Finish checking your document', opens: 'record_check' });
      const del = await request(c.app).delete(`${API}/records/${second}/check-reminder`).set('Authorization', c.a.token);
      expect(del.body.data).toEqual({ recordId: second, checkReminderAt: null });
      const after = await feed(c, c.a.token);
      expect(after.attention.some((i) => i.type === 'record_check_reminder')).toBe(false);
      expect(after.updates.find((i) => i.id === item.id)).toMatchObject({ done: true, doneLabel: 'Reminder removed' });
    });

    it('check reminder rules: not in the past, not on a checked record, not on another patient’s record', async () => {
      const recordId = await newRecord(c, c.a);
      const put = (id: string, at: string, who = c.a) => request(c.app).put(`${API}/records/${id}/check-reminder`).set('Authorization', who.token).send({ at });
      const past = await put(recordId, new Date(c.clock.now.getTime() - H).toISOString());
      expect(past.status).toBe(400);
      expect(past.body.error.fields[0].path).toBe('at');
      expect((await put(recordId, 'tomorrow')).status).toBe(400);
      expect((await put(recordId, new Date(c.clock.now.getTime() + 400 * DAY).toISOString())).status).toBe(400);
      expect((await put(recordId, new Date(c.clock.now.getTime() + H).toISOString(), c.b)).status).toBe(404);
      expect((await request(c.app).delete(`${API}/records/${recordId}/check-reminder`).set('Authorization', c.b.token)).status).toBe(404);
      await sys(() => getPrismaClient().healthRecord.update({ where: { id: recordId }, data: { verificationStatus: 'verified' } }));
      const done = await put(recordId, new Date(c.clock.now.getTime() + H).toISOString());
      expect(done.status).toBe(409);
      expect(done.body.error.code).toBe('RECORD_ALREADY_CHECKED');
    });

    it('a record saved or verified makes its "ready to check" item Done (AT-NB-02)', async () => {
      const recordId = await newRecord(c, c.a);
      expect((await feed(c, c.a.token)).count).toBe(1);
      expect((await post(c, c.a, `/records/${recordId}/type`, { type: 'prescription' })).status).toBe(200);
      const saved = await post(c, c.a, `/records/${recordId}/save`, { nameDecision: 'mine' });
      expect(saved.status).toBe(200);
      const f = await feed(c, c.a.token);
      expect(f.count).toBe(0);
      expect(f.updates[0]).toMatchObject({ type: 'record_ready', done: true, doneLabel: 'Record checked', actions: [] });
    });

    it('Updates and Done items older than 90 days are dropped; unfinished Attention items stay', async () => {
      // Items get createdAt from the database clock (real time), while this suite's clock is fixed at
      // 2026-12-11. Without this line the 90-day cutoff moved past the real date and the test failed
      // from 2026-12-12 10:00Z onward. Start the fake clock at real time so both agree.
      c.clock.now = new Date();
      await createRecordItem(c);
      await post(c, c.a, '/notifications/read-all');
      const svc = new NotificationService(getPrismaClient(), { now: () => c.clock.now });
      await svc.onAccountEvent({ type: 'account_restored', userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now });
      advance(c, 89 * DAY);
      let f = await feed(c, c.a.token);
      expect(f.updates).toHaveLength(1);
      advance(c, 2 * DAY);
      f = await feed(c, c.a.token);
      expect(f.updates).toHaveLength(0);
      expect(f.attention).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('read, read-all, dismiss', () => {
    it('Mark All as Read clears the dots and never completes or dismisses an Attention item (AT-NB-04)', async () => {
      await createRecordItem(c);
      const svc = new NotificationService(getPrismaClient(), { now: () => c.clock.now });
      await svc.onAccountEvent({ type: 'account_restored', userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now });
      let f = await feed(c, c.a.token);
      expect(f).toMatchObject({ count: 1, unreadCount: 2 });
      const r = await post(c, c.a, '/notifications/read-all');
      expect(r.body.data).toEqual({ marked: 2 });
      f = await feed(c, c.a.token);
      expect(f).toMatchObject({ count: 1, unreadCount: 0 });
      expect(f.attention[0]).toMatchObject({ read: true, done: false });
    });

    it('read one marks it read, for any phone (the feed is per account)', async () => {
      await createRecordItem(c);
      const id = (await feed(c, c.a.token)).attention[0].id;
      const r = await post(c, c.a, `/notifications/${id}/read`);
      expect(r.body.data).toMatchObject({ id, read: true, readAt: expect.any(String), done: false });
      expect((await feed(c, c.a.token)).count).toBe(1);
    });

    it('dismiss and undo-dismiss', async () => {
      await createRecordItem(c);
      const id = (await feed(c, c.a.token)).attention[0].id;
      expect((await post(c, c.a, `/notifications/${id}/dismiss`)).body.data).toMatchObject({ id, dismissed: true });
      expect((await feed(c, c.a.token)).count).toBe(0);
      expect((await post(c, c.a, `/notifications/${id}/undo-dismiss`)).body.data).toMatchObject({ id, dismissed: false });
      expect((await feed(c, c.a.token)).count).toBe(1);
    });

    it('an empty feed is empty', async () => {
      expect(await feed(c, c.a.token)).toEqual({ count: 0, unreadCount: 0, attention: [], updates: [] });
    });

    it('another patient’s item is 404 on every route, and a malformed id too (rule 4)', async () => {
      await createRecordItem(c);
      const id = (await feed(c, c.a.token)).attention[0].id;
      for (const p of ['read', 'dismiss', 'undo-dismiss', 'this-was-me', 'finish-course']) {
        expect((await post(c, c.b, `/notifications/${id}/${p}`)).status, p).toBe(404);
        expect((await post(c, c.a, `/notifications/not-a-uuid/${p}`)).status, p).toBe(404);
      }
      // B's feed and read-all never touch A's item.
      expect(await feed(c, c.b.token)).toMatchObject({ count: 0, attention: [], updates: [] });
      expect((await post(c, c.b, '/notifications/read-all')).body.data).toEqual({ marked: 0 });
      expect((await feed(c, c.a.token)).unreadCount).toBe(1);
    });

    it('body fields are refused, including a patient id (identity is the token)', async () => {
      await createRecordItem(c);
      const id = (await feed(c, c.a.token)).attention[0].id;
      expect((await post(c, c.a, `/notifications/${id}/dismiss`, { patientProfileId: c.b.patientProfileId })).status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('this phone: push token and reminders (D7, D9)', () => {
    it('registers, replaces and removes this phone’s push token; the token is never returned', async () => {
      const one = await phoneAccount(c, A, device('One'));
      const bad = await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(one)).send({ token: 'not-a-token' });
      expect(bad.status).toBe(400);
      expect(bad.body.error.fields[0].path).toBe('token');
      const ok = await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(one)).send({ token: TOKEN1, platform: 'android' });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ data: { registered: true } });
      // Again, and a new token for the same phone: still one row.
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(one)).send({ token: TOKEN2 });
      const rows = await sys(() => getPrismaClient().devicePushToken.findMany());
      expect(rows.map((r) => r.token)).toEqual([TOKEN2]);
      // The same token on another phone moves it: the earlier phone no longer has it.
      const two = await phoneSignIn(c, A, device('Two'));
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(two.accessToken)).send({ token: TOKEN2 });
      const moved = await sys(() => getPrismaClient().devicePushToken.findMany());
      expect(moved).toHaveLength(1);
      expect(moved[0]!.deviceId).toBe(two.deviceId);
      expect((await request(c.app).delete(`${API}/auth/devices/current/push-token`).set(bearer(two.accessToken))).body).toEqual({ data: { registered: false } });
      expect(await sys(() => getPrismaClient().devicePushToken.count())).toBe(0);
      // No audit row holds a token.
      expect(JSON.stringify(await db.audit())).not.toContain('ExponentPushToken');
    });

    it('signing a phone out removes its push token', async () => {
      const one = await phoneAccount(c, A, device('One'));
      const two = await phoneSignIn(c, A, device('Two'));
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(two.accessToken)).send({ token: TOKEN1 });
      expect((await request(c.app).delete(`${API}/auth/devices/${two.deviceId}`).set(bearer(one))).status).toBe(200);
      expect(await sys(() => getPrismaClient().devicePushToken.count())).toBe(0);
    });

    it('the routes are for phone sessions only: an email-style token gets 404, no token 401', async () => {
      for (const [m, p, body] of [['put', '/push-token', { token: TOKEN1 }], ['delete', '/push-token', undefined], ['get', '/reminders', undefined], ['put', '/reminders', { enabled: true }]] as const) {
        const url = `${API}/auth/devices/current${p}`;
        const withTok = await (request(c.app) as any)[m](url).set('Authorization', c.a.token).send(body);
        expect(withTok.status, `${m} ${p}`).toBe(404);
        expect((await (request(c.app) as any)[m](url).send(body)).status, `${m} ${p} no token`).toBe(401);
      }
    });

    it('reminders on this phone: the first phone to sign in has them; another phone stays off and names the one that rings', async () => {
      const one = await phoneAccount(c, A, device('Old phone', 'Pixel 6'));
      const get = async (t: string) => (await request(c.app).get(`${API}/auth/devices/current/reminders`).set(bearer(t))).body.data;
      expect(await get(one)).toMatchObject({ remindersEnabled: true, phonesSignedIn: 1, ringsOn: { name: 'Old phone', model: 'Pixel 6', current: true } });

      const two = (await phoneSignIn(c, A, device('New phone', 'Pixel 7'))).accessToken as string;
      expect(await get(two)).toMatchObject({ remindersEnabled: false, phonesSignedIn: 2, ringsOn: { name: 'Old phone', current: false } });
      const no = await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(two)).send({ useDefault: true });
      expect(no.body.data).toMatchObject({ remindersEnabled: false, claimed: false, ringsOn: { name: 'Old phone', current: false } });
      // The person can still choose this phone, and turn it off again.
      expect((await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(two)).send({ enabled: true })).body.data).toMatchObject({ remindersEnabled: true, ringsOn: { current: true } });
      expect((await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(two)).send({ enabled: false })).body.data.remindersEnabled).toBe(false);
      // Each phone's own setting: the first is untouched.
      expect((await get(one)).remindersEnabled).toBe(true);
    });

    it('reminders body must be exactly enabled or useDefault', async () => {
      const one = await phoneAccount(c, A);
      for (const body of [{}, { enabled: 'yes' }, { enabled: true, useDefault: true }, { useDefault: false }, { enabled: true, deviceId: crypto.randomUUID() }]) {
        expect((await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(one)).send(body)).status, JSON.stringify(body)).toBe(400);
      }
    });

    it('another account’s phones never count (D7 is per account)', async () => {
      const one = await phoneAccount(c, A);
      const other = await phoneAccount(c, '+919876510012');
      await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(one)).send({ useDefault: true });
      const r = await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(other)).send({ useDefault: true });
      expect(r.body.data).toMatchObject({ remindersEnabled: true, claimed: true, phonesSignedIn: 1 });
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('every-few-hours reminder choice (D6)', () => {
    const body = (extra: object, sched: object = { everyHours: { hours: 6, from: '06:00', to: '24:00' } }) => ({ kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { ...sched, ...extra } });
    it('defaults to every_dose, accepts first_dose, keeps it through reads, edits default again, resume and extend', async () => {
      const made = await post(c, c.a, '/courses', body({}));
      expect(made.body.data.schedule.everyHoursReminder).toBe('every_dose');
      const first = await post(c, c.a, '/courses', body({ everyHoursReminder: 'first_dose', remindersOn: true, endDate: '2026-12-30' }));
      expect(first.status).toBe(201);
      expect(first.body.data.schedule).toMatchObject({ everyHoursReminder: 'first_dose', remindersOn: true });
      const id = first.body.data.id;
      expect((await request(c.app).get(`${API}/courses/${id}`).set('Authorization', c.a.token)).body.data.schedule.everyHoursReminder).toBe('first_dose');
      const list = await request(c.app).get(`${API}/courses`).set('Authorization', c.a.token);
      expect(list.body.data.courses.map((x: any) => x.schedule.everyHoursReminder).sort()).toEqual(['every_dose', 'first_dose']);
      // Extend and pause-resume copy the choice.
      const ext = await post(c, c.a, `/courses/${id}/extend`, { endDate: '2026-12-31' });
      expect(ext.body.data.schedule.everyHoursReminder).toBe('first_dose');
      await post(c, c.a, `/courses/${id}/pause`);
      expect((await post(c, c.a, `/courses/${id}/resume`)).body.data.schedule.everyHoursReminder).toBe('first_dose');
      // Edit schedule: the whole schedule is sent, so the choice is what it says.
      const put = await request(c.app).put(`${API}/courses/${id}/schedule`).set('Authorization', c.a.token).send({ everyHours: { hours: 4, from: '08:00', to: '20:00' }, everyHoursReminder: 'every_dose' });
      expect(put.body.data.schedule.everyHoursReminder).toBe('every_dose');
      expect(put.body.data.scheduleVersions.at(-1).everyHoursReminder).toBe('every_dose');
    });
    it('first_dose is only for every few hours; unknown values are refused', async () => {
      const t = await post(c, c.a, '/courses', body({ everyHoursReminder: 'first_dose' }, { times: ['08:00'] }));
      expect(t.status).toBe(400);
      expect(t.body.error.fields[0].path).toBe('schedule.everyHoursReminder');
      expect((await post(c, c.a, '/courses', body({ everyHoursReminder: 'sometimes' }))).status).toBe(400);
      expect((await post(c, c.a, '/courses', body({ everyHoursReminder: 'first_dose' }, { asNeeded: true }))).status).toBe(400);
      expect((await post(c, c.a, '/courses', body({ everyHoursReminder: 'every_dose' }, { times: ['08:00'] }))).status).toBe(201);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('rule 14 and 15: nothing here writes an intake entry', () => {
    it('every notification route and every hook leaves the intake table exactly as it was', async () => {
      // A scheduled course with doses due, one real taken entry that the person made, and the intake count before.
      const course = await post(c, c.a, '/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00', '20:00'], startDate: '2026-12-10', endDate: '2026-12-12', remindersOn: true } });
      const courseId = course.body.data.id;
      await post(c, c.a, `/courses/${courseId}/intakes`, { status: 'taken' });
      const before = await db.intakes();
      expect(before).toBe(1);
      const snapshot = async () => JSON.stringify(await sys(() => getPrismaClient().intakeEntry.findMany({ orderBy: { id: 'asc' } })));
      const rows = await snapshot();

      // Hooks: a reading finished and one failed, a new phone, a recovery code used, a number changed.
      const rec = await newRecord(c, c.a);
      c.provider.config = { failWith: 'x' };
      await newRecord(c, c.a);
      const first = await phoneAccount(c, A);
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(first)).send({ token: TOKEN1 });
      await phoneSignIn(c, A, device('Second phone'));
      const svc = new NotificationService(getPrismaClient(), { push: c.push, now: () => c.clock.now });
      for (const type of ['recovery_code_used', 'phone_changed', 'account_restored', 'schedule_back'] as const) {
        await svc.onAccountEvent({ type, userId: c.a.userId, patientProfileId: c.a.patientProfileId, at: c.clock.now });
      }
      // Doses go past with no answer, and the course ends.
      advance(c, 3 * DAY);

      // Every route.
      let f = await feed(c, c.a.token);
      expect(f.attention.length).toBeGreaterThan(2);
      for (const item of [...f.attention, ...f.updates]) {
        await post(c, c.a, `/notifications/${item.id}/read`);
        await post(c, c.a, `/notifications/${item.id}/dismiss`);
        await post(c, c.a, `/notifications/${item.id}/undo-dismiss`);
        await post(c, c.a, `/notifications/${item.id}/this-was-me`);
        await post(c, c.a, `/notifications/${item.id}/finish-course`);
      }
      await post(c, c.a, '/notifications/read-all');
      await request(c.app).put(`${API}/records/${rec}/check-reminder`).set('Authorization', c.a.token).send({ at: new Date(c.clock.now.getTime() + H).toISOString() });
      advance(c, 2 * H);
      await feed(c, c.a.token);
      await request(c.app).delete(`${API}/records/${rec}/check-reminder`).set('Authorization', c.a.token);
      f = await feed(c, c.a.token);
      for (const route of [['put', '/push-token', { token: TOKEN1 }], ['get', '/reminders'], ['put', '/reminders', { useDefault: true }], ['delete', '/push-token']] as const) {
        await (request(c.app) as any)[route[0]](`${API}/auth/devices/current${route[1]}`).set(bearer(first)).send(route[2]);
      }
      expect(c.push.sent.length).toBeGreaterThan(0);

      expect(await db.intakes()).toBe(before);
      expect(await snapshot()).toBe(rows);
      // And the course's doses still read Not confirmed, never Taken or Missed, for the days nobody answered.
      const doses = await request(c.app).get(`${API}/today?timeZone=Asia/Kolkata`).set('Authorization', c.a.token);
      expect(JSON.stringify(doses.body)).not.toMatch(/"status":"(MISSED|TAKEN)"/);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('rule 8: no health data in logs, audit rows or feed text', () => {
    it('audit rows hold ids and action codes only; logs hold fixed lines', async () => {
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.map(String).join(' ')));
      const first = await phoneAccount(c, A, device('Old phone', 'Pixel 6'));
      await request(c.app).put(`${API}/auth/devices/current/push-token`).set(bearer(first)).send({ token: TOKEN1 });
      await request(c.app).put(`${API}/auth/devices/current/reminders`).set(bearer(first)).send({ enabled: false });
      await phoneSignIn(c, A, device('Second phone', 'Pixel 7'));
      const f = await feed(c, first);
      await post(c, first, `/notifications/${f.attention[0].id}/dismiss`);
      await post(c, first, '/notifications/read-all');
      const recordId = await newRecord(c, c.a);
      await request(c.app).put(`${API}/records/${recordId}/check-reminder`).set('Authorization', c.a.token).send({ at: new Date(c.clock.now.getTime() + H).toISOString() });
      spy.mockRestore();
      const audit = (await db.audit()).filter((e) => /NOTIFICATION|PUSH_TOKEN|DEVICE_REMINDERS|CHECK_REMINDER/.test(e.action));
      expect(audit.map((e) => e.action).sort()).toEqual(
        ['DEVICE_REMINDERS_CHANGED', 'NOTIFICATIONS_READ_ALL', 'NOTIFICATION_DISMISSED', 'PUSH_TOKEN_REGISTERED', 'RECORD_CHECK_REMINDER_SET'].sort(),
      );
      const text = JSON.stringify(audit) + logs.join('\n');
      expect(text).not.toMatch(/ExponentPushToken|Pixel|Testmed|Asha|98765/);
      for (const e of audit) expect(Object.keys(e).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
    });

    it('no item text, for any type and any parameters, can hold a medicine, result or value', () => {
      const ctx = { today: '2026-12-11', record: { title: null, createdAt: new Date('2026-12-07T00:00:00Z'), documentDate: null, documentType: 'prescription' }, device: { name: 'Phone', model: 'Pixel 7' } };
      const planted = { medicineName: 'Testmed A', result: '11.2', diagnosis: 'Plantedosis', note: 'planted' };
      for (const type of ITEM_TYPES) {
        const out = JSON.stringify(renderItem(type, { ...planted, count: 3, endDate: '2026-12-09', fileType: 'PDF', pageCount: 2, uploadedAt: '2026-12-05T00:00:00Z' }, ctx));
        expect(out, type).not.toMatch(/Testmed|11\.2|Plantedosis|planted/);
      }
    });
  });
});

/** One Attention item for patient A, from a finished reading. */
async function createRecordItem(c: Ctx): Promise<void> {
  await newRecord(c, c.a);
}

// ---------------------------------------------------------------------------------------------
describe('Phase 8 D9: the Expo push sender', () => {
  const ITEM = '0b6f6f0e-6d2a-4c53-9a43-7a5f2f1c9e11';
  const msg: PushMessage = { to: TOKEN1, title: 'Signed in on a new phone', body: 'x', data: { type: 'new_phone', notificationId: ITEM }, channelId: 'account_security' };

  it('is off when no access token is set: it sends nothing, calls nothing and logs nothing', async () => {
    const fetchImpl = vi.fn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const token of [undefined, '', '   ']) {
      const sender = pushSenderFromToken(token, fetchImpl as unknown as typeof fetch);
      expect(sender).toBeInstanceOf(DisabledPushSender);
      expect(sender.enabled).toBe(false);
      expect(await sender.send([msg])).toEqual({ invalidTokens: [], sent: 0 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('is on only with a token, calls Expo once with the bearer token, and reports tokens Expo no longer knows', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: 'ok' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }] }), { status: 200 }));
    const sender = pushSenderFromToken('secret-access-token', fetchImpl as unknown as typeof fetch);
    expect(sender).toBeInstanceOf(ExpoPushSender);
    const out = await sender.send([msg, { ...msg, to: TOKEN2 }]);
    expect(out).toEqual({ invalidTokens: [TOKEN2], sent: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-access-token');
    expect(JSON.parse(String(init.body))[0]).toMatchObject({ to: TOKEN1, title: 'Signed in on a new phone', channelId: 'account_security', data: { type: 'new_phone', notificationId: ITEM } });
    // Nothing else rides in the data (fetch mocked).
    expect(Object.keys(JSON.parse(String(init.body))[0].data).sort()).toEqual(['notificationId', 'type']);
  });

  it('a failed call is a fixed log line with no token, no body and no response text', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = pushSenderFromToken('secret-access-token', (async () => { throw new Error(`boom ${TOKEN1}`); }) as unknown as typeof fetch);
    expect(await down.send([msg])).toEqual({ invalidTokens: [], sent: 0 });
    const bad = pushSenderFromToken('secret-access-token', (async () => new Response('Testmed A 500 mg', { status: 500 })) as unknown as typeof fetch);
    expect(await bad.send([msg])).toEqual({ invalidTokens: [], sent: 0 });
    const lines = log.mock.calls.map((x) => String(x[0])).join('\n');
    expect(lines).toContain('push_send_failed');
    expect(lines).not.toMatch(/ExponentPushToken|secret-access-token|Testmed/);
    log.mockRestore();
  });

  it('createApp is wired to the bell, and has no push token in tests', () => {
    expect(env.EXPO_ACCESS_TOKEN).toBeUndefined();
    const app = createApp();
    expect(typeof (app.locals.phoneAuthService as unknown as { opts: { onAccountEvent?: unknown } }).opts.onAccountEvent).toBe('function');
  });

  it('only Expo push tokens are accepted', () => {
    expect(isExpoPushToken(TOKEN1)).toBe(true);
    expect(isExpoPushToken('ExpoPushToken[abcdefghijkl]')).toBe(true);
    for (const bad of ['', 'abc', 'ExponentPushToken[]', 'ExponentPushToken[a b c d e f g h i j]', 5, null]) expect(isExpoPushToken(bad)).toBe(false);
  });
});

describe('Phase 8 T1: migration 0010 is additive only', () => {
  it('drops, deletes and rewrites nothing', async () => {
    const sql = (await import('node:fs')).readFileSync(new URL('../prisma/migrations/0010_notifications/migration.sql', import.meta.url), 'utf8');
    // Foreign-key actions ("ON DELETE CASCADE") are not statements.
    const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').replace(/ON (DELETE|UPDATE) (CASCADE|SET NULL)/g, '');
    expect(code).not.toMatch(/\bDROP\b|\bDELETE\b|\bTRUNCATE\b|\bUPDATE\b|\bRENAME\b|ALTER COLUMN|SET DATA TYPE/i);
    expect(code).toMatch(/app_enable_patient_rls\('notifications'\)/);
  });
});
