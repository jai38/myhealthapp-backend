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
import { useDb, sys } from './support/db.js';

// EG-11: account deletion from the website. Synthetic numbers only.
const API = '/api/v1';
const BASE = `${API}/public/account-deletion`;
const SITE = 'https://ayoreni.com';
const KNOWN = '+919876510001';
const UNKNOWN = '+919876510002';
const TERMS = '2026-11-terms-privacy-v1';

describe('web account deletion (EG-11)', () => {
  useDb();
  let app: Express;
  let wa: MemoryWhatsAppSender;
  let clock: { now: Date };
  let service: PhoneAuthService;

  beforeEach(() => {
    wa = new MemoryWhatsAppSender();
    clock = { now: new Date() };
    service = new PhoneAuthService({
      store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: wa,
      allowedCountries: ['IN'],
      hmacSecret: env.OTP_HMAC_SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: 1000,
      clock: () => clock.now,
    });
    app = createApp({ phoneAuthService: service });
  });
  const advance = (s: number) => (clock.now = new Date(clock.now.getTime() + s * 1000));
  const ask = (phone: string, installId = crypto.randomUUID(), ip = '10.2.0.1') =>
    request(app).post(`${BASE}/code`).set('Origin', SITE).set('X-Forwarded-For', ip).send({ phone, installId });
  const verify = (requestId: string, code: string) => request(app).post(`${BASE}/verify`).set('Origin', SITE).send({ requestId, code });

  /** A real account on KNOWN, made through the normal sign-in. */
  async function signUp(phone: string): Promise<{ userId: string; access: string }> {
    const r = await request(app).post(`${API}/auth/otp/request`).send({ phone, installId: crypto.randomUUID(), termsVersion: TERMS });
    expect(r.status).toBe(200);
    const v = await request(app)
      .post(`${API}/auth/otp/verify`)
      .send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(phone), device: { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' } });
    expect(v.status).toBe(200);
    const row = await sys(() => getPrismaClient().user.findFirst({ where: { phoneE164: phone } }));
    advance(700);
    return { userId: row!.id, access: v.body.data.accessToken };
  }

  async function tokenFor(phone: string): Promise<string> {
    const r = await ask(phone);
    expect(r.status).toBe(200);
    const v = await verify(r.body.data.requestId, wa.lastCodeFor(phone)!);
    expect(v.status).toBe(200);
    return v.body.data.deletionToken;
  }

  it('deletes through the same lifecycle: PENDING_DELETION with a 30-day wait', async () => {
    const { userId } = await signUp(KNOWN);
    const token = await tokenFor(KNOWN);
    const res = await request(app).post(`${BASE}/request`).set('Origin', SITE).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ requested: true, waitingDays: 30 });
    const user = await sys(() => getPrismaClient().user.findUnique({ where: { id: userId } }));
    expect(user?.accountState).toBe('PENDING_DELETION');
    expect(user?.purgeAfter?.toISOString()).toBe(res.body.data.purgeAfter);
    const audit = await sys(() => getPrismaClient().auditEvent.findMany({ where: { userId, action: 'ACCOUNT_DELETION_REQUESTED_WEB' } }));
    expect(audit).toHaveLength(1);
  });

  it('an unknown number gets the same answers at every step, and nothing is created', async () => {
    const before = await sys(() => getPrismaClient().user.count());
    await signUp(KNOWN);
    const a = await ask(KNOWN);
    advance(40);
    const b = await ask(UNKNOWN);
    expect(b.status).toBe(a.status);
    expect(Object.keys(b.body.data).sort()).toEqual(Object.keys(a.body.data).sort());
    const tokenKnownShape = await tokenFor(KNOWN).catch(() => null);
    void tokenKnownShape;
    advance(700);
    const token = await tokenFor(UNKNOWN);
    const res = await request(app).post(`${BASE}/request`).set('Origin', SITE).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['purgeAfter', 'requested', 'waitingDays']);
    expect(res.body.data.requested).toBe(true);
    expect(await sys(() => getPrismaClient().user.count())).toBe(before + 1);
  });

  it('the token cannot reach health-data or account routes, and a signed-in token is no deletion token', async () => {
    const { access } = await signUp(KNOWN);
    const token = await tokenFor(KNOWN);
    for (const path of ['/records', '/account/pauses', '/today', '/auth/account', '/notifications', '/measurements', '/conditions']) {
      const r = await request(app).get(`${API}${path}`).set('Authorization', `Bearer ${token}`);
      expect([path, r.status, JSON.stringify(r.body)]).toEqual([path, 401, r.body ? JSON.stringify(r.body) : '']);
    }
    const noDelete = await request(app).post(`${API}/account/deletion`).set('Authorization', `Bearer ${token}`);
    expect(noDelete.status).toBe(401);
    // A normal session token does not start web deletion either.
    const wrong = await request(app).post(`${BASE}/request`).set('Authorization', `Bearer ${access}`);
    expect(wrong.status).toBe(401);
    const none = await request(app).post(`${BASE}/request`);
    expect(none.status).toBe(401);
    const user = await sys(() => getPrismaClient().user.findFirst({ where: { phoneE164: KNOWN } }));
    expect(user?.accountState).toBe('ACTIVE');
  });

  it('a sign-in code is no web-deletion code, and the code works once', async () => {
    const r = await request(app).post(`${API}/auth/otp/request`).send({ phone: KNOWN, installId: crypto.randomUUID(), termsVersion: TERMS });
    const wrong = await verify(r.body.data.requestId, wa.lastCodeFor(KNOWN)!);
    expect(wrong.status).toBe(410);
    advance(700);
    const q = await ask(KNOWN);
    const code = wa.lastCodeFor(KNOWN)!;
    expect((await verify(q.body.data.requestId, code)).status).toBe(200);
    expect((await verify(q.body.data.requestId, code)).status).toBe(410);
  });

  it('keeps the code limits: resend gap, per-IP hourly cap, three tries per code, and a bad token or body', async () => {
    const first = await ask(KNOWN);
    expect(first.status).toBe(200);
    const again = await ask(KNOWN);
    expect(again.status).toBe(429);
    expect(again.body.error.details.reason).toBe('RESEND_TOO_SOON');

    const q = first.body.data.requestId;
    const bad = '000000' === wa.lastCodeFor(KNOWN) ? '111111' : '000000';
    expect((await verify(q, bad)).body.error.details.attemptsLeft).toBe(2);
    expect((await verify(q, bad)).body.error.details.attemptsLeft).toBe(1);
    expect((await verify(q, bad)).status).toBe(429);
    expect((await verify(q, wa.lastCodeFor(KNOWN)!)).status).toBe(429);

    // One IP asking for many different numbers hits the hourly IP cap.
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      advance(31);
      const r = await ask(`+9198765200${String(10 + i).padStart(2, '0')}`, crypto.randomUUID(), '10.9.9.9');
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);

    expect((await ask('not a number')).status).toBe(400);
    expect((await request(app).post(`${BASE}/request`).set('Authorization', 'Bearer garbage')).status).toBe(401);
    expect((await request(app).post(`${BASE}/code`).send({ phone: KNOWN, installId: crypto.randomUUID(), extra: 1 })).status).toBe(400);
  });

  it('an expired deletion token is refused', async () => {
    const token = await tokenFor(KNOWN);
    advance(11 * 60);
    const res = await request(app).post(`${BASE}/request`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
  });

  describe('CORS', () => {
    it('answers the website origins only', async () => {
      for (const origin of ['https://ayoreni.com', 'https://www.ayoreni.com']) {
        const pre = await request(app).options(`${BASE}/code`).set('Origin', origin).set('Access-Control-Request-Method', 'POST');
        expect(pre.headers['access-control-allow-origin']).toBe(origin);
        expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
      }
      for (const origin of ['https://evil.example', 'http://ayoreni.com', 'https://ayoreni.com.evil.example', 'https://sub.ayoreni.com']) {
        const pre = await request(app).options(`${BASE}/code`).set('Origin', origin).set('Access-Control-Request-Method', 'POST');
        expect(pre.headers['access-control-allow-origin']).toBeUndefined();
        const post = await ask(UNKNOWN).set('Origin', origin);
        expect(post.headers['access-control-allow-origin']).toBeUndefined();
      }
    });

    it('allows the Authorization header in the preflight of the final step, for the website only', async () => {
      const preflight = (origin: string) =>
        request(app)
          .options(`${BASE}/request`)
          .set('Origin', origin)
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'authorization,content-type');
      const ok = await preflight(SITE);
      expect(ok.status).toBe(204);
      expect(ok.headers['access-control-allow-origin']).toBe(SITE);
      const allowedHeaders = String(ok.headers['access-control-allow-headers']).toLowerCase().split(',').map((h) => h.trim());
      expect(allowedHeaders).toEqual(expect.arrayContaining(['authorization', 'content-type']));
      for (const origin of ['https://evil.example', 'http://ayoreni.com', 'https://jai38.github.io']) {
        expect((await preflight(origin)).headers['access-control-allow-origin']).toBeUndefined();
      }
    });

    it('allows a configured dev origin and nothing else', async () => {
      const dev = createApp({ phoneAuthService: service });
      void dev;
      const { createWebDeletionRouter } = await import('../src/modules/phone-auth/web-deletion-routes.js');
      const express = (await import('express')).default;
      const a = express().use('/x', createWebDeletionRouter(service, { devOrigin: 'https://dev.ayoreni.example' }));
      const ok = await request(a).options('/x/code').set('Origin', 'https://dev.ayoreni.example').set('Access-Control-Request-Method', 'POST');
      expect(ok.headers['access-control-allow-origin']).toBe('https://dev.ayoreni.example');
      const no = await request(a).options('/x/code').set('Origin', 'https://other.example').set('Access-Control-Request-Method', 'POST');
      expect(no.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('does not widen the app-wide CORS', async () => {
      const r = await request(app).get('/healthz').set('Origin', SITE);
      expect(r.headers['access-control-allow-origin']).not.toBe(SITE);
    });
  });
});
