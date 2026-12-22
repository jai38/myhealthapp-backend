/**
 * T5-01 and T5-02: withdrawing health-data consent, then coming back.
 *
 * "Withdraw and Deactivate" starts a 30-day deletion clock (EG-03). Reactivating the account does not stop the clock and
 * does not ask for consent again: the server lets the phone session read and write health data with the latest consent
 * answer still WITHDRAWN, and 30 days after the withdrawal the purge job deletes the ACTIVE account, files and rows,
 * with no notice. Both tests FAIL on main at 9b671c8.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { PhoneAuthService } from '../../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../../src/modules/phone-auth/whatsapp-sender.js';
import { MemoryStorageProvider } from '../../src/modules/storage/storage-provider.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { asSystem } from '../../src/modules/persistence/patient-context.js';
import { runPurge } from '../../src/modules/account/purge-runner.js';
import { sys, useDb } from '../support/db.js';

const API = '/api/v1';
const DAY = 86_400_000;
const PHONE = '+919876520077';

describe('T5-01/02 consent withdrawal, then Reactivate', () => {
  useDb();
  let app: Express;
  let wa: MemoryWhatsAppSender;
  let storage: MemoryStorageProvider;
  const clock = { now: new Date('2026-12-12T10:00:00.000Z') };
  const dev = { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' as const };
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  let ip = 1;

  beforeEach(() => {
    clock.now = new Date('2026-12-12T10:00:00.000Z');
    wa = new MemoryWhatsAppSender();
    storage = new MemoryStorageProvider();
    const service = new PhoneAuthService({
      store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: wa,
      hmacSecret: env.OTP_HMAC_SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: 100000,
      clock: () => clock.now,
    });
    app = createApp({ phoneAuthService: service, storageProvider: storage, now: () => clock.now });
  });

  async function verify() {
    const r = await request(app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', `10.7.0.${ip++}`).send({ phone: PHONE, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const v = await request(app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(PHONE), device: dev });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    clock.now = new Date(clock.now.getTime() + 200_000);
    return v.body.data;
  }

  /** Sign up, add a medicine, Withdraw and Deactivate, sign in again and tap Reactivate. Returns the new session. */
  async function withdrawnAndBack() {
    const s = await verify();
    expect((await request(app).put(`${API}/auth/account`).set(bearer(s.accessToken)).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' })).status).toBe(200);
    const me = await request(app).get(`${API}/auth/me`).set(bearer(s.accessToken));
    const userId = me.body.data.userId as string;
    expect((await request(app).post(`${API}/courses`).set(bearer(s.accessToken)).send({ kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } })).status).toBe(201);
    clock.now = new Date(clock.now.getTime() + 3_600_000);
    const withdrawnAt = clock.now;
    const w = await request(app).post(`${API}/auth/account/consents/health-data/withdraw`).set(bearer(s.accessToken)).send({});
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    // Two days later the person changes their mind and comes back.
    clock.now = new Date(clock.now.getTime() + 2 * DAY);
    const reply = await verify();
    expect(reply.status).toBe('REACTIVATE_REQUIRED');
    const back = await request(app).post(`${API}/auth/account/reactivate`).send({ actionToken: reply.actionToken });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    return { userId, token: back.body.data.accessToken as string, withdrawnAt };
  }

  it('T5-02 after coming back, health data is not accepted until health-data consent is given again', async () => {
    const { token, userId } = await withdrawnAndBack();
    const latest = await sys(() => getPrismaClient().consentRecord.findFirst({ where: { userId, kind: 'HEALTH_DATA' }, orderBy: { acceptedAt: 'desc' } }));
    expect(latest?.action).toBe('WITHDRAWN');
    // The person has NOT agreed again, so the server must not take new health data.
    const res = await request(app).post(`${API}/courses`).set(bearer(token)).send({ kind: 'medicine', nameAsWritten: 'Testmed B 250 mg', schedule: { asNeeded: true } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CONSENT_REQUIRED');
  });

  it('T5-01 an account that came back and is in use is not deleted by the withdrawal clock', async () => {
    const { token, userId, withdrawnAt } = await withdrawnAndBack();
    // The person keeps using the app for a month.
    // (Health-data routes answer 403 CONSENT_REQUIRED until consent is given again, T5-02; the account route stays open.)
    expect((await request(app).get(`${API}/auth/account`).set(bearer(token))).status).toBe(200);
    const user = await sys(() => getPrismaClient().user.findUniqueOrThrow({ where: { id: userId } }));
    expect(user.accountState).toBe('ACTIVE');
    const out = await runPurge({
      prisma: getPrismaClient(),
      purgeStorage: async () => undefined,
      expireExports: async () => 0,
      deleteObject: async () => undefined,
      now: () => new Date(withdrawnAt.getTime() + 31 * DAY),
      log: () => undefined,
      emit: () => undefined,
    });
    // Either the clock stopped when the account came back, or the account was not allowed back without consent.
    expect(out.purged, 'an ACTIVE account was purged by the consent-withdrawal clock').toBe(0);
    expect(await sys(() => getPrismaClient().user.findUnique({ where: { id: userId } }))).not.toBeNull();
  });

  it('T5-02 after giving consent again, health data is accepted and the account is not purged', async () => {
    const { token, userId, withdrawnAt } = await withdrawnAndBack();
    const grant = await request(app).post(`${API}/auth/account/consents/health-data`).set(bearer(token)).send({ version: '2026-11-health-data-v1' });
    expect(grant.status, JSON.stringify(grant.body)).toBe(200);
    const res = await request(app).post(`${API}/courses`).set(bearer(token)).send({ kind: 'medicine', nameAsWritten: 'Testmed B 250 mg', schedule: { asNeeded: true } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const acct = await request(app).get(`${API}/auth/account`).set(bearer(token));
    expect(acct.body.data.healthDataConsent).toBeTruthy();
    const out = await runPurge({
      prisma: getPrismaClient(), purgeStorage: async () => undefined, expireExports: async () => 0, deleteObject: async () => undefined,
      now: () => new Date(withdrawnAt.getTime() + 31 * DAY), log: () => undefined, emit: () => undefined,
    });
    expect(out.purged).toBe(0);
    expect(await sys(() => getPrismaClient().user.findUnique({ where: { id: userId } }))).not.toBeNull();
  });
});
