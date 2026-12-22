import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService, recoveryCodeState } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { sys, useDb } from './support/db.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { KeyedHasher, normalizeRecoveryCode } from '../src/modules/phone-auth/keyed-hash.js';
import { cleanDeviceModel } from '../src/modules/phone-auth/device-model.js';
import { PHONE_AUTH_LIMITS as L } from '../src/modules/phone-auth/limits.js';

// Plan v2 T4: P01 (proof before a change of number), P02 (recover on a new number), PR-04 (recovery-code
// state, device model, sign out other devices). Synthetic numbers and names only.

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const A = '+919876500011';
const B = '+919876500012';
const C = '+919876500013';
const NEW1 = '+919876500021';
const NEW2 = '+919876500022';
const WRONG_RC = 'AAAA-BBBB-CCCC-DDDD';

interface World {
  app: Express;
  service: PhoneAuthService;
  wa: MemoryWhatsAppSender;
  clock: { now: Date };
}

function build(): World {
  const wa = new MemoryWhatsAppSender();
  const clock = { now: new Date('2026-12-07T10:00:00.000Z') };
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
  });
  return { app: createApp({ phoneAuthService: service }), service, wa, clock };
}

let ipCounter = 0;
/** A fresh client address per call, so the per-IP limits don't get in the way of the per-number ones. */
const freshIp = () => `10.8.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const advance = (w: World, seconds: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + seconds * 1000);
};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const device = (name = 'Test phone', model?: string, installId: string = crypto.randomUUID()) => ({
  installId,
  name,
  platform: 'android' as const,
  ...(model !== undefined ? { model } : {}),
});

const db = {
  users: () => sys(() => getPrismaClient().user.findMany({ orderBy: { createdAt: 'asc' } })),
  userByPhone: (phone: string) => sys(() => getPrismaClient().user.findUnique({ where: { phoneE164: phone } })),
  devices: (userId?: string) => sys(() => getPrismaClient().device.findMany({ where: userId ? { userId } : {}, orderBy: { createdAt: 'asc' } })),
  audit: () => sys(async () => (await getPrismaClient().auditEvent.findMany({ orderBy: { createdAt: 'asc' } })).map(({ id: _i, ...e }) => e)),
  counters: () => sys(() => getPrismaClient().recoveryAttempt.findMany()),
  proofs: () => sys(() => getPrismaClient().proofToken.findMany()),
  tokens: (userId: string) => sys(() => getPrismaClient().refreshToken.findMany({ where: { userId } })),
};

async function signIn(w: World, phone: string, dev = device()) {
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: TERMS });
  expect(r.status).toBe(200);
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: dev });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data;
}

/**
 * Makes a recovery code. `aged` (the default) backdates it by 25 hours: since the December 2026 review a code made in the last
 * 24 hours is not accepted as a change-of-number proof, and these suites test the long-saved case.
 */
async function makeRecoveryCode(w: World, token: string, opts: { aged?: boolean; changeToken?: string } = {}): Promise<string> {
  const r = await request(w.app).post(`${API}/auth/recovery-code`).set(bearer(token)).send(opts.changeToken ? { changeToken: opts.changeToken } : {});
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  if (opts.aged !== false) {
    await sys(() => getPrismaClient().user.updateMany({ where: { recoveryCodeHmac: { not: null } }, data: { recoveryCodeCreatedAt: new Date(w.clock.now.getTime() - 25 * 3600 * 1000) } }));
  }
  return r.body.data.recoveryCode;
}

/** A change token from a code sent to the current number, for replacing a recovery code (H1). */
async function proofFromNumber(w: World, token: string, phone: string): Promise<string> {
  const ask = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(bearer(token)).set('X-Forwarded-For', freshIp()).send({ installId: crypto.randomUUID() });
  const v = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(token)).send({ requestId: ask.body.data.requestId, code: w.wa.lastCodeFor(phone) });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data.changeToken;
}

const account = async (w: World, token: string) => (await request(w.app).get(`${API}/auth/account`).set(bearer(token))).body.data;
const me = (w: World, token: string) => request(w.app).get(`${API}/auth/me`).set(bearer(token));

describe('Plan v2 T4: recovery and devices', () => {
  useDb();
  let w: World;

  it('T3-34: a code never confirmed as saved is not asked for on a new phone; a confirmed one is', async () => {
    w = build();
    const first = await signIn(w, A);
    await makeRecoveryCode(w, first.accessToken, { aged: false });
    expect((await signIn(w, A)).status).toBe('SIGNED_IN');
    expect((await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken))).status).toBe(200);
    // Asked for at once: the 24-hour rule is about using a code as proof for a number change, not about sign-in.
    expect((await signIn(w, A)).status).toBe('SECOND_FACTOR_REQUIRED');
  });
  beforeEach(() => {
    w = build();
  });

  // ---------------------------------------------------------------------------------------------
  describe('PR-04: recovery-code state', () => {
    it('goes none, unconfirmed, set, used, unconfirmed: the account tells the app which', async () => {
      const first = await signIn(w, A, device('Old phone'));
      expect((await account(w, first.accessToken)).recoveryCode).toEqual({ state: 'none' });
      expect((await account(w, first.accessToken)).hasRecoveryCode).toBe(false);

      // Nothing to confirm yet.
      const none = await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken));
      expect(none.status).toBe(409);
      expect(none.body.error.code).toBe('NO_RECOVERY_CODE');

      const code = await makeRecoveryCode(w, first.accessToken);
      const made = (await account(w, first.accessToken)).recoveryCode;
      expect(made).toEqual({ state: 'unconfirmed', madeAt: expect.any(String) });
      expect((await account(w, first.accessToken)).hasRecoveryCode).toBe(true);

      const confirmed = await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken));
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.data).toMatchObject({ confirmed: true, state: 'set', confirmedAt: expect.any(String), madeAt: expect.any(String) });
      expect(confirmed.body.data).not.toHaveProperty('usedAt');
      // Ticking again changes nothing, including the time.
      advance(w, 120);
      const again = await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken));
      expect(again.body.data.confirmedAt).toBe(confirmed.body.data.confirmedAt);

      // Used at a new phone's sign-in: "used" until a new one is made.
      const newDev = device('New phone');
      const req = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: newDev.installId, termsVersion: TERMS });
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: req.body.data.requestId, code: w.wa.lastCodeFor(A), device: newDev });
      const second = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: v.body.data.secondFactorToken, recoveryCode: code });
      expect(second.status).toBe(200);
      const used = (await account(w, second.body.data.accessToken)).recoveryCode;
      expect(used).toEqual({ state: 'used', usedAt: expect.any(String) });

      await makeRecoveryCode(w, second.body.data.accessToken);
      expect((await account(w, second.body.data.accessToken)).recoveryCode).toEqual({ state: 'unconfirmed', madeAt: expect.any(String) });
    });

    it('a new code replaces the old one at once, and is unconfirmed until the tick', async () => {
      const s = await signIn(w, A);
      const oldCode = await makeRecoveryCode(w, s.accessToken);
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(s.accessToken));
      const newCode = await makeRecoveryCode(w, s.accessToken, { changeToken: await proofFromNumber(w, s.accessToken, A) });
      expect(newCode).not.toBe(oldCode);
      expect((await account(w, s.accessToken)).recoveryCode.state).toBe('unconfirmed');
      // The old code no longer proves anything.
      const wrong = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(s.accessToken)).send({ recoveryCode: oldCode });
      expect(wrong.status).toBe(400);
      const right = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(s.accessToken)).send({ recoveryCode: newCode });
      expect(right.status).toBe(200);
    });

    it('the state function reads the three columns', () => {
      const base = { recoveryCodeHmac: null, recoveryCodeConfirmedAt: null, recoveryCodeUsedAt: null };
      expect(recoveryCodeState(base)).toBe('none');
      expect(recoveryCodeState({ ...base, recoveryCodeUsedAt: new Date() })).toBe('used');
      expect(recoveryCodeState({ ...base, recoveryCodeHmac: 'x' })).toBe('unconfirmed');
      expect(recoveryCodeState({ ...base, recoveryCodeHmac: 'x', recoveryCodeConfirmedAt: new Date() })).toBe('set');
    });

    it('is for phone sessions only, and only ever the caller’s own', async () => {
      const a = await signIn(w, A);
      const b = await signIn(w, B);
      await makeRecoveryCode(w, a.accessToken);
      expect((await request(w.app).post(`${API}/auth/recovery-code/confirm`).set('Authorization', 'Bearer mock-access-jwt-userA')).status).toBe(404);
      // B confirming has no effect on A's code: B has none.
      expect((await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(b.accessToken))).status).toBe(409);
      expect((await account(w, a.accessToken)).recoveryCode.state).toBe('unconfirmed');
    });

    it('codes that existed before the confirm step count as confirmed (migration backfill)', async () => {
      // The migration copies recovery_code_created_at into recovery_code_confirmed_at for existing codes.
      const sql = (await import('node:fs')).readFileSync(new URL('../prisma/migrations/0003_recovery_devices/migration.sql', import.meta.url), 'utf8');
      expect(sql).toMatch(/SET "recovery_code_confirmed_at" = "recovery_code_created_at"/);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('PR-04: device model', () => {
    it('cleans the model: control characters out, 64 characters at most, empty is none', () => {
      expect(cleanDeviceModel('Pixel 7')).toBe('Pixel 7');
      expect(cleanDeviceModel('Pi\u0000xel\n 7‮​')).toBe('Pixel 7');
      expect(cleanDeviceModel('  iPhone \t 15  ')).toBe('iPhone 15');
      expect(cleanDeviceModel('x'.repeat(200))).toBe('x'.repeat(64));
      expect(Array.from(cleanDeviceModel('😀'.repeat(100))!)).toHaveLength(64);
      expect(cleanDeviceModel('\u0007\u0000 ')).toBeNull();
      expect(cleanDeviceModel(42)).toBeNull();
      expect(cleanDeviceModel(undefined)).toBeNull();
    });

    it('is stored on sign-in and listed, cleaned and cut', async () => {
      const s = await signIn(w, A, device('Asha’s phone', `Pixel\u0000 7\u001b[31m${'z'.repeat(100)}`));
      const list = (await request(w.app).get(`${API}/auth/devices`).set(bearer(s.accessToken))).body.data;
      expect(list).toHaveLength(1);
      expect(list[0].model).toHaveLength(64);
      expect(list[0].model.startsWith('Pixel 7[31m')).toBe(true);
      // eslint-disable-next-line no-control-regex
      expect(list[0].model).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(list[0]).toMatchObject({ name: 'Asha’s phone', platform: 'android', current: true });
    });

    it('is null when the app sends none, and a known phone keeps the model up to date', async () => {
      const dev = device('Phone');
      const s = await signIn(w, A, dev);
      expect((await request(w.app).get(`${API}/auth/devices`).set(bearer(s.accessToken))).body.data[0].model).toBeNull();
      await signIn(w, A, { ...dev, model: 'Pixel 8' });
      expect((await request(w.app).get(`${API}/auth/devices`).set(bearer(s.accessToken))).body.data[0].model).toBe('Pixel 8');
    });

    it('rides through the recovery-code step of a new-phone sign-in', async () => {
      const first = await signIn(w, A, device('Old', 'iPhone 12'));
      const code = await makeRecoveryCode(w, first.accessToken);
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken));
      const nd = device('New', 'iPhone 15');
      const req = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: nd.installId, termsVersion: TERMS });
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: req.body.data.requestId, code: w.wa.lastCodeFor(A), device: nd });
      const second = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: v.body.data.secondFactorToken, recoveryCode: code });
      const list = (await request(w.app).get(`${API}/auth/devices`).set(bearer(second.body.data.accessToken))).body.data;
      expect(list.map((d: { model: string }) => d.model).sort()).toEqual(['iPhone 12', 'iPhone 15']);
    });

    it('refuses a model that is absurdly long or not text, with 400', async () => {
      const req = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: crypto.randomUUID(), termsVersion: TERMS });
      const long = await request(w.app)
        .post(`${API}/auth/otp/verify`)
        .send({ requestId: req.body.data.requestId, code: '000000', device: { ...device(), model: 'x'.repeat(300) } });
      expect(long.status).toBe(400);
      const notText = await request(w.app)
        .post(`${API}/auth/otp/verify`)
        .send({ requestId: req.body.data.requestId, code: '000000', device: { ...device(), model: { a: 1 } } });
      expect(notText.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('PR-04: POST /auth/devices/revoke-others', () => {
    it('signs out every other phone at once, and never the caller’s', async () => {
      const here = await signIn(w, A, device('Here', 'Pixel 7'));
      const two = await signIn(w, A, device('Two'));
      const three = await signIn(w, A, device('Three'));
      const res = await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(here.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ revoked: 2 });

      expect((await me(w, here.accessToken)).status).toBe(200);
      for (const gone of [two, three]) {
        expect((await me(w, gone.accessToken)).status).toBe(401);
        expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: gone.refreshToken })).status).toBe(401);
      }
      // The caller can still refresh and is the only phone listed.
      expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: here.refreshToken })).status).toBe(200);
      const list = (await request(w.app).get(`${API}/auth/devices`).set(bearer(here.accessToken))).body.data;
      expect(list.map((d: { id: string }) => d.id)).toEqual([here.deviceId]);
      expect((await db.audit()).filter((e) => e.action === 'DEVICES_REVOKED_OTHERS')).toHaveLength(1);
    });

    it('with no other phone it revokes none, and is repeatable', async () => {
      const here = await signIn(w, A);
      for (let i = 0; i < 2; i++) {
        const res = await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(here.accessToken));
        expect(res.body.data).toEqual({ revoked: 0 });
      }
      expect((await me(w, here.accessToken)).status).toBe(200);
    });

    it('never touches another account’s phones', async () => {
      const a = await signIn(w, A);
      const b = await signIn(w, B);
      const b2 = await signIn(w, B, device('B second'));
      await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(a.accessToken));
      expect((await me(w, b.accessToken)).status).toBe(200);
      expect((await me(w, b2.accessToken)).status).toBe(200);
      // Revoking another account's device by id is 404, as before.
      expect((await request(w.app).delete(`${API}/auth/devices/${b2.deviceId}`).set(bearer(a.accessToken))).status).toBe(404);
    });

    it('is for phone sessions with a token only', async () => {
      expect((await request(w.app).post(`${API}/auth/devices/revoke-others`)).status).toBe(401);
      expect((await request(w.app).post(`${API}/auth/devices/revoke-others`).set('Authorization', 'Bearer mock-access-jwt-userA')).status).toBe(404);
    });

    it('a revoked phone cannot sign the others out or read anything', async () => {
      const here = await signIn(w, A);
      const other = await signIn(w, A, device('Other'));
      await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(here.accessToken));
      expect((await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(other.accessToken))).status).toBe(401);
      expect((await me(w, here.accessToken)).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('P01: a proof before a change of number', () => {
    const currentRequest = (t: string, installId = crypto.randomUUID()) =>
      request(w.app).post(`${API}/auth/phone-change/current/request`).set(bearer(t)).set('X-Forwarded-For', freshIp()).send({ installId });
    const currentConfirm = (t: string, requestId: string, code: string) =>
      request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(t)).send({ requestId, code });
    const recoveryProof = (t: string, recoveryCode: string, ip = freshIp()) =>
      request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(t)).set('X-Forwarded-For', ip).send({ recoveryCode });
    const ask = (t: string, changeToken: unknown, newPhone = NEW1) =>
      request(w.app).post(`${API}/auth/phone-change/request`).set(bearer(t)).set('X-Forwarded-For', freshIp()).send({ changeToken, newPhone, installId: crypto.randomUUID() });
    const confirm = (t: string, changeToken: unknown, requestId: string, code: string) =>
      request(w.app).post(`${API}/auth/phone-change/confirm`).set(bearer(t)).send({ changeToken, requestId, code });

    async function currentProof(t: string, phone = A) {
      const r = await currentRequest(t);
      expect(r.status).toBe(200);
      const c = await currentConfirm(t, r.body.data.requestId, w.wa.lastCodeFor(phone)!);
      expect(c.status).toBe(200);
      advance(w, 31);
      return c.body.data.changeToken as string;
    }

    it('a code to the CURRENT number gives a proof, then a code to the new number moves the account', async () => {
      const here = await signIn(w, A, device('Here'));
      const other = await signIn(w, A, device('Other'));
      const r = await currentRequest(here.accessToken);
      expect(r.body.data).toMatchObject({ codeLength: 6, channel: 'WHATSAPP' });
      expect(w.wa.sent.at(-1)!.phoneE164).toBe(A);
      const c = await currentConfirm(here.accessToken, r.body.data.requestId, w.wa.lastCodeFor(A)!);
      expect(c.status).toBe(200);
      expect(c.headers['cache-control']).toBe('no-store');
      expect(c.body.data).toEqual({ changeToken: expect.any(String), expiresInSeconds: 600 });
      advance(w, 31);

      const a = await ask(here.accessToken, c.body.data.changeToken);
      expect(a.status).toBe(200);
      expect(w.wa.sent.at(-1)!.phoneE164).toBe(NEW1);
      const done = await confirm(here.accessToken, c.body.data.changeToken, a.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
      expect(done.status).toBe(200);
      // A current-number proof never touches the recovery code: no new one is issued.
      expect(done.body.data).toEqual({ phone: NEW1, otherDevicesSignedOut: 1, recoveryCodeUsed: false });
      expect((await me(w, here.accessToken)).body.data.phone).toBe(NEW1);
      expect((await me(w, other.accessToken)).status).toBe(401);
    });

    it('no change without a proof: a missing, made-up or other phone’s proof is refused and nothing is sent', async () => {
      const here = await signIn(w, A, device('Here'));
      const sentBefore = w.wa.sent.length;
      const missing = await request(w.app).post(`${API}/auth/phone-change/request`).set(bearer(here.accessToken)).send({ newPhone: NEW1, installId: crypto.randomUUID() });
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('VALIDATION_ERROR');
      expect((await ask(here.accessToken, 'x'.repeat(43))).status).toBe(404);
      // The same user on another phone can't borrow this phone's proof.
      const proof = await currentProof(here.accessToken);
      const otherPhone = await signIn(w, A, device('Other'));
      expect((await ask(otherPhone.accessToken, proof)).status).toBe(404);
      expect(w.wa.sent.filter((m) => m.phoneE164 === NEW1)).toHaveLength(0);
      expect(w.wa.sent.length).toBeGreaterThan(sentBefore);
    });

    it('another account’s proof is 404 (rule 4), at request and at confirm', async () => {
      const a = await signIn(w, A);
      const b = await signIn(w, B);
      const proofA = await currentProof(a.accessToken);
      expect((await ask(b.accessToken, proofA, NEW2)).status).toBe(404);
      const ok = await ask(a.accessToken, proofA);
      expect(ok.status).toBe(200);
      expect((await confirm(b.accessToken, proofA, ok.body.data.requestId, w.wa.lastCodeFor(NEW1)!)).status).toBe(404);
      expect((await me(w, a.accessToken)).body.data.phone).toBe(A);
    });

    it('the proof works once and for ten minutes only', async () => {
      const s = await signIn(w, A);
      const proof = await currentProof(s.accessToken);
      const a = await ask(s.accessToken, proof);
      const done = await confirm(s.accessToken, proof, a.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
      expect(done.status).toBe(200);
      advance(w, 31);
      const reuse = await ask(s.accessToken, proof, NEW2);
      expect(reuse.status).toBe(410);
      expect(reuse.body.error.code).toBe('CHANGE_TOKEN_EXPIRED');

      const proof2 = await currentProof(s.accessToken, NEW1);
      advance(w, 601);
      const late = await ask(s.accessToken, proof2, NEW2);
      expect(late.status).toBe(410);
      expect(late.body.error.code).toBe('CHANGE_TOKEN_EXPIRED');
    });

    it('a proof that expires between the new number’s code and the confirm changes nothing', async () => {
      const s = await signIn(w, A);
      const other = await signIn(w, A, device('Other'));
      const proof = await currentProof(s.accessToken);
      const a = await ask(s.accessToken, proof);
      const code = w.wa.lastCodeFor(NEW1)!;
      advance(w, 590); // past the 10 minutes of the proof, within the new code's own 10 minutes
      const late = await confirm(s.accessToken, proof, a.body.data.requestId, code);
      expect(late.status).toBe(410);
      expect(late.body.error.code).toBe('CHANGE_TOKEN_EXPIRED');
      expect((await me(w, s.accessToken)).body.data.phone).toBe(A);
      expect((await me(w, other.accessToken)).status).toBe(200);
    });

    it('the current-number code: three wrong tries lock it, and nobody else can answer it', async () => {
      const a = await signIn(w, A);
      const b = await signIn(w, B);
      const r = await currentRequest(a.accessToken);
      const right = w.wa.lastCodeFor(A)!;
      const wrong = right === '000000' ? '111111' : '000000';
      // Another account, or a sign-in code's request id, is 404.
      expect((await currentConfirm(b.accessToken, r.body.data.requestId, right)).status).toBe(404);
      const signInReq = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: C, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect((await currentConfirm(a.accessToken, signInReq.body.data.requestId, w.wa.lastCodeFor(C)!)).status).toBe(404);

      const first = await currentConfirm(a.accessToken, r.body.data.requestId, wrong);
      expect(first.status).toBe(400);
      expect(first.body.error).toMatchObject({ code: 'WRONG_CODE', details: { attemptsLeft: 2 } });
      expect((await currentConfirm(a.accessToken, r.body.data.requestId, wrong)).body.error.details.attemptsLeft).toBe(1);
      const locked = await currentConfirm(a.accessToken, r.body.data.requestId, wrong);
      expect(locked.status).toBe(429);
      expect(locked.body.error.code).toBe('LOCKED');
      expect((await currentConfirm(a.accessToken, r.body.data.requestId, right)).status).toBe(429);
      expect((await db.proofs()).length).toBe(0);
    });

    it('a change code can’t stand in for the current-number code, nor the reverse', async () => {
      const s = await signIn(w, A);
      const proof = await currentProof(s.accessToken);
      const a = await ask(s.accessToken, proof);
      // The new-number code (a PHONE_CHANGE code) is not accepted as a current-number code.
      expect((await currentConfirm(s.accessToken, a.body.data.requestId, w.wa.lastCodeFor(NEW1)!)).status).toBe(404);
      // And a current-number code is not accepted as the final confirm.
      advance(w, 31);
      const cur = await currentRequest(s.accessToken);
      expect((await confirm(s.accessToken, proof, cur.body.data.requestId, w.wa.lastCodeFor(A)!)).status).toBe(404);
      expect((await me(w, s.accessToken)).body.data.phone).toBe(A);
    });

    it('a current-number code never signs anyone in', async () => {
      const s = await signIn(w, A);
      const r = await currentRequest(s.accessToken);
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(A), device: device('Thief') });
      expect(v.status).toBe(410);
      expect((await db.devices()).length).toBe(1);
    });

    it('uses the same send limits as every code, keyed on the current number', async () => {
      const s = await signIn(w, A);
      expect((await currentRequest(s.accessToken)).status).toBe(200);
      const soon = await currentRequest(s.accessToken);
      expect(soon.status).toBe(429);
      expect(soon.body.error.details).toMatchObject({ reason: 'RESEND_TOO_SOON', retryAfterSeconds: expect.any(Number) });
    });

    describe('with the recovery code instead', () => {
      it('a right code gives a proof; the change then retires that code and returns a new, unconfirmed one once', async () => {
        const here = await signIn(w, A, device('Here'));
        const other = await signIn(w, A, device('Other'));
        const oldCode = await makeRecoveryCode(w, here.accessToken);
        await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(here.accessToken));

        const p = await recoveryProof(here.accessToken, oldCode.toLowerCase().replace(/-/g, ' '));
        expect(p.status).toBe(200);
        expect(p.headers['cache-control']).toBe('no-store');
        const a = await ask(here.accessToken, p.body.data.changeToken);
        expect(a.status).toBe(200);
        const done = await confirm(here.accessToken, p.body.data.changeToken, a.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
        expect(done.status).toBe(200);
        expect(done.headers['cache-control']).toBe('no-store');
        expect(done.body.data).toMatchObject({ phone: NEW1, otherDevicesSignedOut: 1, recoveryCodeUsed: true, recoveryCode: expect.stringMatching(/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/) });
        const newCode = done.body.data.recoveryCode as string;
        expect(newCode).not.toBe(oldCode);
        expect((await me(w, other.accessToken)).status).toBe(401);

        // The old code stops working; the new one is unconfirmed until the tick, and is stored hashed only.
        expect((await account(w, here.accessToken)).recoveryCode).toEqual({ state: 'unconfirmed', madeAt: expect.any(String) });
        // Made just now, the new code isn't a change-of-number proof for 24 hours (H1); age it to test the old code's retirement.
        const tooNew = await recoveryProof(here.accessToken, newCode);
        expect(tooNew.status).toBe(409);
        await sys(() => getPrismaClient().user.updateMany({ where: { recoveryCodeHmac: { not: null } }, data: { recoveryCodeCreatedAt: new Date(w.clock.now.getTime() - 25 * 3600 * 1000) } }));
        const reuse = await recoveryProof(here.accessToken, oldCode);
        expect(reuse.status).toBe(400);
        expect((await recoveryProof(here.accessToken, newCode)).status).toBe(200);
        const user = (await db.users())[0]!;
        expect(user.recoveryCodeHmac).toBe(new KeyedHasher(env.OTP_HMAC_SECRET).hash('recovery', normalizeRecoveryCode(newCode)!));
        expect(JSON.stringify(user)).not.toContain(newCode.replace(/-/g, ''));
        const actions = (await db.audit()).map((e) => e.action);
        expect(actions).toEqual(expect.arrayContaining(['PHONE_CHANGE_PROVED_RECOVERY_CODE', 'RECOVERY_CODE_USED', 'RECOVERY_CODE_CREATED', 'PHONE_CHANGED']));
      });

      it('a change that fails (number in use) keeps the recovery code, the number and every phone', async () => {
        const here = await signIn(w, A, device('Here'));
        const other = await signIn(w, A, device('Other'));
        await signIn(w, B);
        const oldCode = await makeRecoveryCode(w, here.accessToken);
        const p = await recoveryProof(here.accessToken, oldCode);
        const a = await ask(here.accessToken, p.body.data.changeToken, B);
        const done = await confirm(here.accessToken, p.body.data.changeToken, a.body.data.requestId, w.wa.lastCodeFor(B)!);
        expect(done.status).toBe(409);
        expect(done.body.error.code).toBe('PHONE_IN_USE');
        expect(done.body.data).toBeUndefined();
        expect((await me(w, other.accessToken)).status).toBe(200);
        expect((await db.userByPhone(A))!.recoveryCodeHmac).not.toBeNull();
        expect((await recoveryProof(here.accessToken, oldCode)).status).toBe(200);
        // The proof was not used up: a free number still works with it.
        advance(w, 31);
        const retry = await ask(here.accessToken, p.body.data.changeToken, NEW2);
        expect(retry.status).toBe(200);
      });

      it('a code made after the proof can’t be swapped away by it', async () => {
        const here = await signIn(w, A, device('Here'));
        const oldCode = await makeRecoveryCode(w, here.accessToken);
        const p = await recoveryProof(here.accessToken, oldCode);
        const a = await ask(here.accessToken, p.body.data.changeToken);
        const fresh = await makeRecoveryCode(w, here.accessToken, { changeToken: await proofFromNumber(w, here.accessToken, A) });
        const done = await confirm(here.accessToken, p.body.data.changeToken, a.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
        expect(done.status).toBe(410);
        expect(done.body.error.code).toBe('CHANGE_TOKEN_EXPIRED');
        expect((await me(w, here.accessToken)).body.data.phone).toBe(A);
        expect((await recoveryProof(here.accessToken, fresh)).status).toBe(200);
      });

      it('wrong tries count down, the fifth locks for 30 minutes (even the right code), then it opens', async () => {
        const s = await signIn(w, A);
        const code = await makeRecoveryCode(w, s.accessToken);
        for (const left of [4, 3, 2, 1]) {
          const r = await recoveryProof(s.accessToken, WRONG_RC);
          expect(r.status).toBe(400);
          expect(r.body.error).toMatchObject({ code: 'WRONG_RECOVERY_CODE', details: { attemptsLeft: left } });
        }
        const fifth = await recoveryProof(s.accessToken, WRONG_RC);
        expect(fifth.status).toBe(429);
        expect(fifth.body.error).toMatchObject({ code: 'LOCKED', details: { retryAfterSeconds: 1800 } });
        expect(fifth.headers['retry-after']).toBe('1800');
        const rightButLocked = await recoveryProof(s.accessToken, code);
        expect(rightButLocked.status).toBe(429);
        expect((await db.audit()).map((e) => e.action)).toContain('RECOVERY_CODE_LOCKED');

        advance(w, 1799);
        expect((await recoveryProof(s.accessToken, code)).status).toBe(429);
        advance(w, 2);
        expect((await recoveryProof(s.accessToken, code)).status).toBe(200);
      });

      it('ten parallel guesses compare exactly five', async () => {
        const s = await signIn(w, A);
        await makeRecoveryCode(w, s.accessToken);
        const results = await Promise.all(Array.from({ length: 10 }, () => recoveryProof(s.accessToken, WRONG_RC)));
        const statuses = results.map((r) => r.status).sort();
        expect(statuses.filter((x) => x === 400)).toHaveLength(4);
        expect(statuses.filter((x) => x === 429)).toHaveLength(6);
        const rows = await db.counters();
        expect(Math.max(...rows.map((r) => r.attempts))).toBe(5);
      });

      it('the account’s count is shared with the new-phone sign-in: new challenges don’t start it again', async () => {
        const first = await signIn(w, A, device('Old'));
        const code = await makeRecoveryCode(w, first.accessToken);
        await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(first.accessToken));
        for (let i = 0; i < 4; i++) expect((await recoveryProof(first.accessToken, WRONG_RC)).status).toBe(400);
        const nd = device('New');
        const req = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: nd.installId, termsVersion: TERMS });
        const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: req.body.data.requestId, code: w.wa.lastCodeFor(A), device: nd });
        const token = v.body.data.secondFactorToken;
        const wrong = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: WRONG_RC });
        expect(wrong.status).toBe(429);
        const right = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: code });
        expect(right.status).toBe(429);
        expect(right.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
      });

      it('an account with no recovery code gets 409 NO_RECOVERY_CODE (the only way is the current number)', async () => {
        const s = await signIn(w, A);
        const r = await recoveryProof(s.accessToken, WRONG_RC);
        expect(r.status).toBe(409);
        expect(r.body.error.code).toBe('NO_RECOVERY_CODE');
      });

      it('another account’s recovery code proves nothing', async () => {
        const a = await signIn(w, A);
        const b = await signIn(w, B);
        await makeRecoveryCode(w, a.accessToken);
        const codeB = await makeRecoveryCode(w, b.accessToken);
        expect((await recoveryProof(a.accessToken, codeB)).status).toBe(400);
        expect((await recoveryProof(b.accessToken, codeB)).status).toBe(200);
      });

      it('per IP across accounts: 20 wrong tries lock the address for an hour', async () => {
        const accounts: string[] = [];
        for (const phone of [A, B, C]) {
          const s = await signIn(w, phone);
          await makeRecoveryCode(w, s.accessToken);
          accounts.push(s.accessToken);
        }
        const ip = '203.0.113.9';
        let last = 0;
        for (let i = 0; i < 20; i++) {
          // 4 tries per account stays under the per-account limit; the rest are the per-IP one.
          last = (await recoveryProof(accounts[i % 3]!, WRONG_RC, ip)).status;
          if (i % 3 === 2 && i >= 11) advance(w, L.recoveryLockSeconds + 1); // per-account locks lapse; the IP one doesn't
          if (last === 429) break;
        }
        const next = await recoveryProof(accounts[0]!, WRONG_RC, ip);
        expect(next.status).toBe(429);
        expect(next.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('P02: recover on a new number with the recovery code', () => {
    const start = (oldPhone: string, recoveryCode: string, installId = crypto.randomUUID(), ip = freshIp()) =>
      request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', ip).send({ phone: oldPhone, recoveryCode, installId });
    const codeFor = (recoveryToken: string, newPhone: string, installId = crypto.randomUUID()) =>
      request(w.app).post(`${API}/auth/recover/request`).set('X-Forwarded-For', freshIp()).send({ recoveryToken, newPhone, installId });
    const complete = (recoveryToken: string, requestId: string, code: string, dev = device('Recovered phone', 'Pixel 9')) =>
      request(w.app).post(`${API}/auth/recover/confirm`).send({ recoveryToken, requestId, code, device: dev });

    /** An account with a recovery code, two phones, then the old number is "lost". */
    async function lostAccount(phone = A) {
      const one = await signIn(w, phone, device('Lost phone', 'Pixel 7'));
      const two = await signIn(w, phone, device('Second phone'));
      const code = await makeRecoveryCode(w, one.accessToken);
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(one.accessToken));
      return { one, two, code };
    }

    it('moves the account to the new number, signs out every phone, issues a new code and signs this phone in', async () => {
      const { one, two, code } = await lostAccount();
      const profile = await request(w.app).put(`${API}/auth/account`).set(bearer(one.accessToken)).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' });
      expect(profile.status).toBe(200);
      const userBefore = (await db.users())[0]!;

      const s = await start(A, code.toLowerCase());
      expect(s.status).toBe(200);
      expect(s.headers['cache-control']).toBe('no-store');
      expect(s.body.data).toEqual({ recoveryToken: expect.any(String), expiresInSeconds: 600 });

      const c = await codeFor(s.body.data.recoveryToken, NEW1);
      expect(c.status).toBe(200);
      expect(c.body.data).toMatchObject({ codeLength: 6, channel: 'WHATSAPP' });
      expect(w.wa.sent.at(-1)!.phoneE164).toBe(NEW1);

      const done = await complete(s.body.data.recoveryToken, c.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
      expect(done.status).toBe(200);
      expect(done.headers['cache-control']).toBe('no-store');
      const d = done.body.data;
      expect(d).toMatchObject({
        status: 'SIGNED_IN',
        phone: NEW1,
        profileComplete: true,
        otherDevicesSignedOut: 2,
        recoveryCode: expect.stringMatching(/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/),
      });
      expect(d.recoveryCode).not.toBe(code);

      // Same account and the same records, on the new number.
      const after = (await db.users())[0]!;
      expect(after.id).toBe(userBefore.id);
      expect(after.phoneE164).toBe(NEW1);
      const who = await me(w, d.accessToken);
      expect(who.status).toBe(200);
      expect(who.body.data).toMatchObject({ phone: NEW1, userId: userBefore.id, fullName: 'Asha Test' });
      // Every old phone is out, tokens included.
      for (const gone of [one, two]) {
        expect((await me(w, gone.accessToken)).status).toBe(401);
        expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: gone.refreshToken })).status).toBe(401);
      }
      // This phone is the only one listed, with its model; its refresh token works.
      const list = (await request(w.app).get(`${API}/auth/devices`).set(bearer(d.accessToken))).body.data;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ name: 'Recovered phone', model: 'Pixel 9', current: true });
      expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: d.refreshToken })).status).toBe(200);

      // The old code is dead, the new one is unconfirmed, stored hashed only.
      expect((await account(w, d.accessToken)).recoveryCode.state).toBe('unconfirmed');
      expect((await start(NEW1, code)).status).toBe(400);
      // T2-01: a code made just now is not proof of anything yet (24 hours), as for a change of number.
      expect((await start(NEW1, d.recoveryCode)).status).toBe(400);
      advance(w, 25 * 3600);
      expect((await start(NEW1, d.recoveryCode)).status).toBe(200);
      expect(after.recoveryCodeHmac).toBe(new KeyedHasher(env.OTP_HMAC_SECRET).hash('recovery', normalizeRecoveryCode(d.recoveryCode)!));
      expect(JSON.stringify(after)).not.toContain(d.recoveryCode.replace(/-/g, ''));
      // The tick, from the new phone.
      const tick = await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(d.accessToken));
      expect(tick.body.data.state).toBe('set');
      // The old number now reaches nothing: a sign-in on it makes a new, empty account.
      const viaOld = await signIn(w, A, device('Someone else'));
      expect(viaOld.isNewUser).toBe(true);

      const actions = (await db.audit()).map((e) => e.action);
      expect(actions).toEqual(expect.arrayContaining(['ACCOUNT_RECOVERY_STARTED', 'ACCOUNT_RECOVERED', 'RECOVERY_CODE_USED', 'RECOVERY_CODE_CREATED', 'PHONE_CHANGED', 'DEVICE_ADDED']));
    });

    it('answers a wrong code the same for a number with an account and one without', async () => {
      const { code } = await lostAccount();
      const known = await start(A, WRONG_RC);
      const unknown = await start('+919876500099', WRONG_RC);
      expect(known.status).toBe(400);
      expect(unknown.status).toBe(known.status);
      expect(unknown.body).toEqual(known.body);
      expect(known.body.error).toMatchObject({ code: 'RECOVERY_NO_MATCH', details: { attemptsLeft: 4 } });
      // A real code on the wrong number looks the same, too: the account is found by the number.
      const wrongNumber = await start('+919876500098', code);
      expect(wrongNumber.status).toBe(400);
      expect(wrongNumber.body).toEqual(known.body);
      // And the same for an account that has no recovery code at all.
      await signIn(w, B);
      const none = await start(B, WRONG_RC);
      expect(none.body).toEqual(known.body);
    });

    it('locks known and unknown numbers alike: five tries, 30 minutes, the right code locked out too', async () => {
      const { code } = await lostAccount();
      const results: Record<string, number[]> = { known: [], unknown: [] };
      for (let i = 0; i < 5; i++) {
        results.known!.push((await start(A, WRONG_RC)).status);
        results.unknown!.push((await start('+919876500099', WRONG_RC)).status);
      }
      expect(results.known).toEqual([400, 400, 400, 400, 429]);
      expect(results.unknown).toEqual(results.known);
      const locked = await start(A, code);
      expect(locked.status).toBe(429);
      expect(locked.body.error).toMatchObject({ code: 'LOCKED', details: { retryAfterSeconds: expect.any(Number) } });
      expect(locked.headers['retry-after']).toBeDefined();
      const lockedUnknown = await start('+919876500099', code);
      expect(lockedUnknown.status).toBe(429);
      expect(lockedUnknown.body.error.details.retryAfterSeconds).toBe(locked.body.error.details.retryAfterSeconds);

      advance(w, L.recoveryLockSeconds + 1);
      expect((await start(A, code)).status).toBe(200);
    });

    it('limits per install and per IP across numbers', async () => {
      const install = crypto.randomUUID();
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        // A different number each time, so only the install counter can stop it.
        statuses.push((await start(`+91987650${String(1000 + i)}`, WRONG_RC, install)).status);
      }
      expect(statuses.slice(0, 10).every((x) => x === 400)).toBe(true);
      expect(statuses[10]).toBe(429);

      const ip = '203.0.113.77';
      let last = 0;
      for (let i = 0; i < 21; i++) {
        last = (await start(`+91987651${String(1000 + i)}`, WRONG_RC, crypto.randomUUID(), ip)).status;
      }
      expect(last).toBe(429);
    });

    it('a number can’t be tried with just the code: another account’s code is a mismatch, and counters hold only hashes', async () => {
      const a = await lostAccount(A);
      const bOne = await signIn(w, B, device('B phone'));
      const codeB = await makeRecoveryCode(w, bOne.accessToken);
      expect((await start(A, codeB)).status).toBe(400);
      expect((await start(B, a.code)).status).toBe(400);
      const rows = await db.counters();
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r.keyHmac).toMatch(/^[0-9a-f]{64}$/);
      // The hash is left out of the text check: random hex can contain "aaaa" (the start of WRONG_RC).
      const rest = rows.map(({ keyHmac: _hash, ...row }) => row);
      expect(JSON.stringify(rest)).not.toMatch(/9876500|AAAA|recovery/i);
    });

    it('the recovery token is single use and lasts ten minutes', async () => {
      const { code } = await lostAccount();
      const s = await start(A, code);
      const token = s.body.data.recoveryToken;
      const c = await codeFor(token, NEW1);
      const done = await complete(token, c.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
      expect(done.status).toBe(200);
      // Used: nothing more works with it.
      advance(w, 31);
      const again = await codeFor(token, NEW2);
      expect(again.status).toBe(410);
      expect(again.body.error.code).toBe('RECOVERY_EXPIRED');
      const replay = await complete(token, c.body.data.requestId, w.wa.lastCodeFor(NEW1)!);
      expect(replay.status).toBe(410);
      expect(replay.body.error.code).toBe('RECOVERY_EXPIRED');

      // Unknown tokens look the same; an old one is expired.
      expect((await codeFor('n'.repeat(43), NEW1)).body.error.code).toBe('RECOVERY_EXPIRED');
      advance(w, 25 * 3600); // a new code is proof only after 24 hours (T2-01)
      const second = await start(NEW1, done.body.data.recoveryCode);
      advance(w, 601);
      const late = await codeFor(second.body.data.recoveryToken, NEW2);
      expect(late.status).toBe(410);
      expect(late.body.error.code).toBe('RECOVERY_EXPIRED');
    });

    it('is all or nothing: a number in use or a wrong code changes nothing, and the token still works', async () => {
      const { one, two, code } = await lostAccount();
      await signIn(w, B);
      const s = await start(A, code);
      const token = s.body.data.recoveryToken;

      const taken = await codeFor(token, B);
      const takenDone = await complete(token, taken.body.data.requestId, w.wa.lastCodeFor(B)!);
      expect(takenDone.status).toBe(409);
      expect(takenDone.body.error.code).toBe('PHONE_IN_USE');
      expect(takenDone.body.data).toBeUndefined();
      expect((await me(w, one.accessToken)).status).toBe(200);
      expect((await me(w, two.accessToken)).status).toBe(200);
      const user = (await db.userByPhone(A))!;
      expect(user.recoveryCodeHmac).not.toBeNull();
      expect(user.recoveryCodeConfirmedAt).not.toBeNull();
      expect((await db.devices(user.id)).filter((d) => !d.revokedAt)).toHaveLength(2);

      advance(w, 31);
      const free = await codeFor(token, NEW1);
      const right = w.wa.lastCodeFor(NEW1)!;
      const wrong = right === '000000' ? '111111' : '000000';
      const bad = await complete(token, free.body.data.requestId, wrong);
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatchObject({ code: 'WRONG_CODE', details: { attemptsLeft: 2 } });
      expect((await db.userByPhone(A))!.recoveryCodeHmac).toBe(user.recoveryCodeHmac);
      expect((await complete(token, free.body.data.requestId, right)).status).toBe(200);
    });

    it('three wrong codes lock the new number’s code', async () => {
      const { code } = await lostAccount();
      const s = await start(A, code);
      const c = await codeFor(s.body.data.recoveryToken, NEW1);
      const right = w.wa.lastCodeFor(NEW1)!;
      const wrong = right === '000000' ? '111111' : '000000';
      expect((await complete(s.body.data.recoveryToken, c.body.data.requestId, wrong)).status).toBe(400);
      expect((await complete(s.body.data.recoveryToken, c.body.data.requestId, wrong)).status).toBe(400);
      const locked = await complete(s.body.data.recoveryToken, c.body.data.requestId, wrong);
      expect(locked.status).toBe(429);
      expect((await complete(s.body.data.recoveryToken, c.body.data.requestId, right)).status).toBe(429);
      expect((await db.userByPhone(A))!.phoneE164).toBe(A);
    });

    it('refuses the account’s own number', async () => {
      const { code } = await lostAccount();
      const s = await start(A, code);
      const same = await codeFor(s.body.data.recoveryToken, A);
      expect(same.status).toBe(400);
      expect(same.body.error.code).toBe('SAME_NUMBER');
    });

    it('codes of other kinds can’t finish a recovery, nor a recovery code a sign-in or change', async () => {
      const { one, code } = await lostAccount();
      const s = await start(A, code);
      const token = s.body.data.recoveryToken;
      const c = await codeFor(token, NEW1);
      const recoveryRequestId = c.body.data.requestId as string;
      const recoveryCodeText = w.wa.lastCodeFor(NEW1)!;
      // A sign-in code for the same new number can't complete the recovery.
      advance(w, 31);
      const signInReq = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: NEW2, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect((await complete(token, signInReq.body.data.requestId, w.wa.lastCodeFor(NEW2)!)).status).toBe(410);
      // The recovery code can't sign anyone in, or confirm a change of number.
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: recoveryRequestId, code: recoveryCodeText, device: device('Thief') });
      expect(v.status).toBe(410);
      const proof = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(one.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: code });
      expect(proof.status).toBe(200);
      const wrongKind = await request(w.app).post(`${API}/auth/phone-change/confirm`).set(bearer(one.accessToken)).send({ changeToken: proof.body.data.changeToken, requestId: recoveryRequestId, code: recoveryCodeText });
      expect(wrongKind.status).toBe(404);
      expect((await db.userByPhone(A))!.phoneE164).toBe(A);
    });

    it('another account’s recovery code request can’t complete this recovery', async () => {
      const a = await lostAccount(A);
      const bOne = await signIn(w, B, device('B phone'));
      const codeB = await makeRecoveryCode(w, bOne.accessToken);
      const sA = await start(A, a.code);
      const sB = await start(B, codeB);
      const cB = await codeFor(sB.body.data.recoveryToken, NEW2);
      const stolen = await complete(sA.body.data.recoveryToken, cB.body.data.requestId, w.wa.lastCodeFor(NEW2)!);
      expect(stolen.status).toBe(410);
      expect((await db.userByPhone(A))!.phoneE164).toBe(A);
      expect((await db.userByPhone(B))!.phoneE164).toBe(B);
    });

    it('two parallel completions with the same code move the account once', async () => {
      const { code } = await lostAccount();
      const s = await start(A, code);
      const c = await codeFor(s.body.data.recoveryToken, NEW1);
      const right = w.wa.lastCodeFor(NEW1)!;
      const results = await Promise.all([1, 2, 3].map(() => complete(s.body.data.recoveryToken, c.body.data.requestId, right)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect((await db.users())).toHaveLength(1);
      expect((await db.devices()).filter((d) => !d.revokedAt)).toHaveLength(1);
      expect((await db.tokens((await db.users())[0]!.id)).filter((t) => !t.revokedAt)).toHaveLength(1);
    });

    it('is not available without the recovery token, and bad input is 400', async () => {
      expect((await request(w.app).post(`${API}/auth/recover/request`).send({ newPhone: NEW1, installId: crypto.randomUUID() })).status).toBe(400);
      expect((await request(w.app).post(`${API}/auth/recover/start`).send({ phone: A })).status).toBe(400);
      const bad = await start('not a number', WRONG_RC);
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_PHONE');
    });

    it('purges old counters and proofs with the hourly purge', async () => {
      const { code } = await lostAccount();
      await start(A, WRONG_RC);
      const s = await start(A, code);
      expect((await db.counters()).length).toBeGreaterThan(0);
      expect((await db.proofs()).length).toBe(1);
      advance(w, 25 * 60 * 60);
      await w.service.purgeExpired();
      expect(await db.counters()).toHaveLength(0);
      expect(await db.proofs()).toHaveLength(0);
      expect(s.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('no numbers, codes, tokens or model names in logs or audit records', () => {
    const lines: string[] = [];
    let spies: Array<{ mockRestore: () => void }> = [];
    beforeEach(() => {
      lines.length = 0;
      const capture = (...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      };
      spies = [
        vi.spyOn(console, 'log').mockImplementation(capture),
        vi.spyOn(console, 'info').mockImplementation(capture),
        vi.spyOn(console, 'warn').mockImplementation(capture),
        vi.spyOn(console, 'error').mockImplementation(capture),
        vi.spyOn(console, 'debug').mockImplementation(capture),
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => (capture(String(chunk)), true)) as never),
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => (capture(String(chunk)), true)) as never),
      ];
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    it('across every new route, including wrong codes, locks and a full recovery', async () => {
      const secrets: string[] = [];
      const here = await signIn(w, A, device('Asha Test phone', 'Testmodel Secret 7'));
      secrets.push('Testmodel Secret 7', 'Asha Test phone');
      await signIn(w, A, device('Second', 'Testmodel Second 9'));
      secrets.push('Testmodel Second 9');
      const code = await makeRecoveryCode(w, here.accessToken);
      secrets.push(code, code.replace(/-/g, ''));
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(here.accessToken));
      await account(w, here.accessToken);

      // P01, both ways, with wrong tries and a lock.
      const cur = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(bearer(here.accessToken)).set('X-Forwarded-For', freshIp()).send({ installId: crypto.randomUUID() });
      const curCode = w.wa.lastCodeFor(A)!;
      secrets.push(curCode);
      await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(here.accessToken)).send({ requestId: cur.body.data.requestId, code: curCode === '000000' ? '111111' : '000000' });
      const proof = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(here.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: code });
      secrets.push(proof.body.data.changeToken);
      for (let i = 0; i < 5; i++) await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(here.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: WRONG_RC });
      await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(here.accessToken));
      advance(w, L.recoveryLockSeconds + 1);

      // P02.
      const s = await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: A, recoveryCode: code, installId: crypto.randomUUID() });
      await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: '+919876500099', recoveryCode: WRONG_RC, installId: crypto.randomUUID() });
      secrets.push(s.body.data.recoveryToken);
      const c = await request(w.app).post(`${API}/auth/recover/request`).set('X-Forwarded-For', freshIp()).send({ recoveryToken: s.body.data.recoveryToken, newPhone: NEW1, installId: crypto.randomUUID() });
      const newCode = w.wa.lastCodeFor(NEW1)!;
      secrets.push(newCode);
      const done = await request(w.app)
        .post(`${API}/auth/recover/confirm`)
        .send({ recoveryToken: s.body.data.recoveryToken, requestId: c.body.data.requestId, code: newCode, device: device('Recovered', 'Testmodel Third 1') });
      expect(done.status).toBe(200);
      secrets.push(done.body.data.recoveryCode, done.body.data.recoveryCode.replace(/-/g, ''), done.body.data.refreshToken, done.body.data.accessToken, 'Testmodel Third 1');

      const text = lines.join('\n');
      for (const p of [...secrets, '9876500011', '98765 00011', '9876500021', '9876500099', A, NEW1, WRONG_RC, 'AAAABBBBCCCCDDDD']) {
        expect(text, `log leaked ${p}`).not.toContain(p);
      }
    });

    it('audit records hold ids, action codes and times only, with the expected action codes', async () => {
      const here = await signIn(w, A, device('Asha Test phone', 'Testmodel Secret 7'));
      await signIn(w, A, device('Second'));
      const code = await makeRecoveryCode(w, here.accessToken);
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set(bearer(here.accessToken));
      await request(w.app).post(`${API}/auth/devices/revoke-others`).set(bearer(here.accessToken));
      for (let i = 0; i < 5; i++) await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(here.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: WRONG_RC });
      advance(w, L.recoveryLockSeconds + 1);
      const s = await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: A, recoveryCode: code, installId: crypto.randomUUID() });
      const c = await request(w.app).post(`${API}/auth/recover/request`).set('X-Forwarded-For', freshIp()).send({ recoveryToken: s.body.data.recoveryToken, newPhone: NEW1, installId: crypto.randomUUID() });
      const done = await request(w.app)
        .post(`${API}/auth/recover/confirm`)
        .send({ recoveryToken: s.body.data.recoveryToken, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(NEW1), device: device('Recovered') });
      expect(done.status).toBe(200);

      const events = await db.audit();
      const actions = new Set(events.map((e) => e.action));
      for (const expected of [
        'RECOVERY_CODE_CREATED',
        'RECOVERY_CODE_CONFIRMED',
        'DEVICES_REVOKED_OTHERS',
        'RECOVERY_CODE_LOCKED',
        'ACCOUNT_RECOVERY_STARTED',
        'ACCOUNT_RECOVERED',
        'RECOVERY_CODE_USED',
        'PHONE_CHANGED',
        'DEVICE_ADDED',
      ]) {
        expect(actions, expected).toContain(expected);
      }
      for (const e of events) {
        expect(Object.keys(e).sort()).toEqual(['action', 'createdAt', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
        expect(e.action).toMatch(/^[A-Z_]+$/);
        const text = JSON.stringify(e);
        expect(text).not.toMatch(/\+?91987650|Asha|Testmodel|AAAA|BBBB/);
        expect(text).not.toContain(code);
        expect(text).not.toContain(done.body.data.recoveryCode);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('limits and tables', () => {
    it('keeps the contract numbers in one place', () => {
      expect(L).toMatchObject({ maxRecoveryAttempts: 5, recoveryLockSeconds: 1800, proofTtlSeconds: 600, maxDeviceModelLength: 64 });
    });
  });
});
