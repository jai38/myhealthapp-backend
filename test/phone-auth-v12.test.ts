import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env, envSchema, validateProductionConfig } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { sys, useDb } from './support/db.js';
import { MemoryWhatsAppSender, WhatsAppSendError } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MemorySmsSender, ProviderSmsSender, smsCodeText } from '../src/modules/phone-auth/sms-sender.js';
import { parsePhone, parseCountryList } from '../src/modules/phone-auth/phone.js';

// Phone sign-in v1.2 (Plan v2 T3): E.164 numbers, country allow-list, WhatsApp-first SMS backup.
// Synthetic numbers only; no provider is ever called (MemorySmsSender).

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const IN1 = '+919876500001';
const IN2 = '+919876500002';
const IN3 = '+919876500003';
const IN4 = '+919876500004';
const UK = '+447400123456';

/** WhatsApp sender that says at once the number is not on WhatsApp (Meta error 131026). */
class NoWhatsAppSender extends MemoryWhatsAppSender {
  async sendCode(): Promise<never> {
    throw new WhatsAppSendError('UNAVAILABLE');
  }
}

interface World {
  app: Express;
  service: PhoneAuthService;
  wa: MemoryWhatsAppSender;
  sms: MemorySmsSender;
  clock: { now: Date };
}

function build(
  opts: { allowed?: string[]; smsCountries?: string[]; smsDailyCap?: number; wa?: MemoryWhatsAppSender; dailyCap?: number } = {},
): World {
  const wa = opts.wa ?? new MemoryWhatsAppSender();
  const sms = new MemorySmsSender();
  const clock = { now: new Date('2026-12-07T10:00:00.000Z') };
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    smsSender: sms,
    allowedCountries: opts.allowed ?? ['IN', 'GB'],
    smsCountries: opts.smsCountries ?? ['IN'],
    smsDailyCap: opts.smsDailyCap,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: opts.dailyCap ?? 1000,
    clock: () => clock.now,
  });
  return { app: createApp({ phoneAuthService: service }), service, wa, sms, clock };
}

const advance = (w: World, seconds: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + seconds * 1000);
};
const device = (installId: string) => ({ installId, name: 'Test phone', platform: 'android' as const });

function ask(w: World, phone: string, installId: string, channel?: 'WHATSAPP' | 'SMS', ip = '10.0.0.1') {
  return request(w.app)
    .post(`${API}/auth/otp/request`)
    .set('X-Forwarded-For', ip)
    .send({ phone, installId, termsVersion: TERMS, ...(channel ? { channel } : {}) });
}

describe('Phone sign-in v1.2: country, channel and SMS backup', () => {
  useDb();
  let w: World;
  let install: string;
  beforeEach(() => {
    w = build();
    install = crypto.randomUUID();
  });

  describe('numbers: E.164 and the country allow-list', () => {
    it('reads E.164, and the earlier Indian forms, into the same stored E.164 number', async () => {
      for (const phone of [IN1, '+91 98765 00001', '9876500001', '919876500001', '09876500001', '+91-98765-00001']) {
        const r = await ask(w, phone, crypto.randomUUID(), undefined, `10.1.${Math.floor(Math.random() * 200)}.1`);
        expect(r.status, phone).toBe(200);
        advance(w, 600);
      }
      const rows = await sys(() => getPrismaClient().otpRequest.findMany({ select: { phoneE164: true } }));
      expect(new Set(rows.map((r) => r.phoneE164))).toEqual(new Set([IN1]));
    });

    it('accepts a valid UK mobile number only while GB is on the allow-list', async () => {
      expect((await ask(w, UK, install)).status).toBe(200);
      const india = build({ allowed: ['IN'] });
      const r = await ask(india, UK, install);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('COUNTRY_NOT_SUPPORTED');
      expect(india.wa.sent).toHaveLength(0);
    });

    it.each([
      ['too short', '+9198765'],
      ['an Indian number starting with 5', '+915876500001'],
      ['an Indian landline', '+911123456789'],
      ['not a number', 'asha@seed.ayoreni.test'],
      ['letters mixed in', '+91 98765 0000A'],
      ['a UK landline', '+442071838750'],
      ['an invalid UK number', '+4474001'],
    ])('refuses %s with 400 INVALID_PHONE', async (_label, phone) => {
      const r = await ask(build({ allowed: ['IN', 'GB'] }), phone, install);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PHONE');
    });

    it('parsePhone returns the country, and parseCountryList reads config', () => {
      expect(parsePhone(UK, ['GB'])).toEqual({ ok: true, phone: { e164: UK, country: 'GB' } });
      expect(parsePhone('9876500001', ['IN'])).toEqual({ ok: true, phone: { e164: IN1, country: 'IN' } });
      expect(parsePhone(UK, ['IN'])).toEqual({ ok: false, error: 'UNSUPPORTED_COUNTRY' });
      expect(parsePhone(12345, ['IN'])).toEqual({ ok: false, error: 'INVALID_PHONE' });
      expect(parseCountryList(' in, gb ,')).toEqual(['IN', 'GB']);
    });
  });

  describe('channel on request and resend', () => {
    it('defaults to WhatsApp, and answers with the channel and smsAvailable', async () => {
      const r = await ask(w, IN1, install);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ channel: 'WHATSAPP', smsAvailable: true, codeLength: 6, resendAfterSeconds: 30 });
      expect(w.wa.sent).toHaveLength(1);
      expect(w.sms.sent).toHaveLength(0);
    });

    it('refuses a channel other than WHATSAPP or SMS', async () => {
      const r = await ask(w, IN1, install, 'EMAIL' as any);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('sends by SMS after WhatsApp, and the SMS code signs in (the WhatsApp code is cancelled)', async () => {
      const first = await ask(w, IN1, install, 'WHATSAPP');
      const waCode = w.wa.lastCodeFor(IN1)!;
      advance(w, 31);
      const second = await ask(w, IN1, install, 'SMS');
      expect(second.status).toBe(200);
      expect(second.body.data.channel).toBe('SMS');
      expect(w.sms.sent).toHaveLength(1);
      expect(w.sms.sent[0]!.text).toBe(smsCodeText(w.sms.sent[0]!.code));

      const stale = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: first.body.data.requestId, code: waCode, device: device(install) });
      expect(stale.status).toBe(410);
      const ok = await request(w.app)
        .post(`${API}/auth/otp/verify`)
        .send({ requestId: second.body.data.requestId, code: w.sms.lastCodeFor(IN1), device: device(install) });
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).toBe('SIGNED_IN');

      const rows = await sys(() => getPrismaClient().otpRequest.findMany({ orderBy: { createdAt: 'asc' }, select: { channel: true, delivery: true } }));
      expect(rows).toEqual([
        { channel: 'WHATSAPP', delivery: 'SENT' },
        { channel: 'SMS', delivery: 'SENT' },
      ]);
    });

    it('the status call carries channel and smsAvailable', async () => {
      const r = await ask(w, IN1, install);
      const s = await request(w.app).get(`${API}/auth/otp/request/${r.body.data.requestId}`);
      expect(s.body.data).toEqual({ delivery: 'SENT', channel: 'WHATSAPP', smsAvailable: true });
    });

    it('an SMS provider failure leaves the request FAILED (the reply stays 200)', async () => {
      await ask(w, IN1, install);
      advance(w, 31);
      w.sms.failNextSend = true;
      const r = await ask(w, IN1, install, 'SMS');
      expect(r.status).toBe(200);
      const s = await request(w.app).get(`${API}/auth/otp/request/${r.body.data.requestId}`);
      expect(s.body.data.delivery).toBe('FAILED');
    });
  });

  describe('SMS only after WhatsApp was tried', () => {
    it('refuses SMS first: 422 SMS_UNAVAILABLE, nothing sent, nothing counted', async () => {
      const r = await ask(w, IN1, install, 'SMS');
      expect(r.status).toBe(422);
      expect(r.body.error).toMatchObject({ code: 'SMS_UNAVAILABLE', details: { smsAvailable: false } });
      expect(w.sms.sent).toHaveLength(0);
      expect(await sys(() => getPrismaClient().otpRequest.count())).toBe(0);
    });

    it('does not count a WhatsApp attempt from another install or for another number', async () => {
      await ask(w, IN1, crypto.randomUUID());
      advance(w, 31);
      expect((await ask(w, IN1, install, 'SMS')).status).toBe(422);
      expect((await ask(w, IN2, install, 'SMS')).status).toBe(422);
      expect(w.sms.sent).toHaveLength(0);
    });

    it('does not count a WhatsApp attempt from an earlier flow (older than the window)', async () => {
      await ask(w, IN1, install);
      advance(w, 11 * 60);
      expect((await ask(w, IN1, install, 'SMS')).status).toBe(422);
    });

    it('does not count a phone-change WhatsApp code as the sign-in attempt', async () => {
      const store = asSystem(new PrismaPhoneAuthStore(getPrismaClient()));
      const hasher = (await import('../src/modules/phone-auth/keyed-hash.js')).KeyedHasher;
      const h = new hasher(env.OTP_HMAC_SECRET);
      expect(await store.hasWhatsAppAttempt(h.hash('phone', IN1), h.hash('install', install), 'PHONE_CHANGE', new Date(0))).toBe(false);
    });

    it('a number with no WhatsApp gets 422 WHATSAPP_UNAVAILABLE at once, and may then ask for SMS', async () => {
      const x = build({ wa: new NoWhatsAppSender() });
      const first = await ask(x, IN1, install);
      expect(first.status).toBe(422);
      expect(first.body.error).toMatchObject({ code: 'WHATSAPP_UNAVAILABLE', details: { smsAvailable: true } });
      advance(x, 31);
      const sms = await ask(x, IN1, install, 'SMS');
      expect(sms.status).toBe(200);
      expect(sms.body.data.channel).toBe('SMS');
      expect(x.sms.sent).toHaveLength(1);
    });

    it('says smsAvailable false in WHATSAPP_UNAVAILABLE when SMS is off for the country', async () => {
      const x = build({ wa: new NoWhatsAppSender(), smsCountries: [] });
      const first = await ask(x, IN1, install);
      expect(first.body.error.details).toEqual({ smsAvailable: false });
    });

    it('phone-change codes follow the same rule', async () => {
      const signedIn = await ask(w, IN1, install);
      const v = await request(w.app)
        .post(`${API}/auth/otp/verify`)
        .send({ requestId: signedIn.body.data.requestId, code: w.wa.lastCodeFor(IN1), device: device(install) });
      expect(v.status).toBe(200);
      advance(w, 31);
      // P01: a code to the current number first.
      const auth = { Authorization: `Bearer ${v.body.data.accessToken}` };
      const cur = await request(w.app).post(`${API}/auth/phone-change/current/request`).set(auth).send({ installId: install });
      expect(cur.status).toBe(200);
      const proof = await request(w.app)
        .post(`${API}/auth/phone-change/current/verify`)
        .set(auth)
        .send({ requestId: cur.body.data.requestId, code: w.wa.lastCodeFor(IN1) });
      expect(proof.status).toBe(200);
      advance(w, 31);
      const change = (channel: 'WHATSAPP' | 'SMS') =>
        request(w.app)
          .post(`${API}/auth/phone-change/request`)
          .set(auth)
          .send({ changeToken: proof.body.data.changeToken, newPhone: IN2, installId: install, channel });
      const early = await change('SMS');
      expect(early.status).toBe(422);
      expect(early.body.error.code).toBe('SMS_UNAVAILABLE');
      expect((await change('WHATSAPP')).status).toBe(200);
      advance(w, 31);
      const sms = await change('SMS');
      expect(sms.status).toBe(200);
      expect(sms.body.data.channel).toBe('SMS');
    });
  });

  describe('per-country SMS switch (default off)', () => {
    it('is off unless the country is switched on: smsAvailable false and SMS refused after WhatsApp', async () => {
      const off = build({ smsCountries: [] });
      const r = await ask(off, IN1, install);
      expect(r.body.data.smsAvailable).toBe(false);
      advance(off, 31);
      const sms = await ask(off, IN1, install, 'SMS');
      expect(sms.status).toBe(422);
      expect(sms.body.error.code).toBe('SMS_UNAVAILABLE');
      expect(off.sms.sent).toHaveLength(0);
    });

    it('is per country: on for India, off for the UK', async () => {
      const x = build({ smsCountries: ['IN'] });
      expect((await ask(x, IN1, install)).body.data.smsAvailable).toBe(true);
      const uk = await ask(x, UK, install);
      expect(uk.status).toBe(200);
      expect(uk.body.data.smsAvailable).toBe(false);
      advance(x, 31);
      expect((await ask(x, UK, install, 'SMS')).status).toBe(422);
      expect((await ask(x, IN1, install, 'SMS')).status).toBe(200);
    });

    it('is off when no SMS sender is configured, even with the country switched on', async () => {
      const service = new PhoneAuthService({
        store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
        sender: new MemoryWhatsAppSender(),
        smsCountries: ['IN'],
        hmacSecret: env.OTP_HMAC_SECRET,
        jwtSecret: env.JWT_SECRET,
        dailyCap: 10,
      });
      const r = await request(createApp({ phoneAuthService: service })).post(`${API}/auth/otp/request`).send({ phone: IN1, installId: install, termsVersion: TERMS });
      expect(r.body.data.smsAvailable).toBe(false);
    });

    it('the daily SMS cap switches SMS off but leaves WhatsApp working', async () => {
      const x = build({ smsDailyCap: 1 });
      await ask(x, IN1, install);
      advance(x, 31);
      expect((await ask(x, IN1, install, 'SMS')).status).toBe(200);
      // A different number: WhatsApp fine, SMS no longer offered.
      const r = await ask(x, IN2, install);
      expect(r.status).toBe(200);
      expect(r.body.data.smsAvailable).toBe(false);
      advance(x, 31);
      expect((await ask(x, IN2, install, 'SMS')).status).toBe(422);
      expect((await ask(x, IN2, install, 'WHATSAPP', '10.0.0.9')).status).toBe(200);
    });
  });

  describe('limits count across both channels, with stricter SMS limits', () => {
    it('4 codes in 10 minutes across WhatsApp and SMS, then TOO_MANY_CODES on either channel', async () => {
      for (const channel of ['WHATSAPP', 'SMS', 'WHATSAPP', 'SMS'] as const) {
        const r = await ask(w, IN1, install, channel);
        expect(r.status, channel).toBe(200);
        advance(w, 31);
      }
      for (const channel of ['WHATSAPP', 'SMS'] as const) {
        const r = await ask(w, IN1, install, channel);
        expect(r.status).toBe(429);
        expect(r.body.error.details.reason).toBe('TOO_MANY_CODES');
        expect(r.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
        expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      }
    });

    it('the 30 s gap applies across channels', async () => {
      await ask(w, IN1, install);
      const r = await ask(w, IN1, install, 'SMS');
      expect(r.status).toBe(429);
      expect(r.body.error.details.reason).toBe('RESEND_TOO_SOON');
    });

    it('switching channel gives no extra tries: two locked codes lock the number on either channel', async () => {
      const wrong = async (requestId: string) => {
        for (let i = 0; i < 3; i++) await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId, code: '000000', device: device(install) });
      };
      const a = await ask(w, IN1, install, 'WHATSAPP');
      await wrong(a.body.data.requestId);
      advance(w, 31);
      const b = await ask(w, IN1, install, 'SMS');
      await wrong(b.body.data.requestId);
      advance(w, 31);
      for (const channel of ['WHATSAPP', 'SMS'] as const) {
        const r = await ask(w, IN1, install, channel);
        expect(r.status).toBe(429);
        expect(r.body.error.details.reason).toBe('NUMBER_LOCKED');
      }
    });

    it('SMS has its own, stricter number limit: a third SMS in 10 minutes waits while WhatsApp still works', async () => {
      await ask(w, IN1, install);
      advance(w, 31);
      expect((await ask(w, IN1, install, 'SMS')).status).toBe(200);
      advance(w, 31);
      expect((await ask(w, IN1, install, 'SMS')).status).toBe(200);
      advance(w, 31);
      const third = await ask(w, IN1, install, 'SMS');
      expect(third.status).toBe(429);
      expect(third.body.error.details.reason).toBe('TOO_MANY_SMS');
      expect(third.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
      expect(w.sms.sent).toHaveLength(2);
      // Only 3 codes so far in the window, so a WhatsApp code is still allowed.
      expect((await ask(w, IN1, install, 'WHATSAPP')).status).toBe(200);
    });

    it('SMS per install: 3 an hour across numbers', async () => {
      for (const n of [IN1, IN2, IN3]) {
        await ask(w, n, install);
        advance(w, 31);
        expect((await ask(w, n, install, 'SMS')).status, n).toBe(200);
      }
      await ask(w, IN4, install);
      advance(w, 31);
      const r = await ask(w, IN4, install, 'SMS');
      expect(r.status).toBe(429);
      expect(r.body.error.details.reason).toBe('TOO_MANY_SMS');
      // T1-06: the real wait, until the oldest of the three counted SMS is an hour old (it was sent 93 s ago).
      expect(r.body.error.details.retryAfterSeconds).toBe(3507);
    });

    it('SMS per IP: 6 an hour across installs', async () => {
      const numbers = [IN1, IN2, IN3, IN4, '+919876500005', '+919876500006', '+919876500007'];
      let last;
      for (const n of numbers) {
        const inst = crypto.randomUUID();
        await ask(w, n, inst, undefined, '10.9.9.9');
        advance(w, 31);
        last = await ask(w, n, inst, 'SMS', '10.9.9.9');
        if (last.status !== 200) break;
      }
      expect(last!.status).toBe(429);
      expect(last!.body.error.details.reason).toBe('TOO_MANY_SMS');
      expect(w.sms.sent).toHaveLength(6);
    });

    it('the service-wide daily cap counts both channels', async () => {
      const x = build({ dailyCap: 2 });
      await ask(x, IN1, install);
      advance(x, 31);
      await ask(x, IN1, install, 'SMS');
      const r = await ask(x, IN2, install);
      expect(r.status).toBe(429);
      expect(r.body.error.details.reason).toBe('DAILY_LIMIT');
    });
  });

  describe('no numbers or codes in logs or audit records', () => {
    const lines: string[] = [];
    let spies: Array<{ mockRestore: () => void }> = [];
    beforeEach(() => {
      lines.length = 0;
      const capture = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      spies = [
        vi.spyOn(console, 'log').mockImplementation(capture),
        vi.spyOn(console, 'info').mockImplementation(capture),
        vi.spyOn(console, 'warn').mockImplementation(capture),
        vi.spyOn(console, 'error').mockImplementation(capture),
        vi.spyOn(process.stdout, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
        vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
      ];
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    it('across WhatsApp, SMS, failures and refusals', async () => {
      await ask(w, IN1, install);
      advance(w, 31);
      w.sms.failNextSend = true;
      await ask(w, IN1, install, 'SMS');
      advance(w, 31);
      await ask(w, IN1, install, 'SMS');
      await ask(w, UK, install, 'SMS');
      await ask(w, '+9198', install);
      const code = w.sms.lastCodeFor(IN1)!;
      const v = await request(w.app).post(`${API}/auth/otp/verify`).send({
        requestId: (await sys(() => getPrismaClient().otpRequest.findFirst({ orderBy: { createdAt: 'desc' } })))!.id,
        code,
        device: device(install),
      });
      expect(v.status).toBe(200);

      const text = lines.join('\n');
      for (const p of [IN1, '9876500001', '98765 00001', UK, '7400123456', code]) expect(text).not.toContain(p);
      for (const e of await sys(() => getPrismaClient().auditEvent.findMany())) {
        expect(JSON.stringify(e)).not.toMatch(/9876500001|7400123456/);
        expect(JSON.stringify(e)).not.toContain(code);
      }
    });
  });

  describe('the provider adapter skeleton', () => {
    it('fails closed with no network call and no number or code in its error', async () => {
      const fetchImpl = vi.fn();
      const sender = new ProviderSmsSender({ provider: 'example', senderId: 'AYORNI', apiKey: 'k', apiSecret: 's', fetchImpl: fetchImpl as any });
      const err = await sender.sendCode(IN1, '123456').catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String(err.message)).not.toMatch(/9876500001|123456/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe('phone sign-in v1.2 settings', () => {
  const parse = (extra: Record<string, string>) => envSchema.safeParse({ ...process.env, ...extra });
  it('defaults to India only, with SMS off everywhere', () => {
    const cfg = parse({ OTP_ALLOWED_COUNTRIES: '', SMS_ENABLED_COUNTRIES: '' });
    expect(cfg.success).toBe(true);
    const dflt = envSchema.parse({ ...process.env, OTP_ALLOWED_COUNTRIES: undefined, SMS_ENABLED_COUNTRIES: undefined });
    expect([dflt.OTP_ALLOWED_COUNTRIES, dflt.SMS_ENABLED_COUNTRIES]).toEqual(['IN', '']);
  });
  it('refuses a malformed list, and SMS for a country that cannot sign in', () => {
    expect(parse({ OTP_ALLOWED_COUNTRIES: 'India' }).success).toBe(false);
    expect(parse({ OTP_ALLOWED_COUNTRIES: 'IN', SMS_ENABLED_COUNTRIES: 'GB' }).success).toBe(false);
    expect(parse({ OTP_ALLOWED_COUNTRIES: 'IN,GB', SMS_ENABLED_COUNTRIES: 'gb' }).success).toBe(true);
  });
});

describe('validateProductionConfig and phone sign-in v1.2', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
    AUTH_PROVIDER: 'node-internal',
    JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
    EXTRACTION_MODE: 'inline',
    AI_EXTRACTION_PROVIDER: 'auto',
    AI_PROVIDER_APPROVED: false,
    WHATSAPP_SENDER: 'meta',
    META_WHATSAPP_TOKEN: 'token',
    META_WHATSAPP_PHONE_NUMBER_ID: '111',
    META_WHATSAPP_TEMPLATE_NAME: 'ayoreni_code',
    META_APP_SECRET: 'app-secret',
    META_WEBHOOK_VERIFY_TOKEN: 'verify',
    OTP_HMAC_SECRET: 'another-long-random-secret-for-keyed-hashes-32+',
    OTP_ALLOWED_COUNTRIES: 'IN,GB',
  } as any;
  const storage = { STORAGE_BUCKET: 'bucket-name' };
  const smsOn = {
    SMS_ENABLED_COUNTRIES: 'IN',
    SMS_PROVIDER: 'example-provider',
    SMS_SENDER_ID: 'AYORNI',
    SMS_DLT_ENTITY_ID: '1101000000000000001',
    SMS_DLT_TEMPLATE_ID: '1107000000000000001',
    SMS_PROVIDER_API_KEY: 'key',
    SMS_PROVIDER_API_SECRET: 'secret',
  };

  it('accepts SMS off (the default), and SMS on with its provider settings', () => {
    expect(() => validateProductionConfig(base, storage)).not.toThrow();
    expect(() => validateProductionConfig({ ...base, SMS_PROVIDER: 'disabled', SMS_ENABLED_COUNTRIES: '' }, storage)).not.toThrow();
    expect(() => validateProductionConfig({ ...base, ...smsOn }, storage)).not.toThrow();
    // A non-Indian country needs no DLT ids.
    const { SMS_DLT_ENTITY_ID, SMS_DLT_TEMPLATE_ID, ...noDlt } = smsOn;
    expect(() => validateProductionConfig({ ...base, ...noDlt, SMS_ENABLED_COUNTRIES: 'GB' }, storage)).not.toThrow();
  });

  it.each([
    ['the memory (fake) SMS provider', { SMS_PROVIDER: 'memory' }, /SMS_PROVIDER cannot be "memory"/],
    ['the memory SMS provider even with SMS off', { SMS_PROVIDER: 'memory', SMS_ENABLED_COUNTRIES: '' }, /SMS_PROVIDER cannot be "memory"/],
    ['SMS on with the provider disabled', { ...smsOn, SMS_PROVIDER: 'disabled' }, /SMS_PROVIDER is "disabled"/],
    ['SMS on without the provider key', { ...smsOn, SMS_PROVIDER_API_KEY: '' }, /SMS_PROVIDER_API_KEY/],
    ['SMS on without the provider secret', { ...smsOn, SMS_PROVIDER_API_SECRET: undefined }, /SMS_PROVIDER_API_SECRET/],
    ['SMS on with a placeholder key', { ...smsOn, SMS_PROVIDER_API_KEY: 'REPLACE_ME' }, /SMS_PROVIDER_API_KEY/],
    ['SMS on without a sender id', { ...smsOn, SMS_SENDER_ID: '' }, /SMS_SENDER_ID/],
    ['SMS for India without the DLT entity id', { ...smsOn, SMS_DLT_ENTITY_ID: '' }, /SMS_DLT_ENTITY_ID/],
    ['SMS for India without the DLT template id', { ...smsOn, SMS_DLT_TEMPLATE_ID: undefined }, /SMS_DLT_TEMPLATE_ID/],
    ['SMS on for a country that cannot sign in', { ...smsOn, SMS_ENABLED_COUNTRIES: 'FR' }, /OTP_ALLOWED_COUNTRIES/],
    ['SMS on while WhatsApp is disabled', { ...smsOn, WHATSAPP_SENDER: 'disabled' }, /needs WHATSAPP_SENDER/],
    ['a fixed code (still refused)', { ...smsOn, OTP_FIXED_CODE: '123456' }, /OTP_FIXED_CODE/],
    ['test numbers (still refused)', { ...smsOn, OTP_TEST_NUMBERS: '+919876500001' }, /OTP_TEST_NUMBERS/],
    ['the memory WhatsApp sender (still refused)', { ...smsOn, WHATSAPP_SENDER: 'memory' }, /WHATSAPP_SENDER/],
  ])('refuses %s', (_label, change, message) => {
    expect(() => validateProductionConfig({ ...base, ...change }, storage)).toThrow(message);
  });

  it('never prints a secret value when it refuses', () => {
    try {
      validateProductionConfig({ ...base, ...smsOn, SMS_PROVIDER_API_SECRET: '', SMS_PROVIDER_API_KEY: 'super-secret-key-value' }, storage);
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('super-secret-key-value');
    }
  });
});
