import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  DatabaseAuthProviderAdapter,
  hashToken,
} from '../src/modules/auth/auth-adapter.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { sys, useDb } from './support/db.js';

const prisma = () => getPrismaClient();

/** The rows the adapter wrote, read back from Postgres. */
async function snap() {
  return sys(async () => {
    const p = prisma();
    return {
      user: await p.user.findMany({ orderBy: { createdAt: 'asc' } }),
      patientProfile: await p.patientProfile.findMany({ orderBy: { createdAt: 'asc' } }),
      patientAccess: await p.patientAccess.findMany(),
      refreshToken: await p.refreshToken.findMany({ orderBy: { createdAt: 'asc' } }),
      auditEvent: await p.auditEvent.findMany({ orderBy: { createdAt: 'asc' } }),
    };
  });
}

const expireAll = () => sys(() => prisma().refreshToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } }));

const PASSWORD = 'correct horse battery';

describe('DatabaseAuthProviderAdapter (auth flows, on Postgres)', () => {
  useDb();
  let adapter: DatabaseAuthProviderAdapter;
  let app: ReturnType<typeof createApp>;

  async function registerVerified(email: string) {
    const signup = await request(app).post('/api/v1/auth/signup').send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email, password: PASSWORD });
    expect(signup.status).toBe(201);
  }

  beforeEach(() => {
    adapter = asSystem(new DatabaseAuthProviderAdapter(prisma()));
    app = createApp({ authAdapter: adapter });
  });

  describe('patient access (Phase 6)', () => {
    it('signup creates the patient and its OWNER access row together', async () => {
      await registerVerified('owner@seed.ayoreni.test');
      const tables = await snap();
      const user = tables.user.find((u) => u.email === 'owner@seed.ayoreni.test')!;
      const profile = tables.patientProfile.find((p) => p.userId === user.id)!;
      expect(tables.patientAccess).toEqual([
        expect.objectContaining({ userId: user.id, patientProfileId: profile.id, role: 'OWNER' }),
      ]);
    });
  });

  describe('token storage', () => {
    it('stores only the hash of the refresh token', async () => {
      await registerVerified('hash@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'hash@example.com', password: PASSWORD });
      const tables = await snap();
      expect(tables.refreshToken.some((t) => t.tokenHash === hashToken(login.body.data.session.refreshToken))).toBe(true);
      expect(JSON.stringify(tables)).not.toContain(login.body.data.session.refreshToken);
    });
  });

  describe('email sign-up (the email token tables are gone)', () => {
    it('signup returns a session and the account can log in at once', async () => {
      const signup = await request(app).post('/api/v1/auth/signup').send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: 'new@example.com', password: PASSWORD });
      expect(signup.status).toBe(201);
      expect(signup.body.data.requiresVerification).toBe(false);
      expect(signup.body.data.session.accessToken).toBeTruthy();
      expect((await snap()).user[0]!.isVerified).toBe(true);
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'new@example.com', password: PASSWORD });
      expect(login.status).toBe(200);
    });

    it('the removed verification and password-reset routes are gone', async () => {
      for (const path of ['verify-email', 'resend-verification', 'request-password-reset', 'reset-password']) {
        expect((await request(app).post(`/api/v1/auth/${path}`).send({ email: 'a@example.com', token: 'x', password: PASSWORD })).status).toBe(404);
      }
    });

    it('does not reveal an account to someone with the wrong password', async () => {
      await registerVerified('pending@example.com');
      const wrong = await request(app).post('/api/v1/auth/login').send({ email: 'pending@example.com', password: 'wrong-password' });
      const unknown = await request(app).post('/api/v1/auth/login').send({ email: 'nobody@example.com', password: 'wrong-password' });
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
    });

    it('a not-yet-verified account (older rows) still cannot log in', async () => {
      await registerVerified('legacy@example.com');
      await sys(() => prisma().user.updateMany({ data: { isVerified: false } }));
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'legacy@example.com', password: PASSWORD });
      expect(login.status).toBe(403);
      expect(login.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    });

    it('signup for an existing email creates nothing and returns no session', async () => {
      await request(app).post('/api/v1/auth/signup').send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: 'dup@example.com', password: PASSWORD });
      const second = await request(app).post('/api/v1/auth/signup').send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: 'dup@example.com', password: 'another long password' });
      expect(second.status).toBe(201);
      expect(second.body.data.session).toBeUndefined();
      expect((await snap()).user).toHaveLength(1);
      // The second password did not take over the account.
      expect((await request(app).post('/api/v1/auth/login').send({ email: 'dup@example.com', password: 'another long password' })).status).toBe(401);
  });
  });

  describe('refresh token rotation', () => {
    it('rotates on every use and returns a working access token', async () => {
      await registerVerified('rot@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'rot@example.com', password: PASSWORD });
      const first = login.body.data.session.refreshToken;

      const refreshed = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: first });
      expect(refreshed.status).toBe(200);
      const second = refreshed.body.data.session.refreshToken;
      expect(second).not.toBe(first);

      const me = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${refreshed.body.data.session.accessToken}`);
      expect(me.status).toBe(200);
      expect(me.body.data.patientProfileId).toBe(login.body.data.session.patientProfileId);
    });

    it('reusing a rotated token is rejected and revokes the whole family', async () => {
      await registerVerified('theft@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'theft@example.com', password: PASSWORD });
      const first = login.body.data.session.refreshToken;
      const refreshed = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: first });
      const second = refreshed.body.data.session.refreshToken;

      const replay = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: first });
      expect(replay.status).toBe(401);

      // The legitimate holder of the newest token is cut off too.
      const afterTheft = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: second });
      expect(afterTheft.status).toBe(401);
    });

    it('rejects expired and unknown refresh tokens', async () => {
      await registerVerified('old@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'old@example.com', password: PASSWORD });
      await expireAll();

      expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: login.body.data.session.refreshToken })).status).toBe(401);
      expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: 'not-a-real-token' })).status).toBe(401);
    });

    it('logout revokes the refresh-token family', async () => {
      await registerVerified('out@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'out@example.com', password: PASSWORD });
      const { refreshToken } = login.body.data.session;

      expect((await request(app).post('/api/v1/auth/logout').send({ refreshToken })).status).toBe(200);
      expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken })).status).toBe(401);
    });
  });

  describe('phone accounts have no email (Phase 5, review of PR #12)', () => {
    const PHONE_USER = crypto.randomUUID();
    const FAMILY = crypto.randomUUID();
    const PHONE_REFRESH = 'phone-refresh-token-value';

    beforeEach(async () => {
      const deviceId = crypto.randomUUID();
      await sys(async () => {
        await prisma().user.create({
          data: { id: PHONE_USER, email: null, phoneE164: '+919876500001', passwordHash: null, authProvider: 'PHONE', isVerified: true },
        });
        await prisma().patientProfile.create({ data: { id: crypto.randomUUID(), userId: PHONE_USER, fullName: 'Asha Test' } });
        await prisma().device.create({ data: { id: deviceId, userId: PHONE_USER, installIdHmac: 'h', name: 'Test phone', platform: 'android' } });
        await prisma().refreshToken.create({
          data: { userId: PHONE_USER, tokenHash: hashToken(PHONE_REFRESH), familyId: FAMILY, deviceId, expiresAt: new Date(Date.now() + 86_400_000) },
        });
      });
    });

    it('login treats the phone account as absent and never crashes', async () => {
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'asha@seed.ayoreni.test', password: PASSWORD });
      expect(login.status).toBe(401);
      expect((await snap()).user.find((u) => u.id === PHONE_USER)).toMatchObject({ email: null, passwordHash: null });
    });

    it('an email signup alongside a phone account works (null emails never collide)', async () => {
      await registerVerified('second@seed.ayoreni.test');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'second@seed.ayoreni.test', password: PASSWORD });
      expect(login.status).toBe(200);
    });

    it('the email adapter refuses a phone refresh token and revokes its family', async () => {
      // Called on the adapter itself: with the real phone store behind the app, POST /auth/refresh
      // hands a phone token to the phone sign-in routes first, so only a direct call reaches the adapter.
      await expect(adapter.refreshToken(PHONE_REFRESH)).rejects.toThrow();
      expect((await snap()).refreshToken.filter((t) => t.familyId === FAMILY).every((t) => t.revokedAt)).toBe(true);
      await expect(adapter.refreshToken(PHONE_REFRESH)).rejects.toThrow();
    });

    it('the email adapter refuses phone-session access tokens', async () => {
      const token = jwt.sign({ typ: 'phone', userId: PHONE_USER, patientProfileId: crypto.randomUUID(), did: crypto.randomUUID() }, env.JWT_SECRET);
      await expect(adapter.verifySessionToken(token)).rejects.toThrow();
      // And one with no typ and no email (a phone user forging the email shape) is refused too.
      const noEmail = jwt.sign({ userId: PHONE_USER, patientProfileId: crypto.randomUUID() }, env.JWT_SECRET);
      await expect(adapter.verifySessionToken(noEmail)).rejects.toThrow();
      expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${noEmail}`)).status).toBe(401);
    });

    it('deleting the phone account works by user id', async () => {
      await adapter.deleteAccount(PHONE_USER);
      const tables = await snap();
      expect(tables.user.find((u) => u.id === PHONE_USER)).toBeUndefined();
      expect(tables.refreshToken.filter((t) => t.userId === PHONE_USER)).toHaveLength(0);
    });
  });

  describe('account deletion (database adapter)', () => {
    it('removes the user, profile and refresh tokens, writes an audit record, and spares other users', async () => {
      await registerVerified('gone@example.com');
      await registerVerified('stays@example.com');
      const login = await request(app).post('/api/v1/auth/login').send({ email: 'gone@example.com', password: PASSWORD });
      await request(app).post('/api/v1/auth/login').send({ email: 'stays@example.com', password: PASSWORD });
      const goneId = login.body.data.user.id;

      // Phase 10 D6: no route deletes at once any more; the adapter's own step is what the purge uses for email accounts.
      await adapter.deleteAccount(goneId);

      const tables = await snap();
      expect(tables.user.map((u) => u.email)).toEqual(['stays@example.com']);
      expect(tables.patientProfile.every((p) => p.userId !== goneId)).toBe(true);
      expect(tables.patientProfile).toHaveLength(1);
      expect(tables.refreshToken.every((r) => r.userId !== goneId)).toBe(true);
      expect(tables.refreshToken.some((r) => r.userId !== goneId)).toBe(true);

      const audit = tables.auditEvent.find((e) => e.action === 'ACCOUNT_DELETED');
      expect(audit).toMatchObject({ userId: goneId, resourceType: 'USER' });
      // Audit rows carry no email, IP, user agent or free text.
      expect(JSON.stringify(audit)).not.toContain('gone@example.com');
      for (const key of ['email', 'ipAddress', 'userAgent', 'details']) {
        expect(audit).not.toHaveProperty(key);
      }

      // The deleted account's access token no longer works, and it cannot log in.
      const me = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${login.body.data.session.accessToken}`);
      expect(me.status).toBe(401);
      const again = await request(app).post('/api/v1/auth/login').send({ email: 'gone@example.com', password: PASSWORD });
      expect(again.status).toBe(401);
    });
  });
});
