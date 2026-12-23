/**
 * One health-data consent at sign-up (notice v2) covers AI reading; AI reading can still be withdrawn on its own.
 * Synthetic numbers and records only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { HEALTH_DATA_CONSENT_VERSION, NOTICE_VERSIONS, publicNotices } from '../src/modules/legal/notices.js';
import type { ReadingService } from '../src/modules/records/reading-service.js';
import { sys, useDb } from './support/db.js';

const API = '/api/v1';
const V1 = '2026-11-health-data-v1';
const PHONE = '+919876500201';

interface World {
  app: Express;
  wa: MemoryWhatsAppSender;
  clock: { now: Date };
}

let service: PhoneAuthService;

function build(): World {
  const wa = new MemoryWhatsAppSender();
  const clock = { now: new Date('2026-12-23T10:00:00.000Z') };
  service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
  });
  return { app: createApp({ phoneAuthService: service, readingProvider: new MockReadingProvider(), readingAutoStart: false }), wa, clock };
}

async function signIn(w: World) {
  const dev = { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' as const };
  const r = await request(w.app).post(`${API}/auth/otp/request`).send({ phone: PHONE, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(PHONE), device: dev });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  const token = v.body.data.accessToken as string;
  const call = (method: 'get' | 'post' | 'put', url: string, body?: object) => {
    const req = request(w.app)[method](`${API}${url}`).set('Authorization', `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
  };
  const me = await call('get', '/auth/me');
  return { call, userId: me.body.data.userId as string, pid: me.body.data.patientProfileId as string };
}

const s03 = (version: string, extra: object = {}) => ({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: version, ...extra });
const rows = (userId: string, kind: 'AI_READING' | 'HEALTH_DATA') =>
  sys(() => getPrismaClient().consentRecord.findMany({ where: { userId, kind }, orderBy: { acceptedAt: 'asc' } }));
const aiOn = (w: World, userId: string, pid: string) => sys(() => (w.app.locals.readingService as ReadingService).aiReadingOn(getPrismaClient(), userId, pid));
const tick = (w: World) => {
  w.clock.now = new Date(w.clock.now.getTime() + 1000);
};

describe('one health-data consent covers AI reading', () => {
  useDb();
  let w: World;
  beforeEach(() => {
    w = build();
  });

  it('v2 is the current health-data notice; the internal flag is not served', () => {
    expect(HEALTH_DATA_CONSENT_VERSION).toBe('2026-12-health-data-v2');
    expect(NOTICE_VERSIONS.filter((n) => n.kind === 'HEALTH_DATA' && n.current).map((n) => n.version)).toEqual([HEALTH_DATA_CONSENT_VERSION]);
    for (const n of publicNotices()) expect(n).not.toHaveProperty('coversAiReading');
  });

  it('S03 with v2 records AI_READING with the same receipt, and reading is on', async () => {
    const a = await signIn(w);
    expect((await a.call('put', '/auth/account', s03(HEALTH_DATA_CONSENT_VERSION))).status).toBe(200);
    const [health] = await rows(a.userId, 'HEALTH_DATA');
    const ai = await rows(a.userId, 'AI_READING');
    expect(ai).toHaveLength(1);
    expect(ai[0]).toMatchObject({ action: 'GRANTED', version: health!.version, textSha256: health!.textSha256, language: 'en', acceptedAt: health!.acceptedAt });
    expect((await a.call('get', '/auth/account')).body.data.aiReading).toMatchObject({ enabled: true });
    expect(await aiOn(w, a.userId, a.pid)).toBe(true);
  });

  it('an older app sending v1 without the AI box gets no AI reading', async () => {
    const a = await signIn(w);
    expect((await a.call('put', '/auth/account', s03(V1))).status).toBe(200);
    expect(await rows(a.userId, 'AI_READING')).toHaveLength(0);
    expect(await aiOn(w, a.userId, a.pid)).toBe(false);
  });

  it('a v1 account that agrees again to v2 gets AI reading', async () => {
    const a = await signIn(w);
    await a.call('put', '/auth/account', s03(V1));
    tick(w);
    expect((await a.call('post', '/auth/account/consents/health-data', { version: HEALTH_DATA_CONSENT_VERSION })).status).toBe(200);
    expect(await aiOn(w, a.userId, a.pid)).toBe(true);
  });

  it('an email sign-up with v2 records the same pair, and can withdraw AI reading', async () => {
    const userId = crypto.randomUUID();
    await sys(() => getPrismaClient().user.create({ data: { id: userId, email: 'asha@seed.ayoreni.test' } }));
    await service.recordEmailSignupConsents(userId, { termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: HEALTH_DATA_CONSENT_VERSION });
    expect((await rows(userId, 'AI_READING')).map((r) => r.action)).toEqual(['GRANTED']);
    tick(w);
    await service.setAiReading(userId, false);
    const ai = await rows(userId, 'AI_READING');
    expect(ai.at(-1)!.action).toBe('WITHDRAWN');
  });

  it('withdrawing AI reading holds: saving S03 again or repeating the same agreement does not switch it back on', async () => {
    const a = await signIn(w);
    await a.call('put', '/auth/account', s03(HEALTH_DATA_CONSENT_VERSION));
    tick(w);
    expect((await a.call('put', '/auth/account/ai-reading', { enabled: false })).body.data.aiReading.enabled).toBe(false);
    tick(w);
    await a.call('put', '/auth/account', s03(HEALTH_DATA_CONSENT_VERSION));
    await a.call('post', '/auth/account/consents/health-data', { version: HEALTH_DATA_CONSENT_VERSION });
    expect(await aiOn(w, a.userId, a.pid)).toBe(false);
    expect((await a.call('get', '/auth/account')).body.data.aiReading.enabled).toBe(false);
    // The health-data consent itself stands.
    expect((await a.call('get', '/auth/account')).body.data.healthDataConsent.version).toBe(HEALTH_DATA_CONSENT_VERSION);
    tick(w);
    await a.call('put', '/auth/account/ai-reading', { enabled: true });
    expect(await aiOn(w, a.userId, a.pid)).toBe(true);
  });

  it('a v2 grant with no AI_READING row reads as on; a withdrawn health grant does not', async () => {
    const a = await signIn(w);
    await a.call('put', '/auth/account', s03(V1));
    const add = (action: 'GRANTED' | 'WITHDRAWN') => {
      tick(w);
      return sys(() => getPrismaClient().consentRecord.create({ data: { userId: a.userId, kind: 'HEALTH_DATA', version: HEALTH_DATA_CONSENT_VERSION, action, acceptedAt: w.clock.now } }));
    };
    await add('GRANTED');
    expect(await aiOn(w, a.userId, a.pid)).toBe(true);
    await add('WITHDRAWN');
    expect(await aiOn(w, a.userId, a.pid)).toBe(false);
  });
});
