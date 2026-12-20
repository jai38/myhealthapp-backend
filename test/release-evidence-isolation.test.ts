/**
 * Release-review evidence for account and file isolation (S05) and transport and link lifetimes (N02).
 * Each test fills a case the older suites did not name. Synthetic data only ("Asha Test", "Testmed A 500 mg").
 *
 *  - an export's download link is entitled on every call: it needs a live session, an active account and the
 *    patient's access, it is fresh on every call, it never appears in a list reply, and it ends in 900 s;
 *  - a signed-out or revoked phone's access token stops working on data routes, not only on /auth/me;
 *  - every signed-link call in src is measured: its lifetime is a number of 900 seconds or less;
 *  - the page and export links are 900 s or less on a real S3 signer;
 *  - the API sends the strict-transport header, so a plain-http hop is refused by any client that honours it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { MemoryExportStore, S3ExportStore, EXPORT_URL_SECONDS } from '../src/modules/account/export/export-store.js';
import type { ExportService } from '../src/modules/account/export/service.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { createPatient, setAccessRevoked, sys, useDb } from './support/db.js';
import { API, seedPatientA, buildWorld, type World, type PatientAResources } from './invariants/helpers.js';

useDb();

// ------------------------------------------------------------------------------------------------ export link entitlement

describe('S05: an export download link is entitled on every call', () => {
  let app: Express;
  let exports: MemoryExportStore;
  let service: ExportService;
  let A: Awaited<ReturnType<typeof createPatient>>;
  let B: Awaited<ReturnType<typeof createPatient>>;
  let exportId: string;

  const get = (token: string | null, url: string) => {
    const r = request(app).get(`${API}${url}`);
    return token ? r.set('Authorization', token) : r;
  };

  beforeEach(async () => {
    A = await createPatient();
    B = await createPatient({ fullName: 'Ravi Test' });
    exports = new MemoryExportStore();
    app = createApp({ storageProvider: new MemoryStorageProvider(), readingProvider: new MockReadingProvider(), exportStore: exports });
    service = app.locals.exportService as ExportService;
    const r = await request(app).post(`${API}/account/exports`).set('Authorization', A.token).send({ includeGenetic: false });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await service.whenIdle();
    exportId = r.body.data.id;
    expect((await get(A.token, `/account/exports/${exportId}/download-url`)).status).toBe(200);
  });

  it('needs a session: no token and a forged token are 401', async () => {
    expect((await get(null, `/account/exports/${exportId}/download-url`)).status).toBe(401);
    expect((await get('Bearer forged.token.value', `/account/exports/${exportId}/download-url`)).status).toBe(401);
  });

  it('is a new link on every call, and the status reply never carries a link', async () => {
    const one = await get(A.token, `/account/exports/${exportId}/download-url`);
    const two = await get(A.token, `/account/exports/${exportId}/download-url`);
    expect(one.body.data.url).not.toBe(two.body.data.url);
    expect(new URL(one.body.data.url).searchParams.get('token')).not.toBe(new URL(two.body.data.url).searchParams.get('token'));
    const latest = await get(A.token, '/account/exports/latest');
    expect(latest.status).toBe(200);
    expect(JSON.stringify(latest.body)).not.toMatch(/https?:\/\/|token=|X-Amz|url/i);
  });

  it('is refused once the patient access is revoked: 404 for the owner, the same as for a stranger', async () => {
    await setAccessRevoked(A, true);
    for (const url of [`/account/exports/${exportId}/download-url`, '/account/exports/latest', '/account/export/estimate']) {
      expect((await get(A.token, url)).status, url).toBe(404);
    }
    const post = await request(app).post(`${API}/account/exports`).set('Authorization', A.token).send({ includeGenetic: false });
    expect(post.status).toBe(404);
    await setAccessRevoked(A, false);
    expect((await get(A.token, `/account/exports/${exportId}/download-url`)).status).toBe(200);
  });

  it.each(['DEACTIVATED', 'PENDING_DELETION'] as const)('is refused for a %s account: 401 ACCOUNT_INACTIVE, no link made', async (state) => {
    await sys(() => getPrismaClient().user.update({ where: { id: A.userId }, data: { accountState: state } }));
    const before = await sys(() => getPrismaClient().auditEvent.count({ where: { userId: A.userId, action: 'DATA_EXPORT_DOWNLOADED' } }));
    for (const url of [`/account/exports/${exportId}/download-url`, '/account/exports/latest', '/account/export/estimate']) {
      const r = await get(A.token, url);
      expect(r.status, url).toBe(401);
      expect(r.body.error.code, url).toBe('ACCOUNT_INACTIVE');
    }
    const after = await sys(() => getPrismaClient().auditEvent.count({ where: { userId: A.userId, action: 'DATA_EXPORT_DOWNLOADED' } }));
    expect(after).toBe(before);
  });

  it("another patient's token never gets a link for this export", async () => {
    const r = await get(B.token, `/account/exports/${exportId}/download-url`);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain(exportId);
    expect(JSON.stringify(r.body)).not.toContain(A.patientProfileId);
  });

  it('a link lasts its 900 s only: the signed lifetime is the constant, never the 7-day file life', async () => {
    const u = await get(A.token, `/account/exports/${exportId}/download-url`);
    expect(EXPORT_URL_SECONDS).toBeLessThanOrEqual(900);
    expect(u.body.data.expiresInSeconds).toBeLessThanOrEqual(900);
    expect(Number(new URL(u.body.data.url).searchParams.get('expires'))).toBeLessThanOrEqual(900);
  });
});

// -------------------------------------------------------------------------------------- signed-out and revoked phones

interface Ctx {
  app: Express;
  wa: MemoryWhatsAppSender;
  clock: { now: Date };
}

function buildPhoneApp(): Ctx {
  const clock = { now: new Date('2026-12-12T10:00:00.000Z') };
  const wa = new MemoryWhatsAppSender();
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
  });
  const app = createApp({
    phoneAuthService: service,
    storageProvider: new MemoryStorageProvider(),
    readingProvider: new MockReadingProvider(),
    exportStore: new MemoryExportStore(),
    now: () => clock.now,
  });
  return { app, wa, clock };
}

let ipCounter = 0;
const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const CONSENT = '2026-11-health-data-v1';

async function signIn(c: Ctx, phone: string, name: string) {
  const dev = { installId: crypto.randomUUID(), name, platform: 'android' as const };
  const r = await request(c.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
  expect(r.status).toBe(200);
  const v = await request(c.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: c.wa.lastCodeFor(phone), device: dev });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  c.clock.now = new Date(c.clock.now.getTime() + 200_000);
  return v.body.data as { accessToken: string; refreshToken: string; deviceId: string };
}

async function completeAccount(c: Ctx, token: string): Promise<void> {
  const put = await request(c.app).put(`${API}/auth/account`).set('Authorization', `Bearer ${token}`).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: CONSENT });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
}

describe('S05: a signed-out or revoked phone stops working on every data route, not only /auth/me', () => {
  let c: Ctx;
  beforeEach(() => {
    c = buildPhoneApp();
  });

  // Data routes of several kinds, so a route that skipped the session check would show here.
  const DATA_ROUTES = ['/records', '/documents', '/courses', '/today', '/notifications', '/conditions', '/measurements', '/medical-timeline', '/patient/health-profile', '/patient/emergency-card', '/account/exports/latest', '/account/export/estimate', '/auth/devices', '/auth/account'];

  async function expectGone(token: string): Promise<void> {
    for (const url of DATA_ROUTES) {
      const r = await request(c.app).get(`${API}${url}`).set('Authorization', `Bearer ${token}`);
      expect(r.status, url).toBe(401);
    }
  }

  async function expectWorks(token: string): Promise<void> {
    for (const url of ['/records', '/courses', '/patient/emergency-card', '/account/export/estimate']) {
      const r = await request(c.app).get(`${API}${url}`).set('Authorization', `Bearer ${token}`);
      expect(r.status, url).toBe(200);
    }
  }

  // Gap, not pinned here: after POST /auth/logout the phone's ACCESS token keeps working until its 15-minute expiry
  // (logout revokes the refresh-token family only). Revoking the device would make the next sign-in on that phone a
  // "new device" and ask for the recovery code, so it is a decision for the lead (see the evidence report).
  it('logout: the refresh token stops at once and cannot be used to get a new session', async () => {
    const s = await signIn(c, '+919876521001', 'Phone one');
    await completeAccount(c, s.accessToken);
    await expectWorks(s.accessToken);
    expect((await request(c.app).post(`${API}/auth/logout`).send({ refreshToken: s.refreshToken })).status).toBe(200);
    expect((await request(c.app).post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken })).status).toBe(401);
  });

  it('a phone signed out from another phone: its token is dead on every data route and its refresh token too', async () => {
    const here = await signIn(c, '+919876521002', 'Here');
    await completeAccount(c, here.accessToken);
    const lost = await signIn(c, '+919876521002', 'Lost phone');
    await expectWorks(lost.accessToken);
    const del = await request(c.app).delete(`${API}/auth/devices/${lost.deviceId}`).set('Authorization', `Bearer ${here.accessToken}`);
    expect(del.status).toBe(200);
    await expectGone(lost.accessToken);
    expect((await request(c.app).post(`${API}/auth/refresh`).send({ refreshToken: lost.refreshToken })).status).toBe(401);
    await expectWorks(here.accessToken);
  });

  it('"sign out every other phone": the others are dead on every data route, the export link included', async () => {
    const here = await signIn(c, '+919876521003', 'Here');
    await completeAccount(c, here.accessToken);
    const other = await signIn(c, '+919876521003', 'Other');
    expect((await request(c.app).post(`${API}/auth/devices/revoke-others`).set('Authorization', `Bearer ${here.accessToken}`)).body.data).toEqual({ revoked: 1 });
    await expectGone(other.accessToken);
    const link = await request(c.app).get(`${API}/account/exports/${crypto.randomUUID()}/download-url`).set('Authorization', `Bearer ${other.accessToken}`);
    expect(link.status).toBe(401);
    await expectWorks(here.accessToken);
  });

  it('deactivating the account signs every phone out: tokens and refresh tokens are dead', async () => {
    const one = await signIn(c, '+919876521004', 'One');
    await completeAccount(c, one.accessToken);
    const two = await signIn(c, '+919876521004', 'Two');
    expect((await request(c.app).post(`${API}/account/deactivate`).set('Authorization', `Bearer ${one.accessToken}`).send({})).status).toBe(200);
    for (const s of [one, two]) {
      const r = await request(c.app).get(`${API}/records`).set('Authorization', `Bearer ${s.accessToken}`);
      expect(r.status).toBe(401);
      expect((await request(c.app).post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken })).status).toBe(401);
    }
  });
});

// --------------------------------------------------------------------------------------------- signed-link lifetimes

describe('N02: every signed link in the code is measured at 900 seconds or less', () => {
  it('each getSignedUrl call in src names a number, or a constant, of 900 or less', () => {
    const root = path.resolve(__dirname, '../src');
    const calls: Array<{ file: string; value: number }> = [];
    const unresolved: string[] = [];
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (entry.name.endsWith('.ts')) {
          const text = fs.readFileSync(full, 'utf8');
          const measured = /getSignedUrl\([^)]*?\{\s*expiresIn:\s*([A-Za-z0-9_.]+),?[^}]*\}\s*\)/g;
          for (const m of text.matchAll(measured)) {
            const raw = m[1]!;
            let value = Number(raw);
            if (Number.isNaN(value)) {
              const def = text.match(new RegExp(`(?:const|let)\\s+${raw}\\s*(?::\\s*number)?\\s*=\\s*(\\d+)`));
              value = def ? Number(def[1]) : NaN;
            }
            if (Number.isNaN(value)) unresolved.push(`${path.relative(root, full)}: expiresIn ${raw}`);
            else calls.push({ file: path.relative(root, full), value });
          }
          // A call whose options are written some other way is not measured, so it must not exist.
          const total = (text.match(/getSignedUrl\(/g) ?? []).length;
          const matched = (text.match(measured) ?? []).length;
          if (total > matched) unresolved.push(`${path.relative(root, full)}: ${total - matched} getSignedUrl call(s) not in the measured form`);
        }
      }
    };
    visit(root);
    expect(unresolved).toEqual([]);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) expect(call.value, call.file).toBeLessThanOrEqual(900);
    expect([...new Set(calls.map((x) => x.file))].sort()).toEqual(expect.arrayContaining(['modules/account/export/export-store.ts', 'modules/storage/storage-provider.ts']));
  });

  it('the export store signs for 900 seconds or less on a real S3 signer, as an attachment', async () => {
    const store = new S3ExportStore({ bucket: 'test-bucket', endpoint: 'http://localhost:9' });
    const pid = crypto.randomUUID();
    const url = new URL(await store.signedDownloadUrl(`exports/${pid}/${crypto.randomUUID()}`, pid, 'ayoreni-export-2026-12-19.zip'));
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeGreaterThan(0);
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(900);
    expect(url.searchParams.get('response-content-disposition')).toMatch(/^attachment;/);
  });

  describe('a record page link, over HTTP', () => {
    let w: World;
    let a: PatientAResources;
    beforeEach(async () => {
      w = await buildWorld();
      a = await seedPatientA(w);
    });

    it('is 900 seconds or less, and another patient cannot get one', async () => {
      const url = `${API}/records/${a.recordId}/pages/${a.recordPageId}/signed-url`;
      const own = await request(w.app).get(url).set('Authorization', w.A.token);
      expect(own.status).toBe(200);
      expect(own.body.data.expiresInSeconds).toBeLessThanOrEqual(900);
      expect(Number(new URL(own.body.data.signedUrl).searchParams.get('expires'))).toBeLessThanOrEqual(900);
      expect((await request(w.app).get(url).set('Authorization', w.B.token)).status).toBe(404);
    });
  });
});

describe('N02: the API asks every client to stay on https', () => {
  it('sends Strict-Transport-Security on every reply, errors included, and does not name its framework', async () => {
    const app = createApp();
    for (const url of ['/healthz', `${API}/app-status`, `${API}/records`, `${API}/no-such-route`]) {
      const r = await request(app).get(url);
      expect(r.headers['strict-transport-security'], url).toMatch(/max-age=\d{6,}/);
      expect(r.headers['x-powered-by'], url).toBeUndefined();
    }
  });
});
