import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env, validateProductionConfig } from '../src/config/env.js';
import { PhoneAuthService, ageInYears, startOtpPurge } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { sys, useDb } from './support/db.js';
import { DisabledWhatsAppSender, MemoryWhatsAppSender, MetaCloudWhatsAppSender, WhatsAppSendError } from '../src/modules/phone-auth/whatsapp-sender.js';
import { normalizeIndianMobile } from '../src/modules/phone-auth/phone.js';
import { inTestNumberRange, parseTestNumberRange } from '../src/config/test-number-range.js';
import { KeyedHasher, generateRecoveryCode, normalizeRecoveryCode } from '../src/modules/phone-auth/keyed-hash.js';
import { extractStatuses } from '../src/modules/phone-auth/routes.js';

const API = '/api/v1';
const SECRET = env.OTP_HMAC_SECRET;
// Synthetic numbers only (rule 1).
const NUMBER = '9876500001';
const E164 = '+919876500001';
const OTHER = '9876500002';
const TERMS = '2026-11-terms-privacy-v1';
const CONSENT = '2026-11-health-data-v1';

/** Reads the rows the sign-in flow wrote, as Postgres holds them. */
const db = {
  otpRequests: () => sys(() => getPrismaClient().otpRequest.findMany({ orderBy: { createdAt: 'asc' } })),
  otpRequest: (id: string) => sys(() => getPrismaClient().otpRequest.findUnique({ where: { id } })),
  users: () =>
    sys(async () => {
      const users = await getPrismaClient().user.findMany({ orderBy: { createdAt: 'asc' }, include: { patientProfile: true } });
      return users.map(({ patientProfile, ...u }) => ({ ...u, patientProfileId: patientProfile?.id ?? null }));
    }),
  profiles: () => sys(() => getPrismaClient().patientProfile.findMany({ orderBy: { createdAt: 'asc' } })),
  consents: () =>
    sys(async () =>
      (await getPrismaClient().consentRecord.findMany({ orderBy: { acceptedAt: 'asc' } })).map(({ userId, kind, version, acceptedAt }) => ({ userId, kind, version, acceptedAt })),
    ),
  challenges: () => sys(() => getPrismaClient().secondFactorChallenge.findMany({ orderBy: { createdAt: 'asc' } })),
  devices: () => sys(() => getPrismaClient().device.findMany()),
  auditEvents: () =>
    sys(async () =>
      (await getPrismaClient().auditEvent.findMany({ orderBy: { createdAt: 'asc' } })).map(({ id: _id, ...e }) => e),
    ),
};

interface World {
  app: Express;
  sender: MemoryWhatsAppSender;
  service: PhoneAuthService;
  clock: { now: Date };
}

function build(opts: { dailyCap?: number; fixedCode?: string; testNumbers?: string[]; testNumberRange?: { from: string; to: string } } = {}): World {
  const store = asSystem(new PrismaPhoneAuthStore(getPrismaClient()));
  const sender = new MemoryWhatsAppSender();
  const clock = { now: new Date('2026-11-22T10:00:00.000Z') };
  const service = new PhoneAuthService({
    store,
    sender,
    hmacSecret: SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: opts.dailyCap ?? 1000,
    fixedCode: opts.fixedCode,
    testNumbers: opts.testNumbers,
    testNumberRange: opts.testNumberRange,
    clock: () => clock.now,
  });
  return { app: createApp({ phoneAuthService: service }), sender, service, clock };
}

const advance = (w: World, seconds: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + seconds * 1000);
};

const device = (installId: string = crypto.randomUUID(), name = 'Test phone') => ({ installId, name, platform: 'android' as const });

async function requestCode(w: World, phone = NUMBER, installId = crypto.randomUUID(), ip?: string) {
  let r = request(w.app).post(`${API}/auth/otp/request`);
  if (ip) r = r.set('X-Forwarded-For', ip);
  return r.send({ phone, installId, termsVersion: TERMS });
}

async function verify(w: World, requestId: string, code: string, dev = device()) {
  return request(w.app).post(`${API}/auth/otp/verify`).send({ requestId, code, device: dev });
}

/** Requests and verifies a code; returns the sign-in reply's data. */
async function signIn(w: World, phone = NUMBER, dev = device()) {
  const req = await requestCode(w, phone, dev.installId);
  expect(req.status).toBe(200);
  const code = w.sender.lastCodeFor(normalizeIndianMobile(phone)!)!;
  const res = await verify(w, req.body.data.requestId, code, dev);
  expect(res.status).toBe(200);
  advance(w, 31);
  return res.body.data;
}

async function completeAccount(w: World, accessToken: string, overrides: Record<string, unknown> = {}) {
  return request(w.app)
    .put(`${API}/auth/account`)
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: CONSENT, ...overrides });
}

describe('Phase 5: phone sign-in with WhatsApp codes', () => {
  useDb();
  let w: World;
  beforeEach(() => {
    w = build();
  });

  describe('numbers', () => {
    it.each([
      ['9876543210', '+919876543210'],
      ['+91 98765 43210', '+919876543210'],
      ['919876543210', '+919876543210'],
      ['09876543210', '+919876543210'],
      ['98765-43210', '+919876543210'],
    ])('normalises %s', (input, out) => expect(normalizeIndianMobile(input)).toBe(out));

    it.each(['5876543210', '987654321', '+1 4155550100', 'abcdefghij', '', '98765432100'])('refuses %s', (input) =>
      expect(normalizeIndianMobile(input)).toBeNull(),
    );

    it('answers an invalid number with 400 INVALID_PHONE and sends nothing', async () => {
      const res = await requestCode(w, '12345');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PHONE');
      expect(w.sender.sent).toHaveLength(0);
    });
  });

  describe('codes', () => {
    it('stores the code only as a keyed hash, never in plain text', async () => {
      const res = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      expect(code).toMatch(/^\d{6}$/);
      const row = (await db.otpRequest(res.body.data.requestId))!;
      expect(row.codeHmac).toBe(new KeyedHasher(SECRET).hash('code', code));
      expect(row.codeHmac).not.toBe(crypto.createHash('sha256').update(code).digest('hex'));
      const stored = JSON.stringify(await db.otpRequests());
      expect(stored).not.toContain(`"${code}"`);
      // Rate-limit keys are keyed hashes too.
      expect(row.phoneHmac).toBe(new KeyedHasher(SECRET).hash('phone', E164));
      expect(row.phoneHmac).not.toContain('9876500001');
    });

    it('answers with the contract shape', async () => {
      const res = await requestCode(w);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        codeLength: 6,
        expiresInSeconds: 600,
        resendAfterSeconds: 30,
        channel: 'WHATSAPP',
        smsAvailable: false,
      });
    });

    it('a used code fails', async () => {
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      expect((await verify(w, req.body.data.requestId, code)).status).toBe(200);
      const again = await verify(w, req.body.data.requestId, code);
      expect(again.status).toBe(410);
      expect(again.body.error.code).toBe('CODE_EXPIRED');
    });

    it('an expired code fails', async () => {
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      advance(w, 601);
      const res = await verify(w, req.body.data.requestId, code);
      expect(res.status).toBe(410);
      expect(res.body.error.code).toBe('CODE_EXPIRED');
    });

    it('a resend cancels the old code', async () => {
      const install = crypto.randomUUID();
      const first = await requestCode(w, NUMBER, install);
      const oldCode = w.sender.lastCodeFor(E164)!;
      advance(w, 31);
      const second = await requestCode(w, NUMBER, install);
      const newCode = w.sender.lastCodeFor(E164)!;
      expect((await verify(w, first.body.data.requestId, oldCode)).status).toBe(410);
      expect((await verify(w, second.body.data.requestId, newCode)).status).toBe(200);
    });

    it('M1: a code asked for by another phone does not cancel this one: both stay valid', async () => {
      const owner = await requestCode(w, NUMBER, crypto.randomUUID());
      const ownerCode = w.sender.lastCodeFor(E164)!;
      advance(w, 31);
      const stranger = await requestCode(w, NUMBER, crypto.randomUUID());
      expect(stranger.status).toBe(200);
      expect((await verify(w, owner.body.data.requestId, ownerCode)).status).toBe(200);
    });

    it('refuses the fourth attempt after three wrong codes, even with the right code', async () => {
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      const wrong = code === '000000' ? '111111' : '000000';
      const r1 = await verify(w, req.body.data.requestId, wrong);
      const r2 = await verify(w, req.body.data.requestId, wrong);
      const r3 = await verify(w, req.body.data.requestId, wrong);
      expect([r1.status, r1.body.error.details]).toEqual([400, { attemptsLeft: 2 }]);
      expect([r2.status, r2.body.error.details]).toEqual([400, { attemptsLeft: 1 }]);
      expect(r3.status).toBe(429);
      expect(r3.body.error.code).toBe('LOCKED');
      const fourth = await verify(w, req.body.data.requestId, code);
      expect(fourth.status).toBe(429);
      expect(fourth.body.error.code).toBe('LOCKED');
      expect((await db.users()).length).toBe(0);
    });

    it('a fixed code works only for listed test numbers', async () => {
      const t = build({ fixedCode: '123456', testNumbers: [E164] });
      const listed = await requestCode(t);
      expect(t.sender.sent).toHaveLength(0);
      expect((await verify(t, listed.body.data.requestId, '123456')).status).toBe(200);
      const other = await requestCode(t, OTHER);
      expect(t.sender.sent).toHaveLength(1);
      // An unlisted number gets a real random code, so the fixed code fails (unless chance picked it).
      const res = await verify(t, other.body.data.requestId, '123456');
      if (t.sender.lastCodeFor('+919876500002') !== '123456') expect(res.status).toBe(400);
    });
  });

  describe('limits', () => {
    it('refuses a resend sooner than 30 seconds', async () => {
      await requestCode(w);
      advance(w, 10);
      const res = await requestCode(w);
      expect(res.status).toBe(429);
      expect(res.body.error.details).toEqual({ reason: 'RESEND_TOO_SOON', retryAfterSeconds: 20 });
      expect(res.headers['retry-after']).toBe('20');
    });

    it('refuses the fourth resend inside the 10-minute window, then allows one after it', async () => {
      for (let i = 0; i < 4; i++) {
        expect((await requestCode(w)).status).toBe(200);
        advance(w, 31);
      }
      const fifth = await requestCode(w);
      expect(fifth.status).toBe(429);
      expect(fifth.body.error.details.reason).toBe('TOO_MANY_CODES');
      advance(w, fifth.body.error.details.retryAfterSeconds);
      expect((await requestCode(w)).status).toBe(200);
    });

    it('limits per device (install id) across numbers', async () => {
      const installId = crypto.randomUUID();
      for (let i = 0; i < 10; i++) expect((await requestCode(w, `98765100${String(i).padStart(2, '0')}`, installId)).status).toBe(200);
      const res = await requestCode(w, '9876510099', installId);
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('TOO_MANY_CODES');
    });

    it('limits per IP across numbers and devices, using the address API Gateway appended', async () => {
      for (let i = 0; i < 20; i++) {
        expect((await requestCode(w, `98765200${String(i).padStart(2, '0')}`, crypto.randomUUID(), `1.1.1.${i}, 203.0.113.7`)).status).toBe(200);
      }
      const res = await requestCode(w, '9876520099', crypto.randomUUID(), '9.9.9.9, 203.0.113.7');
      expect(res.status).toBe(429);
      // A different real address is not affected.
      expect((await requestCode(w, '9876520098', crypto.randomUUID(), '203.0.113.8')).status).toBe(200);
    });

    it('stops at the daily cap for the whole service', async () => {
      const t = build({ dailyCap: 2 });
      expect((await requestCode(t, '9876530001')).status).toBe(200);
      expect((await requestCode(t, '9876530002')).status).toBe(200);
      const res = await requestCode(t, '9876530003');
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('DAILY_LIMIT');
      expect(t.sender.sent).toHaveLength(2);
    });
  });

  describe('per-number limits over 24 hours (review of PR #12)', () => {
    it('caps what ONE asker can use of a number at 10 codes in 24 hours, and every asker together at 30', async () => {
      const install = crypto.randomUUID();
      for (let i = 0; i < 10; i++) {
        expect((await requestCode(w, NUMBER, install, '198.51.100.7')).status).toBe(200);
        advance(w, 2 * 3600); // never 4 in 10 minutes, never 10 an hour
      }
      const eleventh = await requestCode(w, NUMBER, install, '198.51.100.7');
      expect(eleventh.status).toBe(429);
      expect(eleventh.body.error.details.reason).toBe('TOO_MANY_CODES');
      // Other numbers are not affected.
      expect((await requestCode(w, OTHER)).status).toBe(200);
    });

    it('T2-05 strangers asking for a number from other installs and IPs do not use up the owner\'s day', async () => {
      for (let i = 0; i < 10; i++) {
        expect((await requestCode(w, NUMBER, crypto.randomUUID(), `198.51.100.${i}`)).status).toBe(200);
        advance(w, 3 * 60);
      }
      // The owner, on a new install and IP, can still ask.
      expect((await requestCode(w, NUMBER, crypto.randomUUID(), '198.51.100.200')).status).toBe(200);
      // The overall ceiling (30 codes in 24 hours, whoever asked) still protects the WhatsApp bill.
      for (let i = 11; i < 30; i++) {
        advance(w, 3 * 60);
        expect((await requestCode(w, NUMBER, crypto.randomUUID(), `203.0.113.${i}`)).status).toBe(200);
      }
      advance(w, 3 * 60);
      const over = await requestCode(w, NUMBER, crypto.randomUUID(), '203.0.113.250');
      expect(over.status).toBe(429);
      expect(over.body.error.details.reason).toBe('TOO_MANY_CODES');
    });

    async function lockOneCode() {
      const req = await requestCode(w, NUMBER, crypto.randomUUID());
      const code = w.sender.lastCodeFor(E164)!;
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 3; i++) await verify(w, req.body.data.requestId, wrong);
      advance(w, 31);
      return req;
    }

    it('locks the number for 24 hours after two locked codes', async () => {
      await lockOneCode();
      expect((await requestCode(w)).status).toBe(200); // one locked code: still allowed
      advance(w, 31);
      await lockOneCode();
      // M1: the lock is on whoever asked for the locked codes (here: the same address, with a new install id). Anyone else is not locked.
      const res = await requestCode(w, NUMBER, crypto.randomUUID());
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('NUMBER_LOCKED');
      expect(res.body.error.details.retryAfterSeconds).toBeGreaterThan(24 * 3600 - 120);
      expect((await requestCode(w, NUMBER, crypto.randomUUID(), '198.51.100.9')).status).toBe(200);
      advance(w, res.body.error.details.retryAfterSeconds);
      expect((await requestCode(w)).status).toBe(200);
    });

    it('a locked code reports how long until the number may ask again', async () => {
      await lockOneCode();
      const req = await lockOneCode();
      const again = await verify(w, req.body.data.requestId, '123456');
      expect(again.status).toBe(429);
      expect(again.body.error.details.retryAfterSeconds).toBeGreaterThan(24 * 3600 - 120);
    });

    it('caps guesses: even rotating installs and IPs, three locked codes lock the number for everyone for an hour (M1)', async () => {
      let guesses = 0;
      for (let round = 0; round < 10; round++) {
        const req = await requestCode(w, NUMBER, crypto.randomUUID(), `198.51.100.${round}`);
        if (req.status !== 200) break;
        for (let i = 0; i < 3; i++) {
          const r = await verify(w, req.body.data.requestId, '999999');
          if (r.status === 400 || (r.status === 429 && i === 2)) guesses++;
        }
        advance(w, 31);
      }
      expect(guesses).toBeLessThanOrEqual(9);
    });
  });

  describe('dev test numbers skip the per-number code caps and lock', () => {
    const TEST_NUMBER = '9999900001';
    const TEST_E164 = '+919999900001';

    async function lockCode(t: World, phone: string) {
      const req = await requestCode(t, phone, crypto.randomUUID());
      for (let i = 0; i < 3; i++) await verify(t, req.body.data.requestId, '000000');
      advance(t, 31);
    }

    it('a test number on a fixed-code config can ask for more than 10 codes in a day and is never locked', async () => {
      const t = build({ fixedCode: '123456', testNumbers: [TEST_E164] });
      for (let i = 0; i < 12; i++) {
        expect((await requestCode(t, TEST_NUMBER, crypto.randomUUID(), `198.51.100.${i}`)).status).toBe(200);
        advance(t, 31);
      }
      // Locked codes (three wrong tries each) do not lock the number either.
      await lockCode(t, TEST_NUMBER);
      await lockCode(t, TEST_NUMBER);
      await lockCode(t, TEST_NUMBER);
      const ok = await requestCode(t, TEST_NUMBER, crypto.randomUUID(), '198.51.100.99');
      expect(ok.status).toBe(200);
      expect((await verify(t, ok.body.data.requestId, '123456')).status).toBe(200);
    });

    it('a test number still gets the 30-second resend gap', async () => {
      const t = build({ fixedCode: '123456', testNumbers: [TEST_E164] });
      await requestCode(t, TEST_NUMBER);
      advance(t, 10);
      const res = await requestCode(t, TEST_NUMBER);
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('RESEND_TOO_SOON');
    });

    it('a normal number on the same config still hits TOO_MANY_CODES', async () => {
      const t = build({ fixedCode: '123456', testNumbers: [TEST_E164] });
      const install = crypto.randomUUID();
      for (let i = 0; i < 10; i++) {
        expect((await requestCode(t, NUMBER, install, '198.51.100.7')).status).toBe(200);
        advance(t, 2 * 3600);
      }
      const res = await requestCode(t, NUMBER, install, '198.51.100.7');
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('TOO_MANY_CODES');
    });

    it('with no fixed code, a listed test number gets the normal caps', async () => {
      const t = build({ testNumbers: [TEST_E164] });
      for (let i = 0; i < 4; i++) {
        expect((await requestCode(t, TEST_NUMBER, crypto.randomUUID(), `198.51.100.${i}`)).status).toBe(200);
        advance(t, 31);
      }
      const res = await requestCode(t, TEST_NUMBER, crypto.randomUUID(), '198.51.100.200');
      expect(res.status).toBe(429);
      expect(res.body.error.details.reason).toBe('TOO_MANY_CODES');
    });
  });

  describe('parallel guesses (reserve the try before the compare)', () => {
    it('ten parallel wrong codes use exactly three tries', async () => {
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      const wrong = code === '000000' ? '111111' : '000000';
      const replies = await Promise.all(Array.from({ length: 10 }, () => verify(w, req.body.data.requestId, wrong)));
      const statuses = replies.map((r) => `${r.status}:${r.body.error.code}`).sort();
      expect(statuses.filter((s) => s === '400:WRONG_CODE')).toHaveLength(2);
      expect(statuses.filter((s) => s === '429:LOCKED')).toHaveLength(8);
      expect((await db.otpRequest(req.body.data.requestId))!.attempts).toBe(3);
    });

    it('the right code among parallel guesses signs in at most once', async () => {
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      const wrong = code === '000000' ? '111111' : '000000';
      const tries = [wrong, wrong, code, wrong, code, wrong];
      const replies = await Promise.all(tries.map((c) => verify(w, req.body.data.requestId, c)));
      expect(replies.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
      expect((await db.users()).length).toBeLessThanOrEqual(1);
    });

    it('ten parallel wrong recovery codes use exactly five tries', async () => {
      const first = await signIn(w, NUMBER, device(undefined, 'Old phone'));
      await request(w.app).post(`${API}/auth/recovery-code`).set('Authorization', `Bearer ${first.accessToken}`);
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set('Authorization', `Bearer ${first.accessToken}`);
      const req = await requestCode(w);
      const v = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device());
      const token = v.body.data.secondFactorToken;
      const replies = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' }),
        ),
      );
      // Five tries are compared, never more. The challenge's count and the account's count are reserved
      // separately, so which parallel reply is the "last" one (429) can differ by one.
      const wrongs = replies.filter((r) => r.status === 400).length;
      expect(wrongs).toBeGreaterThanOrEqual(3);
      expect(wrongs).toBeLessThanOrEqual(4);
      expect(replies.filter((r) => r.status === 429)).toHaveLength(10 - wrongs);
      expect((await db.challenges())[0]!.attempts).toBe(5);
      expect(Math.max(...(await sys(() => getPrismaClient().recoveryAttempt.findMany())).map((r) => r.attempts))).toBe(5);
    });
  });

  describe('purge', () => {
    it('purgeExpired deletes requests, and the numbers in them, older than a day', async () => {
      const old = await requestCode(w);
      advance(w, 23 * 3600);
      const recent = await requestCode(w, OTHER);
      advance(w, 3600 + 1);
      await w.service.purgeExpired();
      expect((await db.otpRequest(old.body.data.requestId)) !== null).toBe(false);
      expect((await db.otpRequest(recent.body.data.requestId)) !== null).toBe(true);
      expect(JSON.stringify(await db.otpRequests())).not.toContain(E164);
    });

    it('the API runs the purge at start and then every hour, and survives a failed run', async () => {
      vi.useFakeTimers();
      try {
        let runs = 0;
        const stop = startOtpPurge({
          purgeExpired: async () => {
            runs++;
            if (runs === 2) throw new Error('database unavailable');
          },
        });
        expect(runs).toBe(1);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(runs).toBe(2);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(runs).toBe(3);
        stop();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(runs).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('same answer for known and unknown numbers', () => {
    it('the request call does not reveal who has an account', async () => {
      await signIn(w, NUMBER);
      const known = await requestCode(w, NUMBER);
      const unknown = await requestCode(w, OTHER);
      const strip = (b: any) => ({ ...b, data: { ...b.data, requestId: 'x' } });
      expect(known.status).toBe(unknown.status);
      expect(strip(known.body)).toEqual(strip(unknown.body));
      expect(Object.keys(known.headers).sort()).toEqual(Object.keys(unknown.headers).sort());
    });
  });

  describe('accounts', () => {
    it('creates an account on first verify, records the terms, and gates health data until S03', async () => {
      const s = await signIn(w);
      expect(s).toMatchObject({ status: 'SIGNED_IN', isNewUser: true, profileComplete: false, needsSecondFactor: false });
      const user = (await db.users())[0]!;
      expect(await db.consents()).toEqual([{ userId: user.id, kind: 'TERMS', version: TERMS, acceptedAt: expect.any(Date) }]);

      const me = await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${s.accessToken}`);
      expect(me.body.data).toEqual({ userId: user.id, patientProfileId: user.patientProfileId, phone: E164, profileComplete: false });

      const meds = await request(w.app).get(`${API}/courses`).set('Authorization', `Bearer ${s.accessToken}`);
      expect(meds.status).toBe(403);
      expect(meds.body.error.code).toBe('ACCOUNT_INCOMPLETE');

      expect((await completeAccount(w, s.accessToken)).status).toBe(200);
      expect((await db.consents()).map((c) => c.kind)).toEqual(['TERMS', 'HEALTH_DATA']);

      const after = await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${s.accessToken}`);
      expect(after.body.data).toMatchObject({ fullName: 'Asha Test', profileComplete: true, phone: E164 });
      expect(after.body.data).not.toHaveProperty('email');
      expect((await request(w.app).get(`${API}/courses`).set('Authorization', `Bearer ${s.accessToken}`)).status).toBe(200);
    });

    it('a second sign-in on the same device is not a new user and needs no second factor', async () => {
      const dev = device();
      await signIn(w, NUMBER, dev);
      const again = await signIn(w, NUMBER, dev);
      expect(again).toMatchObject({ status: 'SIGNED_IN', isNewUser: false });
      expect((await db.users()).length).toBe(1);
    });

    it('refuses under 18 (P4) and stores nothing', async () => {
      const s = await signIn(w);
      const res = await completeAccount(w, s.accessToken, { dateOfBirth: '2010-01-01' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('UNDER_18');
      const profile = (await db.profiles())[0]!;
      expect(profile).toMatchObject({ dateOfBirth: null, profileCompletedAt: null, fullName: 'Patient Profile' });
      expect((await db.consents()).map((c) => c.kind)).toEqual(['TERMS']);
    });

    it('needs a self-description only for SELF_DESCRIBE, and refuses a future date of birth', async () => {
      const s = await signIn(w);
      expect((await completeAccount(w, s.accessToken, { gender: 'SELF_DESCRIBE' })).status).toBe(400);
      expect((await completeAccount(w, s.accessToken, { dateOfBirth: '2030-01-01' })).status).toBe(400);
      expect((await completeAccount(w, s.accessToken, { gender: 'SELF_DESCRIBE', genderSelfDescription: 'Testing' })).status).toBe(200);
    });

    it('works out age in whole years', () => {
      const now = new Date('2026-11-22T00:00:00Z');
      expect(ageInYears('2008-11-22', now)).toBe(18);
      expect(ageInYears('2008-11-23', now)).toBe(17);
      expect(ageInYears('2026-02-30', now)).toBeNull();
    });
  });

  describe('sessions', () => {
    it('access tokens last 15 minutes', async () => {
      const s = await signIn(w);
      const decoded = jwt.decode(s.accessToken) as { exp: number; iat: number; typ: string };
      expect(decoded.exp - decoded.iat).toBe(15 * 60);
      expect(decoded.typ).toBe('phone');
    });

    it('a reused refresh token revokes the whole family', async () => {
      const s = await signIn(w);
      const r1 = await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken });
      expect(r1.status).toBe(200);
      const next = r1.body.data.session.refreshToken;
      expect(next).not.toBe(s.refreshToken);
      // T3-08: past the grace window a replaced token is reuse.
      advance(w, 61);

      const reuse = await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken });
      expect(reuse.status).toBe(401);
      const afterTheft = await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: next });
      expect(afterTheft.status).toBe(401);
      expect((await db.auditEvents()).map((e) => e.action)).toContain('REFRESH_TOKEN_REUSE_DETECTED');
    });

    // T3-08 / T1-04: a lost reply, or the same refresh sent twice, must not sign the phone out.
    const refresh = (w: World, refreshToken: string) => request(w.app).post(`${API}/auth/refresh`).send({ refreshToken });
    const me = (w: World, accessToken: string) => request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${accessToken}`);

    it('gives the same new pair again for 60 seconds while the new token is unused', async () => {
      // The access token is dated from the rotation and checked against the real time.
      w.clock.now = new Date();
      const s = await signIn(w);
      const first = await refresh(w, s.refreshToken);
      expect(first.status).toBe(200);
      advance(w, 60);
      const again = await refresh(w, s.refreshToken);
      expect(again.status).toBe(200);
      expect(again.body.data.session).toEqual(first.body.data.session);
      expect((await me(w, again.body.data.session.accessToken)).status).toBe(200);
      expect((await refresh(w, first.body.data.session.refreshToken)).status).toBe(200);
      expect((await db.auditEvents()).map((e) => e.action)).not.toContain('REFRESH_TOKEN_REUSE_DETECTED');
    });

    it('two refreshes at once both succeed with the same token, and the session carries on', async () => {
      const s = await signIn(w);
      const [a, b] = await Promise.all([refresh(w, s.refreshToken), refresh(w, s.refreshToken)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.data.session.refreshToken).toBe(b.body.data.session.refreshToken);
      expect((await refresh(w, a.body.data.session.refreshToken)).status).toBe(200);
    });

    it('reuse after the new token was used ends the family, inside the window too, and its access tokens stop at once', async () => {
      const s = await signIn(w);
      const one = (await refresh(w, s.refreshToken)).body.data.session;
      const two = (await refresh(w, one.refreshToken)).body.data.session;
      expect((await refresh(w, s.refreshToken)).status).toBe(401);
      expect((await refresh(w, two.refreshToken)).status).toBe(401);
      for (const token of [s.accessToken, one.accessToken, two.accessToken]) expect((await me(w, token)).status).toBe(401);
      expect((await db.auditEvents()).map((e) => e.action)).toContain('REFRESH_TOKEN_REUSE_DETECTED');
    });

    it('logout ends the access token at once, and no grace replay brings the session back', async () => {
      const s = await signIn(w);
      const one = (await refresh(w, s.refreshToken)).body.data.session;
      await request(w.app).post(`${API}/auth/logout`).send({ refreshToken: one.refreshToken });
      expect((await me(w, one.accessToken)).status).toBe(401);
      expect((await refresh(w, s.refreshToken)).status).toBe(401);
    });

    it('lists devices and revokes one; its tokens stop working at once', async () => {
      const a = await signIn(w, NUMBER, device(undefined, 'Phone one'));
      const b = await signIn(w, NUMBER, device(undefined, 'Phone two'));
      const list = await request(w.app).get(`${API}/auth/devices`).set('Authorization', `Bearer ${a.accessToken}`);
      expect(list.body.data.map((d: any) => [d.name, d.current])).toEqual(
        expect.arrayContaining([['Phone one', true], ['Phone two', false]]),
      );

      const del = await request(w.app).delete(`${API}/auth/devices/${b.deviceId}`).set('Authorization', `Bearer ${a.accessToken}`);
      expect(del.status).toBe(200);
      expect((await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${b.accessToken}`)).status).toBe(401);
      expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: b.refreshToken })).status).toBe(401);
      expect((await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${a.accessToken}`)).status).toBe(200);
    });

    it("another user's device is 404, never 403 (rule 4)", async () => {
      const a = await signIn(w, NUMBER);
      const b = await signIn(w, OTHER);
      const res = await request(w.app).delete(`${API}/auth/devices/${b.deviceId}`).set('Authorization', `Bearer ${a.accessToken}`);
      expect(res.status).toBe(404);
      expect((await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${b.accessToken}`)).status).toBe(200);
    });

    it("identity comes from the token: a phone user can't read another patient's medication", async () => {
      const a = await signIn(w, NUMBER);
      const b = await signIn(w, OTHER);
      await completeAccount(w, a.accessToken);
      await completeAccount(w, b.accessToken, { fullName: 'Ravi Test' });
      const created = await request(w.app)
        .post(`${API}/courses`)
        .set('Authorization', `Bearer ${a.accessToken}`)
        .send({ kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
      expect(created.status).toBe(201);
      const spoofed = await request(w.app)
        .post(`${API}/courses`)
        .set('Authorization', `Bearer ${a.accessToken}`)
        .send({ kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', patientProfileId: 'ignored', schedule: { times: ['08:00'] } });
      expect(spoofed.status).toBe(400);
      const cross = await request(w.app).get(`${API}/courses/${created.body.data.id}`).set('Authorization', `Bearer ${b.accessToken}`);
      expect(cross.status).toBe(404);
    });

    it('a phone token that fails its own check never falls through to another verifier', async () => {
      const forged = jwt.sign({ typ: 'phone', userId: crypto.randomUUID(), patientProfileId: crypto.randomUUID(), did: crypto.randomUUID() }, env.JWT_SECRET, { expiresIn: 60 });
      expect((await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${forged}`)).status).toBe(401);
      const s = await signIn(w);
      const { userId, patientProfileId, did } = jwt.decode(s.accessToken) as Record<string, string>;
      const expired = jwt.sign({ typ: 'phone', userId, patientProfileId, did, exp: Math.floor(Date.now() / 1000) - 10 }, env.JWT_SECRET);
      expect((await request(w.app).get(`${API}/auth/me`).set('Authorization', `Bearer ${expired}`)).status).toBe(401);
    });

    it('logout revokes the phone session', async () => {
      const s = await signIn(w);
      expect((await request(w.app).post(`${API}/auth/logout`).send({ refreshToken: s.refreshToken })).status).toBe(200);
      expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken })).status).toBe(401);
    });
  });

  describe('new device (P2) and recovery code (P3)', () => {
    async function withRecoveryCode() {
      const first = await signIn(w, NUMBER, device(undefined, 'Old phone'));
      const rc = await request(w.app).post(`${API}/auth/recovery-code`).set('Authorization', `Bearer ${first.accessToken}`);
      expect(rc.status).toBe(201);
      expect(rc.headers['cache-control']).toBe('no-store');
      await request(w.app).post(`${API}/auth/recovery-code/confirm`).set('Authorization', `Bearer ${first.accessToken}`);
      return { first, code: rc.body.data.recoveryCode as string };
    }

    it('makes a 16-character code in four groups and stores only its keyed hash', async () => {
      const { code } = await withRecoveryCode();
      expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/);
      const user = (await db.users())[0]!;
      expect(user.recoveryCodeHmac).toBe(new KeyedHasher(SECRET).hash('recovery', normalizeRecoveryCode(code)!));
      expect(JSON.stringify(await db.users())).not.toContain(code.replace(/-/g, ''));
    });

    it('asks a new device for the recovery code, then signs in and uses the code up', async () => {
      const { code } = await withRecoveryCode();
      const req = await requestCode(w);
      const res = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device(undefined, 'New phone'));
      expect(res.body.data).toEqual({
        status: 'SECOND_FACTOR_REQUIRED',
        needsSecondFactor: true,
        secondFactorToken: expect.any(String),
        methods: ['RECOVERY_CODE'],
        expiresInSeconds: 600,
        withoutCode: 'CONTACT_SUPPORT',
      });
      expect(res.body.data).not.toHaveProperty('accessToken');
      const token = res.body.data.secondFactorToken;

      const wrong = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toMatchObject({ code: 'WRONG_RECOVERY_CODE', details: { attemptsLeft: 4 } });

      const ok = await request(w.app)
        .post(`${API}/auth/second-factor`)
        .send({ secondFactorToken: token, recoveryCode: code.toLowerCase().replace(/-/g, ' ') });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ status: 'SIGNED_IN', recoveryCodeUsed: true, isNewUser: false });
      expect((await db.users())[0]!.recoveryCodeHmac).toBeNull();

      // The challenge works once.
      const replay = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: code });
      expect(replay.status).toBe(410);
    });

    it('an account locked for wrong recovery codes says when to try again, in the header too (T01-02)', async () => {
      await withRecoveryCode();
      const wrong = async () => {
        const req = await requestCode(w);
        const res = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device());
        return (n: number) =>
          Array.from({ length: n }).reduce<Promise<request.Response | null>>(
            (before) => before.then(() => request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: res.body.data.secondFactorToken, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' })),
            Promise.resolve(null),
          );
      };
      await (await wrong())(4);
      advance(w, 31);
      const locked = (await (await wrong())(2))!;
      expect(locked.status).toBe(429);
      expect(locked.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
      expect(locked.headers['retry-after']).toBe(String(locked.body.error.details.retryAfterSeconds));
    });

    it('locks the challenge after five wrong recovery codes', async () => {
      const { code } = await withRecoveryCode();
      const req = await requestCode(w);
      const res = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device());
      const token = res.body.data.secondFactorToken;
      for (let i = 0; i < 4; i++) {
        await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' });
      }
      const fifth = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: 'AAAA-BBBB-CCCC-DDDD' });
      expect(fifth.status).toBe(429);
      const right = await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: token, recoveryCode: code });
      expect(right.status).toBe(429);
    });

    it('hides records on a new device after 90 days unused when the account has no recovery code', async () => {
      await signIn(w, NUMBER, device(undefined, 'Old phone'));
      advance(w, 90 * 24 * 60 * 60);
      const req = await requestCode(w);
      const res = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device(undefined, 'Someone new'));
      expect(res.body.data).toEqual({ status: 'SUPPORT_REQUIRED', needsSecondFactor: false });
      expect((await db.devices()).length).toBe(1);
      expect((await db.auditEvents()).map((e) => e.action)).toContain('NEW_DEVICE_SUPPORT_HOLD');
    });

    it('lets a new device in with the code alone when the account was used recently and has no recovery code', async () => {
      await signIn(w, NUMBER, device(undefined, 'Old phone'));
      advance(w, 89 * 24 * 60 * 60);
      const s = await signIn(w, NUMBER, device(undefined, 'New phone'));
      expect(s.status).toBe('SIGNED_IN');
    });

    it('tells the app that "no code" means records hidden for an inactive account', async () => {
      await withRecoveryCode();
      advance(w, 91 * 24 * 60 * 60);
      const req = await requestCode(w);
      const res = await verify(w, req.body.data.requestId, w.sender.lastCodeFor(E164)!, device());
      expect(res.body.data.withoutCode).toBe('RECORDS_HIDDEN');
    });

    it('recovery-code normalising', () => {
      expect(normalizeRecoveryCode('k7qf 29xd-m4pl8rwc')).toBe('K7QF29XDM4PL8RWC');
      expect(normalizeRecoveryCode('short')).toBeNull();
      expect(generateRecoveryCode()).toHaveLength(19);
    });
  });

  describe('change of phone number (Phase 6 task 7, R3)', () => {
    const NEW = '9876500009';
    const NEW_E164 = '+919876500009';
    const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
    /** P01 step 1: a code to the CURRENT number proves the phone, and gives the proof token. */
    const prove = async (t: string, phone = E164): Promise<string> => {
      const r = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(auth(t)).send({ installId: crypto.randomUUID() });
      expect(r.status).toBe(200);
      const c = await request(w.app)
        .post(`${API}/auth/phone-change/current/verify`)
        .set(auth(t))
        .send({ requestId: r.body.data.requestId, code: w.sender.lastCodeFor(phone) });
      expect(c.status).toBe(200);
      advance(w, 31);
      return c.body.data.changeToken;
    };
    let proofs = new Map<string, string>();
    beforeEach(() => {
      proofs = new Map();
    });
    // The proof is made once per phone; later asks reuse it unless a test passes its own.
    const ask = async (t: string, newPhone = NEW, changeToken?: string) =>
      request(w.app)
        .post(`${API}/auth/phone-change/request`)
        .set(auth(t))
        .send({ changeToken: changeToken ?? (proofs.get(t) ?? (proofs.set(t, await prove(t)), proofs.get(t)!)), newPhone, installId: crypto.randomUUID() });
    const confirm = (t: string, body: Record<string, unknown>) =>
      request(w.app)
        .post(`${API}/auth/phone-change/confirm`)
        .set(auth(t))
        .send({ changeToken: proofs.get(t), ...body });

    it('moves the account to the new number with its code, and signs out every other device', async () => {
      const here = await signIn(w, NUMBER, device(undefined, 'This phone'));
      const other = await signIn(w, NUMBER, device(undefined, 'Old phone'));
      const r = await ask(here.accessToken);
      expect(r.status).toBe(200);
      expect(w.sender.lastCodeFor(NEW_E164)).toMatch(/^\d{6}$/);
      const c = await confirm(here.accessToken, { requestId: r.body.data.requestId, code: w.sender.lastCodeFor(NEW_E164) });
      expect(c.status).toBe(200);
      expect(c.body.data).toEqual({ phone: NEW_E164, otherDevicesSignedOut: 1, recoveryCodeUsed: false });
      // This device stays signed in; the other one is out at once.
      expect((await request(w.app).get(`${API}/auth/me`).set(auth(here.accessToken))).body.data.phone).toBe(NEW_E164);
      expect((await request(w.app).get(`${API}/auth/me`).set(auth(other.accessToken))).status).toBe(401);
      expect((await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: other.refreshToken })).status).toBe(401);
      // The old number no longer reaches the account; the new one does.
      const viaOld = await signIn(w, NUMBER, device());
      expect(viaOld.isNewUser).toBe(true);
      expect((await db.auditEvents()).map((e) => e.action)).toContain('PHONE_CHANGED');
    });

    it('three wrong tries lock the code; a wrong code keeps the old number', async () => {
      const s = await signIn(w, NUMBER, device());
      const r = await ask(s.accessToken);
      const right = w.sender.lastCodeFor(NEW_E164)!;
      const wrong = right === '000000' ? '111111' : '000000';
      for (let i = 0; i < 2; i++) expect((await confirm(s.accessToken, { requestId: r.body.data.requestId, code: wrong })).status).toBe(400);
      expect((await confirm(s.accessToken, { requestId: r.body.data.requestId, code: wrong })).status).toBe(429);
      expect((await confirm(s.accessToken, { requestId: r.body.data.requestId, code: right })).status).toBe(429);
      expect((await request(w.app).get(`${API}/auth/me`).set(auth(s.accessToken))).body.data.phone).toBe(E164);
    });

    it("can't be confirmed by another account, or with a sign-in code (takeover attempts)", async () => {
      const victim = await signIn(w, NUMBER, device());
      const attacker = await signIn(w, OTHER, device());
      // The attacker asks to move onto a number, then tries to use the victim's request.
      const victimReq = await ask(victim.accessToken);
      const code = w.sender.lastCodeFor(NEW_E164);
      const attackerProof = await prove(attacker.accessToken, '+919876500002');
      const stolen = await confirm(attacker.accessToken, { changeToken: attackerProof, requestId: victimReq.body.data.requestId, code });
      expect(stolen.status).toBe(404);
      // A sign-in code for the new number can't confirm a change, and a change code can't sign in.
      advance(w, 31);
      const signInReq = await requestCode(w, NEW);
      const signInCode = w.sender.lastCodeFor(NEW_E164)!;
      expect((await confirm(victim.accessToken, { requestId: signInReq.body.data.requestId, code: signInCode })).status).toBe(404);
      advance(w, 31);
      const changeReq = await ask(victim.accessToken);
      const changeCode = w.sender.lastCodeFor(NEW_E164)!;
      expect((await verify(w, changeReq.body.data.requestId, changeCode)).status).toBe(410);
      const noProof = await request(w.app).post(`${API}/auth/phone-change/confirm`).set(auth(victim.accessToken)).send({ requestId: changeReq.body.data.requestId, code: changeCode });
      expect(noProof.status).toBe(400);
      expect((await request(w.app).get(`${API}/auth/me`).set(auth(victim.accessToken))).body.data.phone).toBe(E164);
    });

    it('refuses the same number, and a number another account already has (after proving it)', async () => {
      const a = await signIn(w, NUMBER, device());
      await signIn(w, OTHER, device());
      expect((await ask(a.accessToken, NUMBER)).body.error.code).toBe('SAME_NUMBER');
      const r = await ask(a.accessToken, OTHER);
      expect(r.status).toBe(200);
      const c = await confirm(a.accessToken, { requestId: r.body.data.requestId, code: w.sender.lastCodeFor('+919876500002') });
      expect(c.status).toBe(409);
      expect(c.body.error.code).toBe('PHONE_IN_USE');
    });

    it('a refused change (number in use) changes nothing: no sign-outs, no audit row', async () => {
      const here = await signIn(w, NUMBER, device());
      const otherDevice = await signIn(w, NUMBER, device());
      await signIn(w, OTHER, device());
      const r = await ask(here.accessToken, OTHER);
      const c = await confirm(here.accessToken, { requestId: r.body.data.requestId, code: w.sender.lastCodeFor('+919876500002') });
      expect(c.status).toBe(409);
      expect((await request(w.app).get(`${API}/auth/me`).set(auth(otherDevice.accessToken))).status).toBe(200);
      expect((await db.auditEvents()).map((e) => e.action)).not.toContain('PHONE_CHANGED');
    });

    it('uses the same limits as sign-in, keyed on the new number', async () => {
      const s = await signIn(w, NUMBER, device());
      expect((await ask(s.accessToken)).status).toBe(200);
      const soon = await ask(s.accessToken);
      expect(soon.status).toBe(429);
      expect(soon.body.error.details.reason).toBe('RESEND_TOO_SOON');
    });

    it('is for phone sessions only', async () => {
      const res = await request(w.app).post(`${API}/auth/phone-change/request`).set('Authorization', 'Bearer mock-access-jwt-userA').send({ newPhone: NEW, installId: crypto.randomUUID() });
      expect(res.status).toBe(404);
    });
  });

  describe('delivery and the Meta webhook', () => {
    const APP_SECRET = 'test-app-secret';
    function hookApp() {
      const store = asSystem(new PrismaPhoneAuthStore(getPrismaClient()));
      const sender = new MemoryWhatsAppSender();
      const service = new PhoneAuthService({ store, sender, hmacSecret: SECRET, jwtSecret: env.JWT_SECRET, dailyCap: 100 });
      const prev = { s: env.META_APP_SECRET, v: env.META_WEBHOOK_VERIFY_TOKEN };
      (env as any).META_APP_SECRET = APP_SECRET;
      (env as any).META_WEBHOOK_VERIFY_TOKEN = 'verify-me';
      const app = createApp({ phoneAuthService: service });
      (env as any).META_APP_SECRET = prev.s;
      (env as any).META_WEBHOOK_VERIFY_TOKEN = prev.v;
      return { app, sender };
    }
    const sign = (body: string) => 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(body).digest('hex');
    const failedPayload = (id: string, code: number) =>
      JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id, status: 'failed', errors: [{ code }] }] } }] }] });

    it('reports "no WhatsApp" when Meta says so later', async () => {
      const { app, sender } = hookApp();
      const req = await request(app).post(`${API}/auth/otp/request`).send({ phone: NUMBER, installId: crypto.randomUUID(), termsVersion: TERMS });
      const id = req.body.data.requestId;
      expect((await request(app).get(`${API}/auth/otp/request/${id}`)).body.data).toEqual({ delivery: 'SENT', channel: 'WHATSAPP', smsAvailable: false });

      const body = failedPayload(sender.sent[0]!.providerMessageId, 131026);
      const hook = await request(app).post(`${API}/webhooks/whatsapp`).set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(body)).send(body);
      expect(hook.status).toBe(200);
      expect((await request(app).get(`${API}/auth/otp/request/${id}`)).body.data).toEqual({ delivery: 'WHATSAPP_UNAVAILABLE', channel: 'WHATSAPP', smsAvailable: false });
    });

    it('refuses a webhook with a bad or missing signature and changes nothing', async () => {
      const { app, sender } = hookApp();
      const req = await request(app).post(`${API}/auth/otp/request`).send({ phone: NUMBER, installId: crypto.randomUUID(), termsVersion: TERMS });
      const body = failedPayload(sender.sent[0]!.providerMessageId, 131026);
      const bad = await request(app).post(`${API}/webhooks/whatsapp`).set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=00').send(body);
      expect(bad.status).toBe(401);
      expect((await request(app).post(`${API}/webhooks/whatsapp`).set('Content-Type', 'application/json').send(body)).status).toBe(401);
      expect((await request(app).get(`${API}/auth/otp/request/${req.body.data.requestId}`)).body.data.delivery).toBe('SENT');
    });

    it("answers Meta's verification only with the right token", async () => {
      const { app } = hookApp();
      const ok = await request(app).get(`${API}/webhooks/whatsapp`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '12345' });
      expect([ok.status, ok.text]).toEqual([200, '12345']);
      const no = await request(app).get(`${API}/webhooks/whatsapp`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '12345' });
      expect(no.status).toBe(403);
    });

    it('maps Meta statuses', () => {
      const p = { entry: [{ changes: [{ value: { statuses: [
        { id: 'a', status: 'sent' }, { id: 'b', status: 'delivered' }, { id: 'c', status: 'read' },
        { id: 'd', status: 'failed', errors: [{ code: 131026 }] }, { id: 'e', status: 'failed', errors: [{ code: 131000 }] },
      ] } }] }] };
      expect(extractStatuses(p)).toEqual([
        { id: 'a', delivery: 'SENT' }, { id: 'b', delivery: 'DELIVERED' }, { id: 'c', delivery: 'DELIVERED' },
        { id: 'd', delivery: 'WHATSAPP_UNAVAILABLE' }, { id: 'e', delivery: 'FAILED' },
      ]);
    });

    it('a send failure gives the same reply, and the status call reports it', async () => {
      w.sender.failNextSend = true;
      const res = await requestCode(w);
      expect(res.status).toBe(200);
      expect((await request(w.app).get(`${API}/auth/otp/request/${res.body.data.requestId}`)).body.data.delivery).toBe('FAILED');
    });

    it('the Meta sender sends the authentication template with the code and maps 131026', async () => {
      const calls: any[] = [];
      const ok = new MetaCloudWhatsAppSender({
        token: 't', phoneNumberId: '111', templateName: 'ayoreni_code', templateLanguage: 'en', graphApiVersion: 'v23.0',
        fetchImpl: (async (url: string, init: any) => {
          calls.push({ url, init });
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.X' }] }), { status: 200 });
        }) as any,
      });
      expect(await ok.sendCode('+919876500001', '123456')).toEqual({ providerMessageId: 'wamid.X' });
      expect(calls[0].url).toBe('https://graph.facebook.com/v23.0/111/messages');
      expect(calls[0].init.headers.Authorization).toBe('Bearer t');
      const body = JSON.parse(calls[0].init.body);
      expect(body).toMatchObject({ to: '919876500001', type: 'template', template: { name: 'ayoreni_code', language: { code: 'en' } } });
      expect(body.template.components[0].parameters[0].text).toBe('123456');

      const unavailable = new MetaCloudWhatsAppSender({
        token: 't', phoneNumberId: '111', templateName: 'x', templateLanguage: 'en', graphApiVersion: 'v23.0',
        fetchImpl: (async () => new Response(JSON.stringify({ error: { code: 131026 } }), { status: 400 })) as any,
      });
      await expect(unavailable.sendCode('+919876500001', '123456')).rejects.toEqual(new WhatsAppSendError('UNAVAILABLE'));
    });
  });

  describe('no numbers, codes or names in logs', () => {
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
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => (capture(String(chunk)), true)) as any),
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: any) => (capture(String(chunk)), true)) as any),
      ];
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    it('across request, wrong code, verify, account, recovery code, second factor and refresh', async () => {
      const first = await signIn(w);
      await completeAccount(w, first.accessToken, { email: 'asha@seed.ayoreni.test' });
      const rc = await request(w.app).post(`${API}/auth/recovery-code`).set('Authorization', `Bearer ${first.accessToken}`);
      const req = await requestCode(w);
      const code = w.sender.lastCodeFor(E164)!;
      await verify(w, req.body.data.requestId, code === '000000' ? '111111' : '000000');
      const v = await verify(w, req.body.data.requestId, code, device());
      await request(w.app).post(`${API}/auth/second-factor`).send({ secondFactorToken: v.body.data.secondFactorToken, recoveryCode: rc.body.data.recoveryCode });
      await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: first.refreshToken });
      await requestCode(w, '12345');

      const planted = ['9876500001', '98765 00001', 'Asha Test', 'asha@seed.ayoreni.test', code, rc.body.data.recoveryCode];
      const text = lines.join('\n');
      for (const p of planted) expect(text).not.toContain(p);
    });

    it('audit records hold ids, action codes and times only', async () => {
      const s = await signIn(w);
      await completeAccount(w, s.accessToken);
      for (const e of await db.auditEvents()) {
        expect(Object.keys(e).sort()).toEqual(['action', 'createdAt', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
        expect(JSON.stringify(e)).not.toMatch(/9876500001|Asha/);
      }
    });
  });

  describe('when the sender is disabled (production before Meta approval)', () => {
    it('answers 503 OTP_UNAVAILABLE', async () => {
      const app = createApp({
        phoneAuthService: new PhoneAuthService({
          store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
          sender: new (await import('../src/modules/phone-auth/whatsapp-sender.js')).DisabledWhatsAppSender(),
          hmacSecret: SECRET,
          jwtSecret: env.JWT_SECRET,
          dailyCap: 10,
        }),
      });
      const res = await request(app).post(`${API}/auth/otp/request`).send({ phone: NUMBER, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('OTP_UNAVAILABLE');
    });

    it('says smsAvailable false in details when WhatsApp and SMS are both off', async () => {
      const app = createApp({
        phoneAuthService: new PhoneAuthService({
          store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
          sender: new (await import('../src/modules/phone-auth/whatsapp-sender.js')).DisabledWhatsAppSender(),
          hmacSecret: SECRET,
          jwtSecret: env.JWT_SECRET,
          dailyCap: 10,
        }),
      });
      const res = await request(app).post(`${API}/auth/otp/request`).send({ phone: NUMBER, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('OTP_UNAVAILABLE');
      expect(res.body.error.details).toEqual({ smsAvailable: false });
    });

    it('says smsAvailable true in details when SMS is on for the number country', async () => {
      const { MemorySmsSender } = await import('../src/modules/phone-auth/sms-sender.js');
      const app = createApp({
        phoneAuthService: new PhoneAuthService({
          store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
          sender: new (await import('../src/modules/phone-auth/whatsapp-sender.js')).DisabledWhatsAppSender(),
          smsSender: new MemorySmsSender(),
          smsCountries: ['IN'],
          hmacSecret: SECRET,
          jwtSecret: env.JWT_SECRET,
          dailyCap: 10,
        }),
      });
      const res = await request(app).post(`${API}/auth/otp/request`).send({ phone: NUMBER, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('OTP_UNAVAILABLE');
      expect(res.body.error.details).toEqual({ smsAvailable: true });
      expect(JSON.stringify(res.body)).not.toContain(NUMBER);
    });
  });
});

describe('validateProductionConfig refuses phone sign-in fakes', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
    AUTH_PROVIDER: 'node-internal',
    JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
    EXTRACTION_MODE: 'inline',
    AI_EXTRACTION_PROVIDER: 'auto',
    AI_PROVIDER_APPROVED: false,
    WHATSAPP_SENDER: 'disabled',
    OTP_HMAC_SECRET: 'another-long-random-secret-for-keyed-hashes-32+',
  } as any;
  const storage = { STORAGE_BUCKET: 'bucket-name' };
  const meta = {
    WHATSAPP_SENDER: 'meta',
    META_WHATSAPP_TOKEN: 'token',
    META_WHATSAPP_PHONE_NUMBER_ID: '111',
    META_WHATSAPP_TEMPLATE_NAME: 'ayoreni_code',
    META_APP_SECRET: 'app-secret',
    META_WEBHOOK_VERIFY_TOKEN: 'verify',
  };

  it('accepts the sender switched off, and a fully set Meta sender', () => {
    expect(() => validateProductionConfig(base, storage)).not.toThrow();
    expect(() => validateProductionConfig({ ...base, ...meta }, storage)).not.toThrow();
  });

  it.each([
    ['the memory (fake) sender', { WHATSAPP_SENDER: 'memory' }, /WHATSAPP_SENDER/],
    ['a fixed code', { OTP_FIXED_CODE: '123456' }, /OTP_FIXED_CODE/],
    ['a test-number allowlist', { OTP_TEST_NUMBERS: '+919876500001' }, /OTP_TEST_NUMBERS/],
    ['the development keyed-hash secret', { ...meta, OTP_HMAC_SECRET: 'dev-insecure-otp-hmac-secret-replace-in-production' }, /OTP_HMAC_SECRET/],
    ['the keyed-hash secret equal to the JWT secret', { ...meta, OTP_HMAC_SECRET: base.JWT_SECRET }, /OTP_HMAC_SECRET must differ/],
    ['Meta without its app secret', { ...meta, META_APP_SECRET: '' }, /META_APP_SECRET/],
    ['Meta with a placeholder token', { ...meta, META_WHATSAPP_TOKEN: 'REPLACE_ME_BY_OWNER' }, /META_WHATSAPP_TOKEN/],
  ])('refuses %s', (_label, change, message) => {
    expect(() => validateProductionConfig({ ...base, ...change }, storage)).toThrow(message);
  });
});

describe('dev test numbers (DEPLOYMENT_ENV=dev, WhatsApp sender disabled)', () => {
  const dev = {
    NODE_ENV: 'production',
    DEPLOYMENT_ENV: 'dev',
    DATABASE_URL: 'postgresql://produser:securepassword@dev-db.internal:5432/myhealthapp?schema=dev',
    AUTH_PROVIDER: 'node-internal',
    JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
    EXTRACTION_MODE: 'inline',
    AI_EXTRACTION_PROVIDER: 'auto',
    AI_PROVIDER_APPROVED: false,
    WHATSAPP_SENDER: 'disabled',
    OTP_HMAC_SECRET: 'another-long-random-secret-for-keyed-hashes-32+',
    OTP_TEST_NUMBERS: '+919999900001,+919999900002',
    OTP_FIXED_CODE: '246810',
  } as any;
  const devStorage = { STORAGE_BUCKET: 'myhealth-dev-documents' };
  const prodStorage = { STORAGE_BUCKET: 'myhealth-documents' };
  const prodUrl = 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp';

  it('allows test numbers and the fixed code on dev data', () => {
    expect(() => validateProductionConfig(dev, devStorage)).not.toThrow();
  });

  it.each([
    ['DEPLOYMENT_ENV=prod', { DEPLOYMENT_ENV: 'prod', DATABASE_URL: prodUrl }, prodStorage],
    ['DEPLOYMENT_ENV unset', { DEPLOYMENT_ENV: undefined, DATABASE_URL: prodUrl }, prodStorage],
    ['dev with the prod schema', { DATABASE_URL: prodUrl }, devStorage],
    ['dev with the prod bucket', {}, prodStorage],
  ])('refuses both on %s', (_label, change, storage) => {
    expect(() => validateProductionConfig({ ...dev, ...change }, storage)).toThrow(/OTP_FIXED_CODE/);
    expect(() => validateProductionConfig({ ...dev, ...change, OTP_FIXED_CODE: undefined }, storage)).toThrow(/OTP_TEST_NUMBERS/);
    expect(() => validateProductionConfig({ ...dev, ...change, OTP_TEST_NUMBERS: undefined }, storage)).toThrow(/OTP_FIXED_CODE/);
  });

  it.each(['+919876500001', '+919999910001', '+14155550100', '9999900001'])('refuses %s outside the reserved range on dev', (n) => {
    expect(() => validateProductionConfig({ ...dev, OTP_TEST_NUMBERS: `+919999900001,${n}` }, devStorage)).toThrow(/reserved fictional range/);
  });

  it('a test number requests and verifies a code with no sender, and signs in', async () => {
    const w = build({ fixedCode: '246810', testNumbers: ['+919999900001'] });
    const disabled = new DisabledWhatsAppSender();
    const spy = vi.spyOn(disabled, 'sendCode');
    const service = new PhoneAuthService({
      store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: disabled,
      hmacSecret: SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: 1000,
      fixedCode: '246810',
      testNumbers: ['+919999900001'],
      clock: () => w.clock.now,
    });
    const t: World = { ...w, service, app: createApp({ phoneAuthService: service }) };
    const req = await requestCode(t, '9999900001');
    expect(req.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    const res = await verify(t, req.body.data.requestId, '246810');
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken ?? res.body.data.token ?? res.body.data).toBeTruthy();
    // A non-test number still takes the WhatsApp-unavailable path.
    advance(t, 31);
    const other = await requestCode(t, '9876500005');
    expect(other.status).toBe(503);
    expect(other.body.error.code).toBe('OTP_UNAVAILABLE');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('dev test-number range (OTP_TEST_NUMBER_RANGE)', () => {
  useDb();
  // The dev code is never written in the repo: a fresh value per run stands in for the configured one.
  const CODE = String(100000 + Math.floor(Math.random() * 900000));
  const range = { from: '+919999900000', to: '+919999909999' };

  it('parses "<from>-<to>" and rejects anything outside the reserved block', () => {
    expect(parseTestNumberRange('+919999900000-+919999909999')).toEqual(range);
    expect(parseTestNumberRange('')).toBeNull();
    expect(parseTestNumberRange(undefined)).toBeNull();
    for (const bad of ['+919999900000', '+919999909999-+919999900000', '+919999900000-+919999910000', '+919876500000-+919876509999', '+919999900000-+919999909999-+919999909999']) {
      expect(parseTestNumberRange(bad)).toBeNull();
    }
    expect(inTestNumberRange(range, '+919999900000')).toBe(true);
    expect(inTestNumberRange(range, '+919999909999')).toBe(true);
    expect(inTestNumberRange(range, '+919999910000')).toBe(false);
    expect(inTestNumberRange(null, '+919999900123')).toBe(false);
  });

  it('a number inside the range requests and verifies the configured code, and nothing is sent', async () => {
    const t = build({ fixedCode: CODE, testNumberRange: range });
    const req = await requestCode(t, '9999900123');
    expect(req.status).toBe(200);
    expect(t.sender.lastCodeFor('+919999900123')).toBeUndefined();
    expect((await verify(t, req.body.data.requestId, CODE)).status).toBe(200);
  });

  it('the first and last numbers of the range work, and a test number is never locked out by the daily limit', async () => {
    const t = build({ fixedCode: CODE, testNumberRange: range });
    for (const n of ['9999900000', '9999909999']) {
      const req = await requestCode(t, n, crypto.randomUUID(), `198.51.100.${n.slice(-2)}`);
      expect(req.status).toBe(200);
      expect((await verify(t, req.body.data.requestId, CODE)).status).toBe(200);
      advance(t, 31);
    }
  });

  it('a number outside the range gets a real code and the fixed code does not work for it', async () => {
    const t = build({ fixedCode: CODE, testNumberRange: range });
    const req = await requestCode(t, '9999910000');
    expect(req.status).toBe(200);
    const sent = t.sender.lastCodeFor('+919999910000');
    expect(sent).toBeTruthy();
    expect(sent).not.toBe(CODE);
    expect((await verify(t, req.body.data.requestId, CODE)).status).not.toBe(200);
  });

  it('with no fixed code, the range gives no special treatment', async () => {
    const t = build({ testNumberRange: range });
    const req = await requestCode(t, '9999900123');
    expect(req.status).toBe(200);
    expect(t.sender.lastCodeFor('+919999900123')).toBeTruthy();
  });

  describe('validateProductionConfig', () => {
    const dev = {
      NODE_ENV: 'production',
      DEPLOYMENT_ENV: 'dev',
      DATABASE_URL: 'postgresql://produser:securepassword@dev-db.internal:5432/myhealthapp?schema=dev',
      AUTH_PROVIDER: 'node-internal',
      JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
      EXTRACTION_MODE: 'inline',
      AI_EXTRACTION_PROVIDER: 'auto',
      AI_PROVIDER_APPROVED: false,
      WHATSAPP_SENDER: 'disabled',
      OTP_HMAC_SECRET: 'another-long-random-secret-for-keyed-hashes-32+',
      OTP_FIXED_CODE: CODE,
      OTP_TEST_NUMBER_RANGE: '+919999900000-+919999909999',
    } as any;
    const devStorage = { STORAGE_BUCKET: 'myhealth-dev-documents' };
    const prodStorage = { STORAGE_BUCKET: 'myhealth-documents' };
    const prodUrl = 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp';

    it('allows the range on the dev deployment with dev data', () => {
      expect(() => validateProductionConfig(dev, devStorage)).not.toThrow();
    });

    it.each([
      ['DEPLOYMENT_ENV=prod', { DEPLOYMENT_ENV: 'prod', DATABASE_URL: prodUrl }, prodStorage],
      ['DEPLOYMENT_ENV unset', { DEPLOYMENT_ENV: undefined, DATABASE_URL: prodUrl }, prodStorage],
      ['DEPLOYMENT_ENV=staging', { DEPLOYMENT_ENV: 'staging' }, devStorage],
      ['dev with the prod schema', { DATABASE_URL: prodUrl }, devStorage],
      ['dev with the prod bucket', {}, prodStorage],
    ])('refuses to start with the range set on %s', (_label, change, storage) => {
      expect(() => validateProductionConfig({ ...dev, ...change, OTP_FIXED_CODE: undefined }, storage)).toThrow(/OTP_TEST_NUMBER_RANGE/);
    });

    it.each(['+919999900000', '+919999909999-+919999900000', '+919876500000-+919876509999', '+919999900000-+919999910000', 'abc'])('refuses the malformed or out-of-block range %s on dev', (value) => {
      expect(() => validateProductionConfig({ ...dev, OTP_TEST_NUMBER_RANGE: value }, devStorage)).toThrow(/OTP_TEST_NUMBER_RANGE/);
    });

    it('a blank range is no range', () => {
      expect(() => validateProductionConfig({ ...dev, OTP_TEST_NUMBER_RANGE: '  ' }, prodStorage)).toThrow(/OTP_FIXED_CODE/);
      expect(() => validateProductionConfig({ ...dev, OTP_TEST_NUMBER_RANGE: '  ', OTP_FIXED_CODE: undefined }, devStorage)).not.toThrow();
    });
  });
});
