import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { DatabaseAuthProviderAdapter } from '../src/modules/auth/auth-adapter.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { S3StorageProvider } from '../src/modules/storage/storage-provider.js';
import { NotificationService } from '../src/modules/notifications/service.js';
import { NOTICE_VERSIONS } from '../src/modules/legal/notices.js';
import { sys, useDb } from './support/db.js';

// Security review December 2026, PR A: H1 (recovery code and change of number), M1 (stranger lock-out), H3 (email
// accounts), M2 (upload and download links), EG-04 (notice registry). Synthetic numbers and emails only.

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const HEALTH = '2026-11-health-data-v1';
const A = '+919876500111';
const B = '+919876500112';
const NEW1 = '+919876500121';

interface World {
  app: Express;
  service: PhoneAuthService;
  wa: MemoryWhatsAppSender;
  clock: { now: Date };
}

function build(authAdapter?: DatabaseAuthProviderAdapter): World {
  const wa = new MemoryWhatsAppSender();
  const clock = { now: new Date('2026-12-07T10:00:00.000Z') };
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
    onAccountEvent: (e) => new NotificationService(getPrismaClient()).onAccountEvent(e),
  });
  return { app: createApp({ phoneAuthService: service, ...(authAdapter ? { authAdapter } : {}) }), service, wa, clock };
}

let ipCounter = 0;
const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const advance = (w: World, seconds: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + seconds * 1000);
};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const device = (installId: string = crypto.randomUUID()) => ({ installId, name: 'Test phone', platform: 'android' as const });

async function signIn(w: World, phone: string, dev = device()) {
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: TERMS });
  expect(r.status).toBe(200);
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: dev });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data as { accessToken: string; deviceId: string };
}

const createCode = (w: World, token: string, body: object = {}) => request(w.app).post(`${API}/auth/recovery-code`).set(bearer(token)).send(body);

/** A change token from a code sent to the account's current number (P01 step 1, the code way). */
async function freshProof(w: World, token: string, phone: string): Promise<string> {
  const ask = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(bearer(token)).set('X-Forwarded-For', freshIp()).send({ installId: crypto.randomUUID() });
  expect(ask.status).toBe(200);
  const v = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(token)).send({ requestId: ask.body.data.requestId, code: w.wa.lastCodeFor(phone) });
  expect(v.status).toBe(200);
  return v.body.data.changeToken;
}

describe('Security review PR A', () => {
  useDb();
  let w: World;
  beforeEach(() => {
    w = build();
  });

  describe('H1: a stolen session cannot replace the recovery code or move the account', () => {
    it('the first code needs no proof; replacing it needs a code sent to the current number, once, and tells the bell', async () => {
      const s = await signIn(w, A);
      const first = await createCode(w, s.accessToken);
      expect(first.status).toBe(201);

      const bare = await createCode(w, s.accessToken);
      expect(bare.status).toBe(403);
      expect(bare.body.error.code).toBe('FRESH_PROOF_REQUIRED');
      const bogus = await createCode(w, s.accessToken, { changeToken: 'not-a-real-token' });
      expect(bogus.status).toBe(404);
      // The saved code is untouched by the refusals.
      const before = await sys(() => getPrismaClient().user.findFirstOrThrow());
      expect(before.recoveryCodeHmac).not.toBeNull();

      const proof = await freshProof(w, s.accessToken, A);
      advance(w, 31);
      const replaced = await createCode(w, s.accessToken, { changeToken: proof });
      expect(replaced.status).toBe(201);
      expect(replaced.body.data.recoveryCode).not.toBe(first.body.data.recoveryCode);
      const after = await sys(() => getPrismaClient().user.findFirstOrThrow());
      expect(after.recoveryCodeHmac).not.toBe(before.recoveryCodeHmac);

      // The proof is used up.
      const again = await createCode(w, s.accessToken, { changeToken: proof });
      expect([404, 410]).toContain(again.status);

      const audit = await sys(() => getPrismaClient().auditEvent.findMany({ where: { action: 'RECOVERY_CODE_REPLACED' } }));
      expect(audit).toHaveLength(1);
      const bell = await sys(() => getPrismaClient().notification.findMany({ where: { type: 'recovery_code_changed' } }));
      expect(bell).toHaveLength(1);
    });

    it('a recovery code proof cannot authorise replacing the recovery code', async () => {
      const s = await signIn(w, A);
      const code = (await createCode(w, s.accessToken)).body.data.recoveryCode as string;
      // Age the code past the 24-hour rule so it is accepted as a change-of-number proof.
      await sys(() => getPrismaClient().user.updateMany({ data: { recoveryCodeCreatedAt: new Date(w.clock.now.getTime() - 25 * 3600 * 1000) } }));
      const p = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(s.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: code });
      expect(p.status).toBe(200);
      const swap = await createCode(w, s.accessToken, { changeToken: p.body.data.changeToken });
      expect(swap.status).toBe(403);
      expect(swap.body.error.code).toBe('FRESH_PROOF_REQUIRED');
    });

    it('a recovery code made in the last 24 hours is not accepted as the proof for a change of number', async () => {
      const s = await signIn(w, A);
      const code = (await createCode(w, s.accessToken)).body.data.recoveryCode as string;
      const fresh = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(s.accessToken)).set('X-Forwarded-For', freshIp()).send({ recoveryCode: code });
      expect(fresh.status).toBe(409);
      expect(fresh.body.error.code).toBe('RECOVERY_CODE_TOO_NEW');
      expect(await sys(() => getPrismaClient().proofToken.count())).toBe(0);
      // A code sent to the number still works at any time.
      expect(await freshProof(w, s.accessToken, A)).toEqual(expect.any(String));
    });
  });

  describe('M1: a stranger cannot lock the owner out of sign-in', () => {
    const ask = (phone: string, installId: string, ip: string) =>
      request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', ip).send({ phone, installId, termsVersion: TERMS });
    const guessWrong = async (requestId: string) => {
      for (let i = 0; i < 3; i++) await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId, code: '000000', device: device() });
    };

    it('two locked codes lock the asker for the number, not the owner, and the owner keeps an open code', async () => {
      const owner = device();
      const ownerAsk = await ask(A, owner.installId, '203.0.113.9');
      expect(ownerAsk.status).toBe(200);
      advance(w, 31);

      const evil = crypto.randomUUID();
      const a1 = await ask(A, evil, '198.51.100.7');
      await guessWrong(a1.body.data.requestId);
      advance(w, 31);
      const a2 = await ask(A, evil, '198.51.100.7');
      expect(a2.status).toBe(200);
      await guessWrong(a2.body.data.requestId);
      advance(w, 31);
      const a3 = await ask(A, evil, '198.51.100.7');
      expect(a3.status).toBe(429);
      expect(a3.body.error.details.reason).toBe('NUMBER_LOCKED');

      // The owner's own code (asked before) was not cancelled by the stranger's requests, and still signs in.
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: ownerAsk.body.data.requestId, code: w.wa.sent.find((m) => m.phoneE164 === A)!.code, device: owner });
      expect(v.status).toBe(200);
      // The owner on a new phone and IP can also still ask.
      const again = await ask(A, crypto.randomUUID(), '203.0.113.10');
      expect(again.status).toBe(200);
    });

    it('locked codes from three different IPs in an hour still lock the number for everyone (guessing spread out)', async () => {
      for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
        const r = await ask(B, crypto.randomUUID(), ip);
        expect(r.status).toBe(200);
        await guessWrong(r.body.data.requestId);
        advance(w, 31);
      }
      const owner = await ask(B, crypto.randomUUID(), '203.0.113.50');
      expect(owner.status).toBe(429);
      expect(owner.body.error.details.reason).toBe('NUMBER_LOCKED');
      advance(w, 3600);
      expect((await ask(B, crypto.randomUUID(), '203.0.113.51')).status).toBe(200);
    });
  });

  describe('H3: email accounts have limits and the same consent gate', () => {
    let db: World;
    beforeEach(() => {
      db = build(asSystem(new DatabaseAuthProviderAdapter(getPrismaClient())));
    });
    const signup = (email: string, extra: object = { termsVersion: TERMS, healthDataConsentVersion: HEALTH }) =>
      request(db.app).post(`${API}/auth/signup`).set('X-Forwarded-For', freshIp()).send({ email, password: 'correct horse battery', ...extra });

    it('sign-up records terms and health-data consent, and refuses unknown versions or none', async () => {
      expect((await signup('asha@seed.ayoreni.test', {})).status).toBe(400);
      const bad = await signup('asha@seed.ayoreni.test', { termsVersion: 'made-up', healthDataConsentVersion: HEALTH });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('UNKNOWN_NOTICE_VERSION');
      const ok = await signup('asha@seed.ayoreni.test');
      expect(ok.status).toBe(201);
      const rows = await sys(() => getPrismaClient().consentRecord.findMany({ orderBy: { kind: 'asc' } }));
      expect(rows.map((r) => [r.kind, r.version, r.action])).toEqual([
        ['TERMS', TERMS, 'GRANTED'],
        ['HEALTH_DATA', HEALTH, 'GRANTED'],
      ]);
    });

    it('an email account with no recorded consent cannot reach health-data routes', async () => {
      const ok = await signup('asha@seed.ayoreni.test');
      const token = ok.body.data.session.accessToken as string;
      // T01-23: the account also needs its details finished (S03) before health data.
      const s03 = { fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: HEALTH };
      expect((await request(db.app).put(`${API}/auth/account`).set(bearer(token)).send(s03)).status).toBe(200);
      expect((await request(db.app).get(`${API}/records`).set(bearer(token))).status).toBe(200);
      await sys(() => getPrismaClient().consentRecord.deleteMany());
      const blocked = await request(db.app).get(`${API}/records`).set(bearer(token));
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe('CONSENT_REQUIRED');
      // A withdrawn health-data consent blocks it too.
      await sys(async () => {
        const u = await getPrismaClient().user.findFirstOrThrow();
        await getPrismaClient().consentRecord.createMany({ data: [{ userId: u.id, kind: 'TERMS', version: TERMS }, { userId: u.id, kind: 'HEALTH_DATA', version: HEALTH, action: 'WITHDRAWN' }] });
      });
      expect((await request(db.app).get(`${API}/records`).set(bearer(token))).status).toBe(403);
    });

    it('sign-in is limited per address (5 tries, then 429) and a right password clears the count', async () => {
      await signup('asha@seed.ayoreni.test');
      const login = (password: string, ip = freshIp()) => request(db.app).post(`${API}/auth/login`).set('X-Forwarded-For', ip).send({ email: 'asha@seed.ayoreni.test', password });
      for (let i = 0; i < 3; i++) expect((await login('wrong password!')).status).toBe(401);
      expect((await login('correct horse battery')).status).toBe(200);
      for (let i = 0; i < 4; i++) expect((await login('wrong password!')).status).toBe(401);
      const fifth = await login('wrong password!');
      expect(fifth.status).toBe(401);
      const locked = await login('correct horse battery');
      expect(locked.status).toBe(429);
      expect(locked.body.error.code).toBe('RATE_LIMITED');
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
      // The counters hold keyed hashes, never the address.
      const keys = await sys(() => getPrismaClient().recoveryAttempt.findMany());
      expect(JSON.stringify(keys)).not.toContain('asha@');
    });

    it('sign-up is limited per IP', async () => {
      const ip = '203.0.113.200';
      const go = (n: number) => request(db.app).post(`${API}/auth/signup`).set('X-Forwarded-For', ip).send({ email: `p${n}@seed.ayoreni.test`, password: 'correct horse battery', termsVersion: TERMS, healthDataConsentVersion: HEALTH });
      for (let i = 0; i < 5; i++) expect((await go(i)).status).toBe(201);
      expect((await go(99)).status).toBe(429);
    });
  });

  describe('M2: upload and download links', () => {
    const stubRepo = { createIntent: async () => ({}) } as never;
    const provider = new S3StorageProvider(stubRepo, { endpoint: 'http://localhost:9000', bucket: 'test-bucket', accessKeyId: 'testkey', secretAccessKey: 'testsecret' });
    const pid = crypto.randomUUID();

    it('the upload link signs the content type and "only if the object does not exist yet", and says which headers to send', async () => {
      const intent = await provider.createUploadIntent({ patientProfileId: pid, filename: 'scan.pdf', mimeType: 'application/pdf', fileSizeBytes: 1000 });
      const url = new URL(intent.uploadSignedUrl);
      const signed = (url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
      expect(signed).toEqual(expect.arrayContaining(['content-type', 'if-none-match']));
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(900);
      expect(intent.uploadHeaders).toEqual({ 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
      expect(intent.storageKey).toMatch(new RegExp(`^documents/${pid}/[0-9a-f-]{36}$`));
    });

    it('the download link pins the validated content type; an unknown type is an attachment', async () => {
      const key = `documents/${pid}/${crypto.randomUUID()}`;
      const pdf = new URL(await provider.getDownloadSignedUrl(key, pid, 'application/pdf'));
      expect(pdf.searchParams.get('response-content-type')).toBe('application/pdf');
      const none = new URL(await provider.getDownloadSignedUrl(key, pid));
      expect(none.searchParams.get('response-content-type')).toBe('application/octet-stream');
      expect(none.searchParams.get('response-content-disposition')).toBe('attachment');
      const html = new URL(await provider.getDownloadSignedUrl(key, pid, 'text/html'));
      expect(html.searchParams.get('response-content-type')).toBe('application/octet-stream');
      expect(Number(pdf.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(900);
    });
  });

  describe('EG-04: the server decides which notice versions exist', () => {
    it('GET /legal/notices lists them with a text hash and language', async () => {
      const res = await request(w.app).get(`${API}/legal/notices`);
      expect(res.status).toBe(200);
      expect(res.body.data.notices).toHaveLength(NOTICE_VERSIONS.length);
      for (const n of res.body.data.notices) expect(n.textSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(res.body.data.notices.map((n: { kind: string }) => n.kind).sort()).toEqual(['AI_READING', 'FAMILY_ACCESS', 'HEALTH_DATA', 'HEALTH_DATA', 'TERMS']);
    });

    it('an unknown terms or health-data version is refused (400 UNKNOWN_NOTICE_VERSION) and nothing is stored', async () => {
      const dev = device();
      const bad = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: A, installId: dev.installId, termsVersion: 'v-from-the-phone' });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('UNKNOWN_NOTICE_VERSION');
      expect(await sys(() => getPrismaClient().otpRequest.count())).toBe(0);

      const s = await signIn(w, A);
      const s03 = await request(w.app).put(`${API}/auth/account`).set(bearer(s.accessToken)).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: 'nope' });
      expect(s03.status).toBe(400);
      expect(s03.body.error.code).toBe('UNKNOWN_NOTICE_VERSION');
      const grant = await request(w.app).post(`${API}/auth/account/consents/health-data`).set(bearer(s.accessToken)).send({ version: 'nope' });
      expect(grant.status).toBe(400);
      expect(await sys(() => getPrismaClient().consentRecord.count({ where: { kind: 'HEALTH_DATA' } }))).toBe(0);
    });

    it('every receipt stores the hash and language of the text it was given for', async () => {
      const s = await signIn(w, A);
      const done = await request(w.app).put(`${API}/auth/account`).set(bearer(s.accessToken)).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: HEALTH });
      expect(done.status).toBe(200);
      const ai = await request(w.app).put(`${API}/auth/account/ai-reading`).set(bearer(s.accessToken)).send({ enabled: true });
      expect(ai.status).toBe(200);
      const rows = await sys(() => getPrismaClient().consentRecord.findMany());
      expect(rows.map((r) => r.kind).sort()).toEqual(['AI_READING', 'HEALTH_DATA', 'TERMS']);
      for (const r of rows) {
        const reg = NOTICE_VERSIONS.find((n) => n.kind === r.kind && n.version === r.version)!;
        expect(r.textSha256).toBe(reg.textSha256);
        expect(r.language).toBe('en');
      }
    });
  });
});
