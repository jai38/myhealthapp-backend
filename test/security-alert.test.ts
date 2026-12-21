import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env, validateProductionConfig } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { sys, useDb } from './support/db.js';
import { MemoryWhatsAppSender, MetaCloudWhatsAppSender, whatsappSenderFromConfig } from '../src/modules/phone-auth/whatsapp-sender.js';

// WhatsApp security alert: a fixed-text notice when a recovery code is replaced or the number changes. Synthetic numbers only.

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const OLD = '+919876530001';
const NEW = '+919876530002';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

interface World {
  app: Express;
  wa: MemoryWhatsAppSender;
  clock: { now: Date };
}
function build(wa = new MemoryWhatsAppSender()): World {
  const clock = { now: new Date() };
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
  });
  return { app: createApp({ phoneAuthService: service }), wa, clock };
}
let ip = 0;
const freshIp = () => `10.7.0.${(ip++ % 250) + 1}`;
const advance = (w: World, s: number) => (w.clock.now = new Date(w.clock.now.getTime() + s * 1000));
const dev = () => ({ installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' as const });

async function signIn(w: World, phone: string): Promise<string> {
  const d = dev();
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: d.installId, termsVersion: TERMS });
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: d });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data.accessToken;
}
async function currentProof(w: World, token: string, phone: string): Promise<string> {
  const ask = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(bearer(token)).set('X-Forwarded-For', freshIp()).send({ installId: crypto.randomUUID() });
  const v = await request(w.app).post(`${API}/auth/phone-change/current/verify`).set(bearer(token)).send({ requestId: ask.body.data.requestId, code: w.wa.lastCodeFor(phone) });
  expect(v.status).toBe(200);
  advance(w, 31);
  return v.body.data.changeToken;
}
const createCode = (w: World, token: string, changeToken?: string) => request(w.app).post(`${API}/auth/recovery-code`).set(bearer(token)).send(changeToken ? { changeToken } : {});
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('security alert (WhatsApp)', () => {
  useDb();
  let w: World;
  beforeEach(() => {
    w = build();
  });

  it('sends nothing for the first recovery code, and one alert to the number when it is replaced', async () => {
    const token = await signIn(w, OLD);
    expect((await createCode(w, token)).status).toBe(201);
    await settle();
    expect(w.wa.notices).toEqual([]);
    const proof = await currentProof(w, token, OLD);
    expect((await createCode(w, token, proof)).status).toBe(201);
    await settle();
    expect(w.wa.notices).toEqual([{ phoneE164: OLD, kind: 'SECURITY_ALERT' }]);
  });

  it('a refused replacement (no proof) sends no alert', async () => {
    const token = await signIn(w, OLD);
    await createCode(w, token);
    expect((await createCode(w, token)).status).not.toBe(201);
    await settle();
    expect(w.wa.notices).toEqual([]);
  });

  it('a change of number alerts the OLD number only', async () => {
    const token = await signIn(w, OLD);
    const proof = await currentProof(w, token, OLD);
    const ask = await request(w.app).post(`${API}/auth/phone-change/request`).set(bearer(token)).set('X-Forwarded-For', freshIp()).send({ changeToken: proof, newPhone: NEW, installId: crypto.randomUUID() });
    expect(ask.status).toBe(200);
    const done = await request(w.app).post(`${API}/auth/phone-change/confirm`).set(bearer(token)).send({ changeToken: proof, requestId: ask.body.data.requestId, code: w.wa.lastCodeFor(NEW) });
    expect(done.status).toBe(200);
    await settle();
    expect(w.wa.notices).toEqual([{ phoneE164: OLD, kind: 'SECURITY_ALERT' }]);
  });

  it('recovery on a new number alerts the OLD number', async () => {
    const token = await signIn(w, OLD);
    const made = await createCode(w, token);
    await sys(() => getPrismaClient().user.updateMany({ where: { recoveryCodeHmac: { not: null } }, data: { recoveryCodeCreatedAt: new Date(w.clock.now.getTime() - 25 * 3600 * 1000) } }));
    const installId = crypto.randomUUID();
    const s = await request(w.app).post(`${API}/auth/recover/start`).set('X-Forwarded-For', freshIp()).send({ phone: OLD, recoveryCode: made.body.data.recoveryCode, installId });
    expect(s.status).toBe(200);
    const q = await request(w.app).post(`${API}/auth/recover/request`).set('X-Forwarded-For', freshIp()).send({ recoveryToken: s.body.data.recoveryToken, newPhone: NEW, installId });
    expect(q.status).toBe(200);
    const c = await request(w.app).post(`${API}/auth/recover/confirm`).send({ recoveryToken: s.body.data.recoveryToken, requestId: q.body.data.requestId, code: w.wa.lastCodeFor(NEW), device: dev() });
    expect(c.status).toBe(200);
    await settle();
    expect(w.wa.notices).toEqual([{ phoneE164: OLD, kind: 'SECURITY_ALERT' }]);
  });

  it('a failing send never breaks the change', async () => {
    const token = await signIn(w, OLD);
    await createCode(w, token);
    const proof = await currentProof(w, token, OLD);
    w.wa.failNextNotice = true;
    expect((await createCode(w, token, proof)).status).toBe(201);
    await settle();
    expect(w.wa.notices).toEqual([]);
  });

  describe('the Meta sender', () => {
    const calls: Array<{ body: any }> = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      calls.push({ body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    const base = { token: 't', phoneNumberId: '1', templateName: 'code', templateLanguage: 'en', graphApiVersion: 'v23.0', fetchImpl };
    beforeEach(() => (calls.length = 0));

    it('sends the alert template with no variables, and the purge notice keeps its own template', async () => {
      const s = new MetaCloudWhatsAppSender({ ...base, noticeTemplateName: 'purge_notice', securityAlertTemplateName: 'sec_alert' });
      await s.sendNotice(OLD, 'SECURITY_ALERT');
      await s.sendNotice(OLD, 'DEACTIVATION_PURGE');
      expect(calls.map((c) => c.body.template.name)).toEqual(['sec_alert', 'purge_notice']);
      expect(calls[0]!.body.template.components).toBeUndefined();
      expect(JSON.stringify(calls[0]!.body)).not.toContain('parameters');
    });

    it('with no alert template set it makes no call at all (skipped quietly)', async () => {
      const s = new MetaCloudWhatsAppSender({ ...base, noticeTemplateName: 'purge_notice' });
      await expect(s.sendNotice(OLD, 'SECURITY_ALERT')).rejects.toThrow();
      expect(calls).toHaveLength(0);
      const viaConfig = whatsappSenderFromConfig({ WHATSAPP_SENDER: 'meta', META_WHATSAPP_TEMPLATE_LANGUAGE: 'en', META_GRAPH_API_VERSION: 'v23.0', META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: 'sec_alert' });
      expect(viaConfig).toBeInstanceOf(MetaCloudWhatsAppSender);
    });
  });

  describe('validateProductionConfig', () => {
    const meta = {
      PORT: 4000, NODE_ENV: 'production', API_PREFIX: '/api/v1', AUTH_PROVIDER: 'node-internal', JWT_EXPIRES_IN: '15m', CLIENT_URL: 'https://api.example.org', EXTRACTION_MODE: 'inline', AI_EXTRACTION_PROVIDER: 'auto', AI_PROVIDER_APPROVED: false,
      DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
      JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
      OTP_HMAC_SECRET: 'a-very-long-production-otp-secret-with-plenty-of-entropy-32chars',
      WHATSAPP_SENDER: 'meta', META_WHATSAPP_TOKEN: 'x', META_WHATSAPP_PHONE_NUMBER_ID: '1', META_WHATSAPP_TEMPLATE_NAME: 'code', META_APP_SECRET: 's', META_WEBHOOK_VERIFY_TOKEN: 'v',
    } as any;
    const store = { STORAGE_BUCKET: 'bucket-name' };
    it('treats the alert template as optional, but refuses a blank or placeholder value', () => {
      expect(() => validateProductionConfig(meta, store)).not.toThrow();
      expect(() => validateProductionConfig({ ...meta, META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: 'sec_alert' }, store)).not.toThrow();
      expect(() => validateProductionConfig({ ...meta, META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: '  ' }, store)).toThrow(/SECURITY_ALERT_TEMPLATE_NAME/);
      expect(() => validateProductionConfig({ ...meta, META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: 'REPLACE_ME' }, store)).toThrow(/SECURITY_ALERT_TEMPLATE_NAME/);
      expect(() => validateProductionConfig({ ...meta, WHATSAPP_SENDER: 'disabled', META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: 'sec_alert' }, store)).toThrow(/SECURITY_ALERT_TEMPLATE_NAME/);
    });
  });
});
