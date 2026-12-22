/**
 * Store review sign-in: one number, one fixed code (configured only as a keyed hash), only until a date, for an ordinary
 * account that takes part in no family link. Synthetic numbers only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, TERMS, buildFamilyWorld, freshIp, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { env, validateProductionConfig } from '../src/config/env.js';
import { KeyedHasher } from '../src/modules/phone-auth/keyed-hash.js';
import { reviewerAccess, reviewerViolations } from '../src/modules/phone-auth/reviewer.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const NOW = '2026-12-19T10:00:00.000Z';
const UNTIL = '2026-12-29T10:00:00.000Z';
const NUMBER = '+919876599001';
const CODE = '482913';
const HASH = new KeyedHasher(env.OTP_HMAC_SECRET).hash('reviewer_code', CODE);
const DAY = 86_400_000;

const world = () => buildFamilyWorld({ childSwitch: true, now: NOW, reviewer: { number: NUMBER, codeHash: HASH, until: new Date(UNTIL) } });

/** Ask for a code, then answer with `code`, as a phone with this install id. */
async function signIn(w: FamilyWorld, code: string | 'sent', phone = NUMBER, installId: string = crypto.randomUUID()) {
  w.advance(601);
  const asked = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId, termsVersion: TERMS });
  expect(asked.status).toBe(200);
  const v = await request(w.app)
    .post(`${API}/auth/otp/verify`)
    .send({ requestId: asked.body.data.requestId, code: code === 'sent' ? w.wa.lastCodeFor(phone) : code, device: { installId, name: 'Review phone', platform: 'android' } });
  w.advance(31);
  return { status: v.status, body: v.body, data: v.body.data, installId };
}
const reviewerUser = () => sys(() => db().user.findUnique({ where: { phoneE164: NUMBER }, include: { patientProfile: true } }));
const actions = async (userId: string) => (await sys(() => db().auditEvent.findMany({ where: { userId } }))).map((a) => a.action);

async function reviewer(w: FamilyWorld): Promise<Person> {
  const r = await signIn(w, CODE);
  expect(r.data.status).toBe('SIGNED_IN');
  const u = (await reviewerUser())!;
  await sys(() => db().patientProfile.update({ where: { id: u.patientProfile!.id }, data: { fullName: 'Reviewer Test', dateOfBirth: new Date('1980-05-05'), gender: 'FEMALE', profileCompletedAt: new Date() } }));
  return { phone: NUMBER, userId: u.id, pid: u.patientProfile!.id, deviceId: r.data.deviceId, installId: r.installId, token: r.data.accessToken, refreshToken: r.data.refreshToken };
}

describe('reviewer sign-in', () => {
  it('in the window the fixed code signs in, nothing is sent, and each sign-in is audited with ids only', async () => {
    const w = world();
    const first = await signIn(w, CODE);
    expect(first.data).toMatchObject({ status: 'SIGNED_IN', isNewUser: true });
    expect(w.wa.lastCodeFor(NUMBER)).toBeUndefined();
    const again = await signIn(w, CODE);
    expect(again.data).toMatchObject({ status: 'SIGNED_IN', isNewUser: false });
    const u = (await reviewerUser())!;
    const rows = await sys(() => db().auditEvent.findMany({ where: { userId: u.id, action: { startsWith: 'REVIEWER_' } } }));
    expect(rows.map((r) => r.action).sort()).toEqual(['REVIEWER_ACCOUNT_CREATED', 'REVIEWER_SIGN_IN', 'REVIEWER_SIGN_IN']);
    expect(rows.every((r) => r.resourceId === u.id)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(NUMBER);
  });

  it('a wrong code is refused with the usual three tries', async () => {
    const w = world();
    const r = await signIn(w, '111112');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'WRONG_CODE', details: { attemptsLeft: 2 } });
    expect(await reviewerUser()).toBeNull();
  });

  it('the fixed code opens no other number', async () => {
    const w = world();
    const other = nextPhone();
    const r = await signIn(w, CODE, other);
    expect(r.status).toBe(400);
    expect(w.wa.lastCodeFor(other)).toBeDefined();
  });

  it('after the date it is an ordinary number: a code is sent and the fixed one does not work', async () => {
    const w = world();
    await reviewer(w);
    w.clock.now = new Date(Date.parse(UNTIL) + 1000);
    expect((await signIn(w, CODE)).status).toBe(400);
    expect(w.wa.lastCodeFor(NUMBER)).toBeDefined();
    expect((await signIn(w, 'sent')).data.status).toBe('SIGNED_IN');
  });

  it('a window that closes between asking and answering ends the fixed code', async () => {
    const w = world();
    w.clock.now = new Date(Date.parse(UNTIL) - 60_000);
    const installId = crypto.randomUUID();
    const asked = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: NUMBER, installId, termsVersion: TERMS });
    w.clock.now = new Date(Date.parse(UNTIL) + 1000);
    const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: asked.body.data.requestId, code: CODE, device: { installId, name: 'Review phone', platform: 'android' } });
    expect(v.status).toBe(400);
  });

  it('a date more than 30 days ahead is not honoured', async () => {
    const w = buildFamilyWorld({ now: NOW, reviewer: { number: NUMBER, codeHash: HASH, until: new Date(Date.parse(NOW) + 31 * DAY) } });
    expect((await signIn(w, CODE)).status).toBe(400);
    expect(w.wa.lastCodeFor(NUMBER)).toBeDefined();
  });

  it('never signs in to an account that existed before', async () => {
    const w = world();
    // The number already has an ordinary account (made outside any review).
    await sys(() => new PrismaPhoneAuthStore(db()).createPhoneUser(NUMBER, new Date(NOW)));
    const before = await actions((await reviewerUser())!.id);
    const r = await signIn(w, CODE);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('WRONG_CODE');
    expect(await actions((await reviewerUser())!.id)).toEqual(before);
  });

  it('a recovery code set during a review does not lock out the next review phone', async () => {
    const w = world();
    const me = await reviewer(w);
    await sys(() => db().user.update({ where: { id: me.userId }, data: { recoveryCodeHmac: 'synthetic', recoveryCodeConfirmedAt: new Date() } }));
    expect((await signIn(w, CODE)).data.status).toBe('SIGNED_IN');
  });

  it('takes part in no family link, as guardian or manager, and cannot be handed a profile', async () => {
    const w = world();
    let me = await reviewer(w);
    let adult = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const code = await w.api('post', `${API}/family/children/consent/code`, me, { installId: me.installId });
    expect(code.status).toBe(403);
    expect(code.body.error.code).toBe('NOT_AVAILABLE_FOR_THIS_ACCOUNT');
    const child = await w.api('post', `${API}/family/children`, me, { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: me.installId, code: '123456' });
    expect(child.status).toBe(403);
    expect((await w.api('post', `${API}/family/requests`, me, { phone: adult.phone, accessLevel: 'VIEW' })).status).toBe(403);

    // Another guardian inviting it, or an adult asking to manage it, gets the usual reply and nothing is made.
    const dep = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: adult.userId, fullName: 'Riya Test', dateOfBirth: new Date('2016-03-04'), gender: 'FEMALE', profileCompletedAt: new Date() } }));
    await sys(() => db().profileGrant.create({ data: { patientProfileId: dep.id, granteeUserId: adult.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: adult.userId } }));
    expect((await w.api('post', `${API}/family/children/${dep.id}/guardians`, adult, { phone: NUMBER })).status).toBe(202);
    expect((await w.api('post', `${API}/family/requests`, adult, { phone: NUMBER, accessLevel: 'FULL' })).status).toBe(202);
    expect(await sys(() => db().profileGrant.count({ where: { OR: [{ granteeUserId: me.userId }, { patientProfileId: me.pid }] } }))).toBe(0);

    // No elevated rights: another person's profile is as closed as to anyone.
    me = { ...me, token: (await signIn(w, CODE, NUMBER, me.installId)).data.accessToken };
    expect((await w.api('get', `${API}/today`, me, undefined, adult.pid)).status).toBe(404);
    expect((await w.api('get', `${API}/today`, me, undefined, me.pid)).status).toBe(200);
    w.advance(31);
    adult = { ...adult, ...(await w.signIn(adult.phone)) };
    // Even a claim invite sent to its number can't be used (without the refusal this would ask for the handover code).
    await sys(() => db().patientProfile.update({ where: { id: dep.id }, data: { dateOfBirth: new Date('2008-03-04') } }));
    expect((await w.api('post', `${API}/family/children/${dep.id}/handover`, adult, { phone: NUMBER })).status).toBe(202);
    expect((await w.api('post', `${API}/auth/claim`, me, { dateOfBirth: '2008-03-04' })).status).toBe(404);
  });
});

describe('reviewer configuration', () => {
  const full = { REVIEWER_NUMBER: NUMBER, REVIEWER_CODE_HASH: HASH, REVIEWER_ACCESS_UNTIL: '2027-01-10T23:59:00+05:30' };
  const secret = 'synthetic-otp-hmac-secret-of-32-characters-or-more';
  const at = new Date('2026-12-22T00:00:00Z');

  it('is on only when all three are set and well formed', () => {
    expect(reviewerAccess(full)).toMatchObject({ number: NUMBER, codeHash: HASH, until: new Date('2027-01-10T18:29:00Z') });
    for (const name of Object.keys(full)) {
      expect(reviewerAccess({ ...full, [name]: undefined }), name).toBeNull();
      expect(reviewerAccess({ ...full, [name]: 'REPLACE_ME' }), name).toBeNull();
    }
    expect(reviewerAccess({ ...full, REVIEWER_CODE_HASH: CODE })).toBeNull();
    expect(reviewerViolations({ ...full, OTP_HMAC_SECRET: secret }, {}, at)).toEqual([]);
    expect(reviewerViolations({}, {}, at)).toEqual([]);
  });

  it('refuses a plaintext code, a date more than 30 days ahead and malformed values, without printing them', () => {
    const bad = (over: Record<string, string>, processEnv: Record<string, string> = {}) => reviewerViolations({ ...full, OTP_HMAC_SECRET: secret, ...over }, processEnv, at).join(' ');
    for (const name of ['REVIEWER_CODE', 'REVIEWER_OTP', 'REVIEWER_FIXED_CODE']) expect(bad({}, { [name]: CODE })).toContain(name);
    expect(bad({ REVIEWER_CODE_HASH: CODE })).toContain('REVIEWER_CODE_HASH');
    expect(bad({ REVIEWER_CODE_HASH: CODE })).not.toContain(CODE);
    expect(bad({ REVIEWER_ACCESS_UNTIL: '2027-01-22T00:00:00Z' })).toContain('30 days');
    expect(bad({ REVIEWER_ACCESS_UNTIL: '2027-01-05' })).toContain('ISO datetime');
    expect(bad({ REVIEWER_NUMBER: '98765 43210' })).toContain('E.164');
    expect(bad({ OTP_HMAC_SECRET: 'short' })).toContain('OTP_HMAC_SECRET');
  });

  it('validateProductionConfig refuses to start on them', () => {
    const config = {
      ...env,
      NODE_ENV: 'production' as const,
      DEPLOYMENT_ENV: 'prod' as const,
      DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/app',
      AUTH_PROVIDER: 'node-internal' as const,
      JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy',
      OTP_HMAC_SECRET: secret,
      CLIENT_URL: 'https://app.example.org',
      CLIENT_IP_HEADER: 'x-client-ip' as const,
      EMAIL_AUTH_ENABLED: false,
      WHATSAPP_SENDER: 'disabled' as const,
      SMS_PROVIDER: 'disabled',
      OTP_FIXED_CODE: undefined,
      OTP_TEST_NUMBERS: undefined,
      OTP_TEST_NUMBER_RANGE: undefined,
      EXTRACTION_MODE: 'inline' as const,
      AI_EXTRACTION_PROVIDER: 'auto',
    };
    const storage = { STORAGE_BUCKET: 'bucket-name' };
    expect(() => validateProductionConfig(config, storage)).not.toThrow();
    expect(() => validateProductionConfig(config, { ...storage, REVIEWER_CODE: CODE })).toThrow(/REVIEWER_CODE/);
    const far = new Date(Date.now() + 31 * DAY).toISOString();
    expect(() => validateProductionConfig({ ...config, REVIEWER_ACCESS_UNTIL: far }, storage)).toThrow(/REVIEWER_ACCESS_UNTIL/);
  });

  it('npm run reviewer:hash prints the hash of the code from stdin, and nothing else', () => {
    const run = (input: string) => execFileSync('npx', ['tsx', 'src/scripts/reviewer-hash.ts'], { input, env: { ...process.env, OTP_HMAC_SECRET: env.OTP_HMAC_SECRET.padEnd(32, 'x') }, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
    expect(run(`${CODE}\n`)).toBe(`${new KeyedHasher(env.OTP_HMAC_SECRET.padEnd(32, 'x')).hash('reviewer_code', CODE)}\n`);
    for (const weak of ['12345\n', '000000\n', '123456\n', '']) expect(() => run(weak)).toThrow();
  });
});
