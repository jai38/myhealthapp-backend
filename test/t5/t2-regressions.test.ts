/**
 * T2 regressions (T2-01, T2-03, T2-04, T2-08): each reproduces the tester's path and asserts the fixed behaviour.
 * Synthetic numbers, memory WhatsApp sender.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { PhoneAuthService } from '../../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { asSystem } from '../../src/modules/persistence/patient-context.js';
import { MemoryWhatsAppSender } from '../../src/modules/phone-auth/whatsapp-sender.js';
import { NotificationService } from '../../src/modules/notifications/service.js';
import { trailingDataError } from '../../src/modules/storage/file-parser-validator.js';
import { sys, useDb } from '../support/db.js';

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const HEALTH = '2026-11-health-data-v1';
const VICTIM = '+919876511101';
const THIEF = '+919876511102';

interface World { app: Express; service: PhoneAuthService; wa: MemoryWhatsAppSender; clock: { now: Date }; alerts: string[] }
function build(): World {
  const wa = new MemoryWhatsAppSender();
  const clock = { now: new Date() }; // real time: accounts are stamped by the database, so a fixed date goes stale
  const alerts: string[] = [];
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
    onAccountEvent: (e) => new NotificationService(getPrismaClient()).onAccountEvent(e),
  });
  return { app: createApp({ phoneAuthService: service }), service, wa, clock, alerts };
}
let ipCounter = 0;
const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const advance = (w: World, s: number) => { w.clock.now = new Date(w.clock.now.getTime() + s * 1000); };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const device = (installId: string = crypto.randomUUID()) => ({ installId, name: 'Test phone', platform: 'android' as const });
const ask = (w: World, phone: string, installId = crypto.randomUUID(), ip = freshIp()) =>
  request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', ip).send({ phone, installId, termsVersion: TERMS });
async function signIn(w: World, phone: string, dev = device()) {
  const r = await ask(w, phone, dev.installId);
  expect(r.status).toBe(200);
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: dev });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data as { accessToken: string; refreshToken: string; deviceId: string };
}
async function completeS03(w: World, token: string) {
  const r = await request(w.app).put(`${API}/auth/account`).set(bearer(token)).send({ fullName: 'Asha Test', dateOfBirth: '1990-01-01', gender: 'OTHER', healthDataConsentVersion: HEALTH });
  expect(r.status).toBe(200);
}

describe('T2 regressions', () => {
  useDb();
  let w: World;
  beforeEach(() => { w = build(); });

  it('T2-01: a recovery code made from a (stolen) session cannot start a recovery for 24 hours, and the owner is alerted', async () => {
    const owner = await signIn(w, VICTIM);
    await completeS03(w, owner.accessToken);
    // The database stamps createdAt with the real time; put it on the test's clock, or the age depends on today's date.
    await sys(() => getPrismaClient().user.updateMany({ where: { phoneE164: VICTIM }, data: { createdAt: w.clock.now } }));
    advance(w, 3600 * 24); // the account is not brand new: the onboarding exemption does not apply
    const stolen = owner.accessToken;
    const fresh = await signIn(w, VICTIM); // keep a valid session after the day passes
    const made = await request(w.app).post(`${API}/auth/recovery-code`).set(bearer(fresh.accessToken)).send({});
    expect(made.status).toBe(201);
    const code = made.body.data.recoveryCode as string;
    expect(stolen).toBeTruthy();
    // The owner hears of it: a bell item (first code is alerted like a replacement).
    const bell = await sys(() => getPrismaClient().notification.count({ where: { type: 'recovery_code_changed' } }));
    expect(bell).toBe(1);

    const install = crypto.randomUUID();
    const start = await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: VICTIM, recoveryCode: code, installId: install });
    expect(start.status).toBe(400); // answers like a wrong code
    expect(start.body.error.code).toBe('RECOVERY_NO_MATCH');
    const user = await sys(() => getPrismaClient().user.findFirst({ where: { phoneE164: VICTIM } }));
    expect(user).not.toBeNull();

    // After 24 hours the code is proof (the owner has had a day to see the alert).
    advance(w, 25 * 3600);
    const later = await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: VICTIM, recoveryCode: code, installId: install });
    expect(later.status).toBe(200);
  });

  async function webDeletion(phone: string) {
    const W = `${API}/public/account-deletion`;
    const c = await request(w.app).post(`${W}/code`).set('X-Forwarded-For', freshIp()).send({ phone, installId: crypto.randomUUID() });
    expect(c.status).toBe(200);
    const v = await request(w.app).post(`${W}/verify`).send({ requestId: c.body.data.requestId, code: w.wa.lastCodeFor(phone) });
    expect(v.status).toBe(200);
    return { W, token: v.body.data.deletionToken as string };
  }

  it('T2-03: web deletion of a DEACTIVATED account puts it up for deletion, and the token is single-use', async () => {
    const owner = await signIn(w, VICTIM);
    await completeS03(w, owner.accessToken);
    expect((await request(w.app).post(`${API}/account/deactivate`).set(bearer(owner.accessToken)).send({})).status).toBe(200);
    advance(w, 60);
    const { W, token } = await webDeletion(VICTIM);
    const d = await request(w.app).post(`${W}/request`).set(bearer(token)).send();
    expect(d.status).toBe(200);
    expect(d.body.data.requested).toBe(true);
    const user = await sys(() => getPrismaClient().user.findFirst({ where: { phoneE164: VICTIM } }));
    expect(user!.accountState).toBe('PENDING_DELETION');
    expect(user!.purgeAfter).not.toBeNull();
    expect(Date.parse(d.body.data.purgeAfter)).toBe(user!.purgeAfter!.getTime());
    const again = await request(w.app).post(`${W}/request`).set(bearer(token)).send();
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  it('T2-08: a PDF or PNG with data after its end is refused; clean ones and PDFs with trailing whitespace pass', () => {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    expect(trailingDataError(pdf, 'application/pdf')).toBeNull();
    expect(trailingDataError(Buffer.concat([pdf, Buffer.from('\r\n\0\0')]), 'application/pdf')).toBeNull();
    expect(trailingDataError(Buffer.concat([pdf, Buffer.from('<script>alert(1)</script>')]), 'application/pdf')).not.toBeNull();
    const chunk = (type: string, data = Buffer.alloc(0)) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
    };
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), chunk('IDAT', Buffer.alloc(4)), chunk('IEND')]);
    expect(trailingDataError(png, 'image/png')).toBeNull();
    expect(trailingDataError(Buffer.concat([png, Buffer.from('<html>PK\x03\x04')]), 'image/png')).not.toBeNull();
  });
});
