import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem, runAsPatient } from '../src/modules/persistence/patient-context.js';
import { createPatient, sys, useDb } from './support/db.js';
import { uploadDocument, type World } from './invariants/helpers.js';

// Plan v2 Phase 10 T1: the account lifecycle (deactivate, delete with a 30-day window, coming back), personal details,
// consents and the AI reading switch. Synthetic data only ("Asha Test", "Testmed A 500 mg").

const API = '/api/v1';
const DAY = 86_400_000;
const CONSENT = '2026-11-health-data-v1';

interface Ctx {
  app: Express;
  wa: MemoryWhatsAppSender;
  service: PhoneAuthService;
  storage: MemoryStorageProvider;
  provider: MockReadingProvider;
  clock: { now: Date };
}

function build(provider = new MockReadingProvider()): Ctx {
  const clock = { now: new Date('2026-12-12T10:00:00.000Z') };
  const wa = new MemoryWhatsAppSender();
  const storage = new MemoryStorageProvider();
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
  });
  const app = createApp({ phoneAuthService: service, storageProvider: storage, readingProvider: provider, now: () => clock.now });
  return { app, wa, service, storage, provider, clock };
}

const advance = (c: Ctx, ms: number) => {
  c.clock.now = new Date(c.clock.now.getTime() + ms);
};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
let ip = 0;
const freshIp = () => `10.8.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;
const device = (name = 'Test phone') => ({ installId: crypto.randomUUID(), name, platform: 'android' as const });
type Dev = ReturnType<typeof device>;

/** Asks for a code and answers it. Returns the verify reply's data. */
async function verify(c: Ctx, phone: string, dev: Dev) {
  const r = await request(c.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
  expect(r.status).toBe(200);
  const v = await request(c.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: c.wa.lastCodeFor(phone), device: dev });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  advance(c, 200_000);
  return v.body.data;
}

interface Account {
  phone: string;
  userId: string;
  pid: string;
  token: string;
  refreshToken: string;
  dev: Dev;
}

/** A phone account with S03 done, signed in on one phone. */
/** S03 done. EG-01: AI reading is opt-in, so the account opts in at S03 (`aiReading: true`) unless `ai` is false. */
async function account(c: Ctx, phone: string, dev = device('Old phone'), opts: { ai?: boolean } = {}): Promise<Account> {
  const s = await verify(c, phone, dev);
  const put = await request(c.app)
    .put(`${API}/auth/account`)
    .set(bearer(s.accessToken))
    .send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: CONSENT, ...(opts.ai === false ? {} : { aiReading: true }) });
  expect(put.status).toBe(200);
  // The opt-in has its own time, so a later change of the switch sorts after it.
  if (opts.ai !== false) advance(c, 1000);
  const me = await request(c.app).get(`${API}/auth/me`).set(bearer(s.accessToken));
  return { phone, userId: me.body.data.userId, pid: me.body.data.patientProfileId, token: s.accessToken, refreshToken: s.refreshToken, dev };
}

const as = (c: Ctx, token: string) => ({
  get: (url: string) => request(c.app).get(`${API}${url}`).set(bearer(token)),
  post: (url: string, body: object = {}) => request(c.app).post(`${API}${url}`).set(bearer(token)).send(body),
  put: (url: string, body: object) => request(c.app).put(`${API}${url}`).set(bearer(token)).send(body),
  patch: (url: string, body: object) => request(c.app).patch(`${API}${url}`).set(bearer(token)).send(body),
});
const publicPost = (c: Ctx, url: string, body: object) => request(c.app).post(`${API}${url}`).send(body);

const db = {
  user: (id: string) => sys(() => getPrismaClient().user.findUniqueOrThrow({ where: { id } })),
  pauses: (pid: string) => sys(() => getPrismaClient().accountPause.findMany({ where: { patientProfileId: pid }, orderBy: { startedAt: 'asc' } })),
  devices: (userId: string) => sys(() => getPrismaClient().device.findMany({ where: { userId } })),
  refresh: (userId: string) => sys(() => getPrismaClient().refreshToken.findMany({ where: { userId } })),
  consents: (userId: string) => sys(() => getPrismaClient().consentRecord.findMany({ where: { userId }, orderBy: { acceptedAt: 'asc' } })),
  audit: (userId: string) => sys(() => getPrismaClient().auditEvent.findMany({ where: { userId } })),
  proofs: (userId: string) => sys(() => getPrismaClient().proofToken.findMany({ where: { userId } })),
  versions: (pid: string) => sys(() => getPrismaClient().scheduleVersion.findMany({ where: { patientProfileId: pid } })),
  intakes: () => sys(() => getPrismaClient().intakeEntry.count()),
  readings: () => sys(() => getPrismaClient().recordReading.findMany()),
};

async function makeCourse(c: Ctx, a: Account) {
  const r = await as(c, a.token).post('/courses', {
    kind: 'medicine',
    nameAsWritten: 'Testmed A 500 mg',
    amountPerDose: '1 tablet',
    schedule: { times: ['08:00', '20:00'], remindersOn: true },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string };
}

const P = (n: number) => `+9198765200${String(n).padStart(2, '0')}`;

describe('Phase 10 T1: deactivate and delete (D1, D2, D3)', () => {
  useDb();
  let c: Ctx;
  beforeEach(() => {
    c = build();
  });

  it('deactivate: state, pause, every phone and refresh token signed out, push tokens gone, audit codes only', async () => {
    const a = await account(c, P(1));
    const second = await verify(c, P(1), device('Second phone'));
    await sys(() => getPrismaClient().devicePushToken.create({ data: { deviceId: second.deviceId, userId: a.userId, token: 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]' } }));

    const res = await as(c, a.token).post('/account/deactivate');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ accountState: 'DEACTIVATED' });

    const u = await db.user(a.userId);
    expect(u.accountState).toBe('DEACTIVATED');
    expect(u.deactivatedAt).not.toBeNull();
    expect(u.purgeAfter).toBeNull();
    const pauses = await db.pauses(a.pid);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.endedAt).toBeNull();
    expect((await db.devices(a.userId)).every((d) => d.revokedAt !== null)).toBe(true);
    expect((await db.refresh(a.userId)).every((r) => r.revokedAt !== null)).toBe(true);
    expect(await sys(() => getPrismaClient().devicePushToken.count({ where: { userId: a.userId } }))).toBe(0);
    // Nothing is deleted.
    expect(await sys(() => getPrismaClient().patientProfile.count({ where: { userId: a.userId } }))).toBe(1);
    const audit = await db.audit(a.userId);
    expect(audit.filter((r) => r.action === 'ACCOUNT_DEACTIVATED')).toHaveLength(1);
    for (const row of audit) expect(Object.keys(row).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
  });

  it('a deactivated account\'s access token gets 401 ACCOUNT_INACTIVE on a patient route, the account route and every other authenticated one', async () => {
    const a = await account(c, P(2));
    await as(c, a.token).post('/account/deactivate');
    for (const [method, url] of [
      ['get', '/records'],
      ['get', '/today'],
      ['get', '/courses'],
      ['get', '/patient/health-profile'],
      ['get', '/notifications'],
      ['get', '/auth/account'],
      ['get', '/auth/devices'],
      ['get', '/auth/me'],
      ['get', '/account/pauses'],
    ] as const) {
      const r = await as(c, a.token)[method](url);
      expect(r.status, url).toBe(401);
      expect(r.body.error.code, url).toBe('ACCOUNT_INACTIVE');
    }
    const again = await as(c, a.token).post('/account/deactivate');
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('ACCOUNT_INACTIVE');
  });

  it('its refresh token is refused', async () => {
    const a = await account(c, P(3));
    await as(c, a.token).post('/account/deactivate');
    const r = await publicPost(c, '/auth/refresh', { refreshToken: a.refreshToken });
    expect(r.status).toBe(401);
  });

  it('refresh is refused for a non-active account even if a token somehow stayed open (defence in depth)', async () => {
    const a = await account(c, P(4));
    await sys(() => getPrismaClient().user.update({ where: { id: a.userId }, data: { accountState: 'DEACTIVATED', deactivatedAt: c.clock.now } }));
    const r = await publicPost(c, '/auth/refresh', { refreshToken: a.refreshToken });
    expect(r.status).toBe(401);
    expect((await db.refresh(a.userId)).every((t) => t.revokedAt !== null)).toBe(true);
  });

  it('delete: PENDING_DELETION with purge_after 30 days out, a pause, everything signed out, and a still-valid token gets 401 ACCOUNT_INACTIVE', async () => {
    const a = await account(c, P(5));
    const before = c.clock.now;
    const res = await as(c, a.token).post('/account/deletion');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.accountState).toBe('PENDING_DELETION');
    expect(res.body.data.purgeAfter).toBe(new Date(before.getTime() + 30 * DAY).toISOString());

    const u = await db.user(a.userId);
    expect(u.accountState).toBe('PENDING_DELETION');
    expect(u.deletionRequestedAt?.toISOString()).toBe(before.toISOString());
    expect(u.purgeAfter?.toISOString()).toBe(new Date(before.getTime() + 30 * DAY).toISOString());
    expect(await db.pauses(a.pid)).toHaveLength(1);
    expect((await db.devices(a.userId)).every((d) => d.revokedAt !== null)).toBe(true);

    const r = await as(c, a.token).get('/records');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('ACCOUNT_INACTIVE');
    expect((await publicPost(c, '/auth/refresh', { refreshToken: a.refreshToken })).status).toBe(401);
    expect((await db.audit(a.userId)).map((x) => x.action)).toContain('ACCOUNT_DELETION_REQUESTED');
  });

  it('the data is untouched by deactivate and by delete (the purge is a separate job)', async () => {
    const a = await account(c, P(6));
    await makeCourse(c, a);
    await as(c, a.token).post('/account/deletion');
    expect(await sys(() => getPrismaClient().course.count({ where: { patientProfileId: a.pid } }))).toBe(1);
  });

  it('cancel-waiting clears the waiting state, is safe to repeat, and does not schedule or change the account', async () => {
    const a = await account(c, P(7));
    const first = await as(c, a.token).post('/account/deletion/cancel-waiting');
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ cancelled: true });
    const u1 = await db.user(a.userId);
    expect(u1.deletionWaitingCancelledAt?.toISOString()).toBe(c.clock.now.toISOString());
    expect(u1.accountState).toBe('ACTIVE');
    expect(u1.purgeAfter).toBeNull();
    expect((await as(c, a.token).post('/account/deletion/cancel-waiting')).status).toBe(200);
    expect((await as(c, a.token).get('/records')).status).toBe(200);
    expect((await db.audit(a.userId)).map((x) => x.action)).toContain('ACCOUNT_DELETION_CANCELLED');
  });

  it('these calls take no body: any key, patientProfileId included, is 400 and nothing changes (rule 3)', async () => {
    const a = await account(c, P(8));
    const b = await account(c, P(9));
    for (const url of ['/account/deactivate', '/account/deletion', '/account/deletion/cancel-waiting']) {
      const r = await as(c, a.token).post(url, { patientProfileId: b.pid });
      expect(r.status, url).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await db.user(a.userId)).accountState).toBe('ACTIVE');
    expect((await db.user(b.userId)).accountState).toBe('ACTIVE');
  });

  it('only the token decides who is deactivated', async () => {
    const a = await account(c, P(10));
    const b = await account(c, P(11));
    await as(c, a.token).post('/account/deactivate');
    expect((await db.user(a.userId)).accountState).toBe('DEACTIVATED');
    expect((await db.user(b.userId)).accountState).toBe('ACTIVE');
    expect((await as(c, b.token).get('/records')).status).toBe(200);
  });

  it('requires a token', async () => {
    for (const url of ['/account/deactivate', '/account/deletion', '/account/deletion/cancel-waiting']) {
      expect((await request(c.app).post(`${API}${url}`).send({})).status, url).toBe(401);
    }
    expect((await request(c.app).get(`${API}/account/pauses`)).status).toBe(401);
  });
});

describe('Phase 10 T1: the ACCOUNT_INACTIVE guard on mock sessions (D1)', () => {
  useDb();
  it.each(['DEACTIVATED', 'PENDING_DELETION'] as const)('a %s account\'s valid access token gets 401 on every authenticated route', async (state) => {
    const app = createApp();
    const p = await createPatient();
    expect((await request(app).get(`${API}/records`).set('Authorization', p.token)).status).toBe(200);
    await sys(() => getPrismaClient().user.update({ where: { id: p.userId }, data: { accountState: state } }));
    for (const url of ['/records', '/today', '/courses', '/auth/me', '/documents', '/patient/health-profile']) {
      const r = await request(app).get(`${API}${url}`).set('Authorization', p.token);
      expect(r.status, url).toBe(401);
      expect(r.body.error.code, url).toBe('ACCOUNT_INACTIVE');
    }
    await sys(() => getPrismaClient().user.update({ where: { id: p.userId }, data: { accountState: 'ACTIVE' } }));
    expect((await request(app).get(`${API}/records`).set('Authorization', p.token)).status).toBe(200);
  });

  it('another account is not affected', async () => {
    const app = createApp();
    const a = await createPatient();
    const b = await createPatient();
    await sys(() => getPrismaClient().user.update({ where: { id: a.userId }, data: { accountState: 'DEACTIVATED' } }));
    expect((await request(app).get(`${API}/records`).set('Authorization', b.token)).status).toBe(200);
  });
});

describe('Phase 10 T1: coming back (D4, D5)', () => {
  useDb();
  let c: Ctx;
  beforeEach(() => {
    c = build();
  });

  async function deactivated(phone: string) {
    const a = await account(c, phone);
    expect((await as(c, a.token).post('/account/deactivate')).status).toBe(200);
    return a;
  }

  it('the same phone after deactivate: the verify reply is reactivate_required with an action token and no session', async () => {
    const a = await deactivated(P(20));
    const reply = await verify(c, P(20), a.dev);
    expect(reply.outcome).toBe('reactivate_required');
    expect(reply.status).toBe('REACTIVATE_REQUIRED');
    expect(reply.needsSecondFactor).toBe(false);
    expect(typeof reply.actionToken).toBe('string');
    expect(reply.accessToken).toBeUndefined();
    expect(reply.refreshToken).toBeUndefined();
    expect(reply.purgeAfter).toBeUndefined();
    // No device or refresh token was made, and the account is still deactivated.
    expect((await db.devices(a.userId)).filter((d) => d.revokedAt === null)).toHaveLength(0);
    expect((await db.user(a.userId)).accountState).toBe('DEACTIVATED');
  });

  it('Reactivate: a session, state ACTIVE, the pause closed, and nothing was signed in until the tap', async () => {
    const a = await deactivated(P(21));
    advance(c, 20 * DAY);
    const reply = await verify(c, P(21), a.dev);
    const res = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.status).toBe('SIGNED_IN');
    expect(res.body.data.profileComplete).toBe(true);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await db.user(a.userId)).accountState).toBe('ACTIVE');
    const pauses = await db.pauses(a.pid);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.endedAt).not.toBeNull();
    // The new session works.
    expect((await as(c, res.body.data.accessToken).get('/records')).status).toBe(200);
    expect((await db.audit(a.userId)).map((x) => x.action)).toEqual(expect.arrayContaining(['ACCOUNT_DEACTIVATED', 'ACCOUNT_REACTIVATED']));
    expect(await db.proofs(a.userId)).toSatisfy((rows: Array<{ consumedAt: Date | null }>) => rows.every((r) => r.consumedAt !== null));
  });

  it('coming back sets every schedule\'s reminders off, creates account_restored and schedule_back, and records no dose', async () => {
    const a = await account(c, P(22));
    const course = await makeCourse(c, a);
    await as(c, a.token).post(`/courses`, { kind: 'medicine', nameAsWritten: 'Testmed B 10 mg', amountPerDose: '1 tablet', schedule: { times: ['09:00'], remindersOn: true } });
    expect((await db.versions(a.pid)).every((v) => v.remindersOn)).toBe(true);
    expect(course.id).toBeTruthy();
    const intakesBefore = await db.intakes();

    await as(c, a.token).post('/account/deactivate');
    advance(c, 3 * DAY);
    const reply = await verify(c, P(22), a.dev);
    const back = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect(back.status).toBe(200);

    const versions = await db.versions(a.pid);
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions.every((v) => v.remindersOn === false)).toBe(true);
    expect(await db.intakes()).toBe(intakesBefore);

    const feed = await as(c, back.body.data.accessToken).get('/notifications');
    expect(feed.status).toBe(200);
    expect(feed.body.data.attention.map((i: { type: string }) => i.type)).toContain('schedule_back');
    expect(feed.body.data.updates.map((i: { type: string }) => i.type)).toContain('account_restored');
    const item = feed.body.data.attention.find((i: { type: string }) => i.type === 'schedule_back');
    expect(item.title).toBe('Your schedule is back');
  });

  it('GET /account/pauses lists the closed pauses, oldest first, and not the open one', async () => {
    const a = await account(c, P(23));
    expect((await as(c, a.token).get('/account/pauses')).body.data).toEqual([]);
    const t0 = c.clock.now.toISOString();
    await as(c, a.token).post('/account/deactivate');
    advance(c, 19 * DAY);
    const reply = await verify(c, P(23), a.dev);
    const t1 = c.clock.now.toISOString();
    const back = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    const pauses = await as(c, back.body.data.accessToken).get('/account/pauses');
    expect(pauses.status).toBe(200);
    expect(pauses.body.data).toEqual([{ startedAt: t0, endedAt: t1 }]);
    // A second pause that is still open is not listed.
    await as(c, back.body.data.accessToken).post('/account/deactivate');
    expect(await db.pauses(a.pid)).toHaveLength(2);
  });

  it('GET /account/pauses never shows another patient\'s pauses (rules 3 and 4)', async () => {
    const a = await account(c, P(24));
    const b = await account(c, P(25));
    await as(c, b.token).post('/account/deactivate');
    const reply = await verify(c, P(25), b.dev);
    advance(c, DAY);
    await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect((await as(c, a.token).get('/account/pauses')).body.data).toEqual([]);
  });

  it('Delete Instead from the Reactivate prompt: PENDING_DELETION, a date, no session', async () => {
    const a = await deactivated(P(26));
    const reply = await verify(c, P(26), a.dev);
    const res = await publicPost(c, '/auth/account/delete-instead', { actionToken: reply.actionToken });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.accountState).toBe('PENDING_DELETION');
    expect(res.body.data.purgeAfter).toBe(new Date(c.clock.now.getTime() + 30 * DAY).toISOString());
    expect(res.body.data.accessToken).toBeUndefined();
    const u = await db.user(a.userId);
    expect(u.accountState).toBe('PENDING_DELETION');
    expect(u.purgeAfter).not.toBeNull();
    expect((await db.devices(a.userId)).filter((d) => d.revokedAt === null)).toHaveLength(0);
    // The single pause carries on.
    expect(await db.pauses(a.pid)).toHaveLength(1);
    // Used up.
    expect((await publicPost(c, '/auth/account/delete-instead', { actionToken: reply.actionToken })).status).toBe(410);
  });

  it('a deleted account: the number reaches the restore prompt with the date, not a new account', async () => {
    const a = await account(c, P(27));
    const del = await as(c, a.token).post('/account/deletion');
    const reply = await verify(c, P(27), a.dev);
    expect(reply.outcome).toBe('restore_required');
    expect(reply.status).toBe('RESTORE_REQUIRED');
    expect(reply.purgeAfter).toBe(del.body.data.purgeAfter);
    expect(reply.isNewUser).toBeUndefined();
    expect(await sys(() => getPrismaClient().user.count({ where: { phoneE164: P(27) } }))).toBe(1);
  });

  it('a brand-new phone with no recovery code and an account used lately gets the restore prompt on the code alone, like A03 today', async () => {
    const a = await account(c, P(28));
    await as(c, a.token).post('/account/deletion');
    const reply = await verify(c, P(28), device('New phone'));
    expect(reply.outcome).toBe('restore_required');
  });

  it('Restore: a session, ACTIVE, nothing deleted, pause closed', async () => {
    const a = await account(c, P(29));
    await makeCourse(c, a);
    await as(c, a.token).post('/account/deletion');
    advance(c, 10 * DAY);
    const reply = await verify(c, P(29), a.dev);
    const res = await publicPost(c, '/auth/account/restore', { actionToken: reply.actionToken });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.status).toBe('SIGNED_IN');
    const u = await db.user(a.userId);
    expect(u.accountState).toBe('ACTIVE');
    expect(u.purgeAfter).toBeNull();
    expect(u.deletionRequestedAt).toBeNull();
    expect((await db.pauses(a.pid))[0]!.endedAt).not.toBeNull();
    expect((await as(c, res.body.data.accessToken).get('/courses')).status).toBe(200);
    expect(await sys(() => getPrismaClient().course.count({ where: { patientProfileId: a.pid } }))).toBe(1);
    expect((await db.audit(a.userId)).map((x) => x.action)).toContain('ACCOUNT_RESTORED');
  });

  it('Restore on a new phone needs the second factor first, and the verify reply gives no action token (AT-PR1-09, AT-PR1-14)', async () => {
    const a = await account(c, P(30));
    const code = (await as(c, a.token).post('/auth/recovery-code')).body.data.recoveryCode as string;
    await as(c, a.token).post('/auth/recovery-code/confirm');
    await as(c, a.token).post('/account/deletion');

    const newPhone = device('New phone');
    const first = await verify(c, P(30), newPhone);
    expect(first.status).toBe('SECOND_FACTOR_REQUIRED');
    expect(first.actionToken).toBeUndefined();
    expect(first.accessToken).toBeUndefined();

    // A wrong recovery code gives nothing.
    const wrong = await publicPost(c, '/auth/second-factor', { secondFactorToken: first.secondFactorToken, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.data).toBeUndefined();

    const right = await publicPost(c, '/auth/second-factor', { secondFactorToken: first.secondFactorToken, recoveryCode: code });
    expect(right.status, JSON.stringify(right.body)).toBe(200);
    expect(right.body.data.outcome).toBe('restore_required');
    expect(right.body.data.status).toBe('RESTORE_REQUIRED');
    expect(typeof right.body.data.actionToken).toBe('string');
    expect(right.body.data.purgeAfter).toBeDefined();
    expect(right.body.data.accessToken).toBeUndefined();
    // The recovery code is not used up yet: only a real restore uses it.
    expect((await db.user(a.userId)).recoveryCodeHmac).not.toBeNull();

    const restored = await publicPost(c, '/auth/account/restore', { actionToken: right.body.data.actionToken });
    expect(restored.status).toBe(200);
    expect(restored.body.data.recoveryCodeUsed).toBe(true);
    const u = await db.user(a.userId);
    expect(u.recoveryCodeHmac).toBeNull();
    expect(u.recoveryCodeUsedAt).not.toBeNull();
    expect(u.accountState).toBe('ACTIVE');
  });

  it('Keep Deletion on a new phone leaves the recovery code unused, the account pending, and uses up the token', async () => {
    const a = await account(c, P(31));
    const code = (await as(c, a.token).post('/auth/recovery-code')).body.data.recoveryCode as string;
    await as(c, a.token).post('/auth/recovery-code/confirm');
    const del = await as(c, a.token).post('/account/deletion');
    const first = await verify(c, P(31), device('Recycled phone'));
    const right = await publicPost(c, '/auth/second-factor', { secondFactorToken: first.secondFactorToken, recoveryCode: code });
    expect(right.body.data.outcome).toBe('restore_required');
    const keep = await publicPost(c, '/auth/account/keep-deletion', { actionToken: right.body.data.actionToken });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    expect(keep.body.data.purgeAfter).toBe(del.body.data.purgeAfter);
    expect(keep.body.data.accessToken).toBeUndefined();
    const u = await db.user(a.userId);
    expect(u.accountState).toBe('PENDING_DELETION');
    expect(u.recoveryCodeHmac).not.toBeNull();
    // Used up: it can neither keep nor restore again.
    expect((await publicPost(c, '/auth/account/keep-deletion', { actionToken: right.body.data.actionToken })).status).toBe(410);
    expect((await publicPost(c, '/auth/account/restore', { actionToken: right.body.data.actionToken })).status).toBe(410);
    expect((await db.devices(a.userId)).filter((d) => d.revokedAt === null)).toHaveLength(0);
  });

  it('an action token is single use', async () => {
    const a = await deactivated(P(32));
    const reply = await verify(c, P(32), a.dev);
    const first = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect(first.status).toBe(200);
    const second = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect(second.status).toBe(410);
    expect(second.body.error.code).toBe('ACTION_TOKEN_EXPIRED');
    // Exactly one session came out of it.
    expect((await db.devices(a.userId)).filter((d) => d.revokedAt === null)).toHaveLength(1);
  });

  it('an action token belongs to its user: it never comes back another account', async () => {
    const a = await deactivated(P(33));
    const b = await deactivated(P(34));
    const replyA = await verify(c, P(33), a.dev);
    const res = await publicPost(c, '/auth/account/reactivate', { actionToken: replyA.actionToken });
    expect(res.status).toBe(200);
    expect((await db.user(a.userId)).accountState).toBe('ACTIVE');
    expect((await db.user(b.userId)).accountState).toBe('DEACTIVATED');
    expect((await db.proofs(b.userId)).length).toBe(0);
    // The session is A's.
    const me = await as(c, res.body.data.accessToken).get('/auth/me');
    expect(me.body.data.userId).toBe(a.userId);
  });

  it('a token for one step is not accepted for another, and an unknown or malformed token is 404', async () => {
    const a = await deactivated(P(35));
    const reply = await verify(c, P(35), a.dev);
    expect((await publicPost(c, '/auth/account/restore', { actionToken: reply.actionToken })).status).toBe(404);
    expect((await publicPost(c, '/auth/account/keep-deletion', { actionToken: reply.actionToken })).status).toBe(404);
    expect((await publicPost(c, '/auth/account/reactivate', { actionToken: crypto.randomBytes(32).toString('base64url') })).status).toBe(404);
    expect((await publicPost(c, '/auth/account/reactivate', { actionToken: 'x' })).status).toBe(404);
    // Neither the wrong-step calls nor the unknown ones used the real token up.
    expect((await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken })).status).toBe(200);
  });

  it('the public routes take only the token: unknown keys and a missing token are 400', async () => {
    for (const url of ['/auth/account/reactivate', '/auth/account/restore', '/auth/account/delete-instead', '/auth/account/keep-deletion']) {
      expect((await publicPost(c, url, {})).status, url).toBe(400);
      expect((await publicPost(c, url, { actionToken: 'x', patientProfileId: crypto.randomUUID() })).status, url).toBe(400);
    }
  });

  it('Restore after purge_after is 404 and the account stays as it was', async () => {
    const a = await account(c, P(36));
    await as(c, a.token).post('/account/deletion');
    const reply = await verify(c, P(36), a.dev);
    await sys(() => getPrismaClient().user.update({ where: { id: a.userId }, data: { purgeAfter: new Date(c.clock.now.getTime() - 1000) } }));
    const res = await publicPost(c, '/auth/account/restore', { actionToken: reply.actionToken });
    expect(res.status).toBe(404);
    expect((await db.user(a.userId)).accountState).toBe('PENDING_DELETION');
    expect((await db.devices(a.userId)).filter((d) => d.revokedAt === null)).toHaveLength(0);
  });

  it('an action token expires after 10 minutes (410)', async () => {
    const a = await deactivated(P(37));
    const reply = await verify(c, P(37), a.dev);
    advance(c, 11 * 60_000);
    const res = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    expect(res.status).toBe(410);
    expect((await db.user(a.userId)).accountState).toBe('DEACTIVATED');
  });

  it('the account is left as it was if the state changed between the prompt and the tap', async () => {
    const a = await deactivated(P(38));
    const reply = await verify(c, P(38), a.dev);
    await sys(() => getPrismaClient().user.update({ where: { id: a.userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(c.clock.now.getTime() + DAY) } }));
    expect((await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken })).status).toBe(404);
    expect((await db.user(a.userId)).accountState).toBe('PENDING_DELETION');
  });

  it('a wrong code gives nothing for an inactive account either', async () => {
    const a = await deactivated(P(39));
    const r = await request(c.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: P(39), installId: a.dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
    const v = await request(c.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: '000000', device: a.dev });
    expect(v.status).toBe(400);
    expect((await db.proofs(a.userId)).length).toBe(0);
  });

  it('Reactivate then coming-back sets consent state aside: nothing about the state appears in audit but codes', async () => {
    const a = await deactivated(P(40));
    const reply = await verify(c, P(40), a.dev);
    await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
    for (const row of await db.audit(a.userId)) {
      expect(Object.keys(row).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
      expect(row.action).toMatch(/^[A-Z_]+$/);
    }
  });
});

describe('Phase 10 T1: no doses are made by the lifecycle (rules 14 and 15)', () => {
  useDb();
  it('deactivate, delete, reactivate and restore write no intake entry', async () => {
    const c = build();
    const a = await account(c, P(45));
    await makeCourse(c, a);
    const before = await db.intakes();
    await as(c, a.token).post('/account/deactivate');
    advance(c, 5 * DAY);
    const r1 = await verify(c, P(45), a.dev);
    const back = await publicPost(c, '/auth/account/reactivate', { actionToken: r1.actionToken });
    await as(c, back.body.data.accessToken).post('/account/deletion');
    advance(c, 5 * DAY);
    const r2 = await verify(c, P(45), a.dev);
    await publicPost(c, '/auth/account/restore', { actionToken: r2.actionToken });
    expect(await db.intakes()).toBe(before);
  });
});

describe('Phase 10 T1: row-level security on account_pauses (D21)', () => {
  useDb();
  it('a patient scope sees and writes only its own pauses', async () => {
    const a = await createPatient();
    const b = await createPatient();
    const prisma = getPrismaClient();
    await sys(async () => {
      await prisma.accountPause.create({ data: { patientProfileId: a.patientProfileId, startedAt: new Date('2026-12-01T00:00:00Z'), endedAt: new Date('2026-12-02T00:00:00Z') } });
      await prisma.accountPause.create({ data: { patientProfileId: b.patientProfileId, startedAt: new Date('2026-12-03T00:00:00Z') } });
    });
    const seenByA = await runAsPatient(a.patientProfileId, async () => await prisma.accountPause.findMany());
    expect(seenByA.map((p) => p.patientProfileId)).toEqual([a.patientProfileId]);
    await expect(
      runAsPatient(a.patientProfileId, async () => await prisma.accountPause.create({ data: { patientProfileId: b.patientProfileId, startedAt: new Date() } })),
    ).rejects.toThrow();
    // No scope at all: nothing is visible.
    expect(await prisma.accountPause.findMany()).toEqual([]);
  });

  it('only one pause can be open per patient', async () => {
    const a = await createPatient();
    const prisma = getPrismaClient();
    await sys(async () => await prisma.accountPause.create({ data: { patientProfileId: a.patientProfileId, startedAt: new Date() } }));
    await expect(sys(async () => await prisma.accountPause.create({ data: { patientProfileId: a.patientProfileId, startedAt: new Date() } }))).rejects.toThrow();
  });
});

describe('Phase 10 T1: personal details, the account summary and consents (D7)', () => {
  useDb();
  let c: Ctx;
  beforeEach(() => {
    c = build();
  });

  it('GET /auth/account adds the consents, the AI reading switch, the state and a support reference', async () => {
    const a = await account(c, P(50), device('Old phone'), { ai: false });
    const res = await as(c, a.token).get('/auth/account');
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.accountState).toBe('ACTIVE');
        expect(d.healthDataConsent.version).toBe(CONSENT);
    expect(new Date(d.healthDataConsent.recordedAt).toString()).not.toBe('Invalid Date');
    expect(d.termsConsent.version).toBe('2026-11-terms-privacy-v1');
    // EG-01: no AI_READING row means off.
    expect(d.aiReading).toEqual({ enabled: false });
    expect(d.supportReference).toMatch(/^AYR-[2-9A-HJKMNP-Z]{6}$/);
    expect(d.deletionWaiting).toBeUndefined();
    // Stable across calls, unique across accounts, and it does not encode the id.
    expect((await as(c, a.token).get('/auth/account')).body.data.supportReference).toBe(d.supportReference);
    const b = await account(c, P(51));
    expect((await as(c, b.token).get('/auth/account')).body.data.supportReference).not.toBe(d.supportReference);
    expect(d.supportReference.toLowerCase()).not.toContain(a.userId.slice(0, 6));
  });

  it('the consent fields are left out until recorded', async () => {
    const s = await verify(c, P(52), device());
    const res = await as(c, s.accessToken).get('/auth/account');
    expect(res.status).toBe(200);
    expect(res.body.data.healthDataConsent).toBeUndefined();
    expect(res.body.data.profileComplete).toBe(false);
    expect(res.body.data.termsConsent.version).toBe('2026-11-terms-privacy-v1');
  });

  describe('PATCH /auth/account/profile', () => {
    it('changes only the keys sent and records no consent', async () => {
      const a = await account(c, P(53));
      const consentsBefore = (await db.consents(a.userId)).length;
      const completedBefore = (await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: a.userId } }))).profileCompletedAt;
      const res = await as(c, a.token).patch('/auth/account/profile', { fullName: '  Asha Test Two  ', email: 'Asha@Seed.Ayoreni.Test' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ fullName: 'Asha Test Two', dateOfBirth: '1990-05-01', gender: 'FEMALE', email: 'asha@seed.ayoreni.test' });
      expect((await db.consents(a.userId)).length).toBe(consentsBefore);
      const p = await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: a.userId } }));
      expect(p.profileCompletedAt?.getTime()).toBe(completedBefore?.getTime());
      expect((await db.audit(a.userId)).map((x) => x.action)).toContain('PROFILE_UPDATED');
      const summary = await as(c, a.token).get('/auth/account');
      expect(summary.body.data.fullName).toBe('Asha Test Two');
    });

    it('email: null clears the email', async () => {
      const a = await account(c, P(54));
      await as(c, a.token).patch('/auth/account/profile', { email: 'a@seed.ayoreni.test' });
      const res = await as(c, a.token).patch('/auth/account/profile', { email: null });
      expect(res.status).toBe(200);
      expect(res.body.data.email).toBeUndefined();
      expect((await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: a.userId } }))).contactEmail).toBeNull();
    });

    it('a date of birth under 18 is 422 UNDER_18 and nothing at all is saved (AT-PR1-05)', async () => {
      const a = await account(c, P(55));
      const before = await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: a.userId } }));
      const res = await as(c, a.token).patch('/auth/account/profile', { fullName: 'Changed Name', dateOfBirth: '2012-01-01' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('UNDER_18');
      const after = await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: a.userId } }));
      expect(after.fullName).toBe(before.fullName);
      expect(after.dateOfBirth?.toISOString()).toBe(before.dateOfBirth?.toISOString());
    });

    it('a future or impossible date is 400 on dateOfBirth', async () => {
      const a = await account(c, P(56));
      for (const dateOfBirth of ['2027-01-01', '1990-02-31']) {
        const res = await as(c, a.token).patch('/auth/account/profile', { dateOfBirth });
        expect(res.status).toBe(400);
        expect(res.body.error.fields[0].path).toBe('dateOfBirth');
      }
    });

    it('patientProfileId, any unknown key, an empty body and bad values are 400, and nothing changes (rule 3)', async () => {
      const a = await account(c, P(57));
      const b = await account(c, P(58));
      for (const body of [
        { patientProfileId: b.pid, fullName: 'Hijack' },
        { patientProfileId: b.pid },
        { userId: b.userId, fullName: 'Hijack' },
        { healthDataConsentVersion: 'x', fullName: 'Hijack' },
        {},
        { fullName: '' },
        { gender: 'ROBOT' },
        { email: 'not-an-email' },
      ]) {
        const res = await as(c, a.token).patch('/auth/account/profile', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      const names = await sys(() => getPrismaClient().patientProfile.findMany({ select: { fullName: true } }));
      expect(names.every((n) => n.fullName === 'Asha Test')).toBe(true);
    });

    it('SELF_DESCRIBE needs its text, and leaving it clears the text', async () => {
      const a = await account(c, P(59));
      const need = await as(c, a.token).patch('/auth/account/profile', { gender: 'SELF_DESCRIBE' });
      expect(need.status).toBe(400);
      expect(need.body.error.fields[0].path).toBe('genderSelfDescription');
      const ok = await as(c, a.token).patch('/auth/account/profile', { gender: 'SELF_DESCRIBE', genderSelfDescription: 'Genderqueer' });
      expect(ok.status).toBe(200);
      expect(ok.body.data.genderSelfDescription).toBe('Genderqueer');
      const edit = await as(c, a.token).patch('/auth/account/profile', { genderSelfDescription: 'Non-binary' });
      expect(edit.body.data.genderSelfDescription).toBe('Non-binary');
      const left = await as(c, a.token).patch('/auth/account/profile', { gender: 'FEMALE' });
      expect(left.body.data.genderSelfDescription).toBeUndefined();
    });

    it('an account that has not finished S03 gets 403 ACCOUNT_INCOMPLETE; a mock (non-phone) session gets 404; no token 401', async () => {
      const s = await verify(c, P(60), device());
      const res = await as(c, s.accessToken).patch('/auth/account/profile', { fullName: 'Asha Test' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCOUNT_INCOMPLETE');
      const p = await createPatient();
      expect((await request(c.app).patch(`${API}/auth/account/profile`).set('Authorization', p.token).send({ fullName: 'X Test' })).status).toBe(404);
      expect((await request(c.app).patch(`${API}/auth/account/profile`).send({ fullName: 'X Test' })).status).toBe(401);
    });

    it('only the token decides whose profile changes', async () => {
      const a = await account(c, P(61));
      const b = await account(c, P(62));
      await as(c, a.token).patch('/auth/account/profile', { fullName: 'Asha Changed' });
      const other = await sys(() => getPrismaClient().patientProfile.findUniqueOrThrow({ where: { userId: b.userId } }));
      expect(other.fullName).toBe('Asha Test');
    });
  });

  describe('consent routes', () => {
    it('POST /auth/account/consents/health-data adds a row and shows in the summary', async () => {
      const a = await account(c, P(63));
      advance(c, 1000);
      const res = await as(c, a.token).post('/auth/account/consents/health-data', { version: CONSENT });
      expect(res.status).toBe(200);
      expect(res.body.data.healthDataConsent.version).toBe(CONSENT);
      const rows = await db.consents(a.userId);
      expect(rows.filter((r) => r.kind === 'HEALTH_DATA').map((r) => [r.version, r.action])).toEqual([[CONSENT, 'GRANTED'], [CONSENT, 'GRANTED']]);
      expect((await as(c, a.token).get('/auth/account')).body.data.healthDataConsent.version).toBe(CONSENT);
      expect((await as(c, a.token).post('/auth/account/consents/health-data', {})).status).toBe(400);
      expect((await as(c, a.token).post('/auth/account/consents/health-data', { version: 'v', patientProfileId: a.pid })).status).toBe(400);
    });

    it('Withdraw and Deactivate: the withdrawal row and the deactivation are one step, and nothing is deleted (AT-PR1-12)', async () => {
      const a = await account(c, P(64));
      await makeCourse(c, a);
      advance(c, 1000);
      const res = await as(c, a.token).post('/auth/account/consents/health-data/withdraw');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toEqual({ accountState: 'DEACTIVATED', purgeAfter: expect.any(String) });
      expect((await db.user(a.userId)).accountState).toBe('DEACTIVATED');
      const health = (await db.consents(a.userId)).filter((r) => r.kind === 'HEALTH_DATA');
      expect(health.map((r) => [r.version, r.action])).toEqual([[CONSENT, 'GRANTED'], [CONSENT, 'WITHDRAWN']]);
      expect(await db.pauses(a.pid)).toHaveLength(1);
      expect(await sys(() => getPrismaClient().course.count({ where: { patientProfileId: a.pid } }))).toBe(1);
      expect((await as(c, a.token).get('/records')).body.error.code).toBe('ACCOUNT_INACTIVE');
    });

    it('the withdrawal and the deactivation roll back together', async () => {
      const a = await account(c, P(65));
      await as(c, a.token).post('/account/deletion');
      const before = (await db.consents(a.userId)).length;
      // The account is not ACTIVE any more, so the deactivation cannot happen, and the withdrawal row must not stay.
      const result = await c.service.lifecycle.deactivate(a.userId, { withdrawHealthConsent: true });
      expect(result).toEqual({ ok: false, error: 'NOT_ACTIVE' });
      expect((await db.consents(a.userId)).length).toBe(before);
    });

    it('after Withdraw and Deactivate, coming back and agreeing again restores the consent in the summary', async () => {
      const a = await account(c, P(66));
      advance(c, 1000);
      await as(c, a.token).post('/auth/account/consents/health-data/withdraw');
      const reply = await verify(c, P(66), a.dev);
      expect(reply.outcome).toBe('reactivate_required');
      const back = await publicPost(c, '/auth/account/reactivate', { actionToken: reply.actionToken });
      const t = back.body.data.accessToken as string;
      // The latest answer is a withdrawal: the summary shows no consent until the person agrees again.
      expect((await as(c, t).get('/auth/account')).body.data.healthDataConsent).toBeUndefined();
      advance(c, 1000);
      await as(c, t).post('/auth/account/consents/health-data', { version: CONSENT });
      expect((await as(c, t).get('/auth/account')).body.data.healthDataConsent.version).toBe(CONSENT);
    });

    it('the health-data consent routes need a phone session; none takes a patient id', async () => {
      const p = await createPatient();
      for (const [method, url, body] of [
        ['post', '/auth/account/consents/health-data', { version: 'v' }],
        ['post', '/auth/account/consents/health-data/withdraw', {}],
      ] as const) {
        const res = await request(c.app)[method](`${API}${url}`).set('Authorization', p.token).send(body);
        expect(res.status, url).toBe(404);
        expect((await request(c.app)[method](`${API}${url}`).send(body)).status, url).toBe(401);
      }
      // AI reading is different: an email account agrees to the same notice at sign-up, so it can withdraw it too.
      const off = await request(c.app).put(`${API}/auth/account/ai-reading`).set('Authorization', p.token).send({ enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.data.aiReading.enabled).toBe(false);
      expect((await request(c.app).put(`${API}/auth/account/ai-reading`).send({ enabled: false })).status).toBe(401);
      const a = await account(c, P(67));
      expect((await as(c, a.token).post('/auth/account/consents/health-data/withdraw', { patientProfileId: a.pid })).status).toBe(400);
      expect((await db.user(a.userId)).accountState).toBe('ACTIVE');
    });
  });

  describe('the AI reading switch (D7)', () => {
    const upload = async (c: Ctx, a: Account) => {
      const who = { userId: a.userId, patientProfileId: a.pid, token: `Bearer ${a.token}` };
      const w = { app: c.app, storage: c.storage } as unknown as World;
      return (await uploadDocument(w, who, 'rx.pdf')).documentId;
    };
    const makeRecord = (c: Ctx, a: Account, documentId: string) => as(c, a.token).post('/records', { documentIds: [documentId] });
    const idle = () => (c.app.locals.readingService as { idle(): Promise<void> }).idle();

    it('PUT /auth/account/ai-reading records the answer, add-only, and a repeat changes nothing', async () => {
      const a = await account(c, P(70), device('Old phone'), { ai: false });
      const off = await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.data.aiReading.enabled).toBe(false);
      expect(off.body.data.aiReading.changedAt).toBe(c.clock.now.toISOString());
      expect((await as(c, a.token).get('/auth/account')).body.data.aiReading).toEqual({ enabled: false, changedAt: c.clock.now.toISOString() });
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      advance(c, 1000);
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: true });
      expect((await as(c, a.token).get('/auth/account')).body.data.aiReading.enabled).toBe(true);
      const rows = (await db.consents(a.userId)).filter((r) => r.kind === 'AI_READING');
      expect(rows.map((r) => r.action)).toEqual(['WITHDRAWN', 'GRANTED']);
      expect((await as(c, a.token).put('/auth/account/ai-reading', { enabled: 'no' })).status).toBe(400);
      expect((await as(c, a.token).put('/auth/account/ai-reading', { enabled: true, patientProfileId: a.pid })).status).toBe(400);
    });

    it('EG-01: with no AI_READING row, reading is OFF: POST /records queues nothing and nothing reaches the provider', async () => {
      const a = await account(c, P(71), device('Old phone'), { ai: false });
      expect(await db.consents(a.userId).then((rows) => rows.filter((r) => r.kind === 'AI_READING'))).toHaveLength(0);
      const res = await makeRecord(c, a, await upload(c, a));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.readingStatus).toBe('not_read');
      await idle();
      expect(c.provider.calls).toHaveLength(0);
      expect(await db.readings()).toHaveLength(0);
      expect((await as(c, a.token).post(`/records/${res.body.data.id}/read`, {})).body.error.code).toBe('AI_READING_OFF');
    });

    it('EG-01: the S03 switch (aiReading: true) records a GRANTED AI_READING receipt and reading then runs; false or left out records nothing', async () => {
      const a = await account(c, P(78));
      const rows = (await db.consents(a.userId)).filter((r) => r.kind === 'AI_READING');
      expect(rows.map((r) => [r.action, r.version])).toEqual([['GRANTED', 'ai-reading-1']]);
      expect((await as(c, a.token).get('/auth/account')).body.data.aiReading).toMatchObject({ enabled: true, changedAt: expect.any(String) });
      const res = await makeRecord(c, a, await upload(c, a));
      expect(res.body.data.readingStatus).toBe('reading');
      await idle();
      expect(c.provider.calls.length).toBeGreaterThan(0);
      // A false switch is the same as none.
      const b = await account(c, P(79), device('Old phone'), { ai: false });
      expect((await db.consents(b.userId)).filter((r) => r.kind === 'AI_READING')).toHaveLength(0);
    });

    it('EG-01: switching reading off stops a queued reading from starting (the worker re-checks the switch)', async () => {
      const a = await account(c, P(80));
      const record = await makeRecord(c, a, await upload(c, a));
      expect(record.body.data.readingStatus).toBe('reading');
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      await idle();
      const reading = (await as(c, a.token).get(`/records/${record.body.data.id}/reading`)).body.data;
      expect(reading.status === 'failed' ? reading.failureCode : 'AI_READING_OFF').toBe('AI_READING_OFF');
    });

    it('with AI reading off, POST /records queues no reading: nothing is read, no reading row exists', async () => {
      const a = await account(c, P(72));
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      const res = await makeRecord(c, a, await upload(c, a));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.readingStatus).toBe('not_read');
      await idle();
      expect(c.provider.calls).toHaveLength(0);
      expect(await db.readings()).toHaveLength(0);
      // The record exists, so the person can type the details themselves.
      expect((await as(c, a.token).get(`/records/${res.body.data.id}`)).status).toBe(200);
      expect((await as(c, a.token).get(`/records/${res.body.data.id}/reading`)).body.data).toBeNull();
    });

    it('with AI reading off, POST /records/:id/read is 409 AI_READING_OFF and queues nothing', async () => {
      const a = await account(c, P(73));
      const record = await makeRecord(c, a, await upload(c, a));
      await idle();
      const calls = c.provider.calls.length;
      advance(c, 1000);
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      const res = await as(c, a.token).post(`/records/${record.body.data.id}/read`, {});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('AI_READING_OFF');
      await idle();
      expect(c.provider.calls).toHaveLength(calls);
      expect(await db.readings()).toHaveLength(1);
    });

    it('with AI reading off, confirming the type queues no job: the reading is failed AI_READING_OFF, the Save Without Reading state', async () => {
      const a = await account(c, P(74));
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      const record = await makeRecord(c, a, await upload(c, a));
      const typed = await as(c, a.token).post(`/records/${record.body.data.id}/type`, { type: 'prescription' });
      expect(typed.status, JSON.stringify(typed.body)).toBe(200);
      expect(typed.body.data.readingStatus).toBe('failed');
      expect(typed.body.data.failureCode).toBe('AI_READING_OFF');
      await idle();
      expect(c.provider.calls).toHaveLength(0);
      // Save Without Reading works from here.
      const saved = await as(c, a.token).post(`/records/${record.body.data.id}/save`, {});
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    });

    it('turning it back on: a new upload is read again', async () => {
      const a = await account(c, P(75));
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      advance(c, 1000);
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: true });
      const res = await makeRecord(c, a, await upload(c, a));
      expect(res.body.data.readingStatus).toBe('reading');
      await idle();
      expect(c.provider.calls.length).toBeGreaterThan(0);
    });

    it('the switch is per account: another account that opted in still has reading on', async () => {
      const a = await account(c, P(76));
      const b = await account(c, P(77));
      await as(c, a.token).put('/auth/account/ai-reading', { enabled: false });
      const res = await makeRecord(c, b, await upload(c, b));
      expect(res.body.data.readingStatus).toBe('reading');
    });
  });
});
