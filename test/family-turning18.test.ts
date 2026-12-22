/**
 * Turning 18 (T2-02): a guardian's access ends on the dependent's 18th birthday by the date in India. The guard enforces it
 * on every request; the daily job records it. Synthetic people only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, TERMS, buildFamilyWorld, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { eighteenthBirthday, guardianAccessEnded } from '../src/modules/family/age.js';
import type { FamilyService } from '../src/modules/family/service.js';
import type { FamilyAlerts } from '../src/modules/family/alerts.js';
import { purgeAccount } from '../src/modules/account/purge.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const DOB = '2009-01-08';
/** 23:59 on 7 January 2027 in India. */
const DAY_BEFORE = '2027-01-07T18:29:00.000Z';
/** 00:00 on 8 January 2027 in India (still 7 January in UTC). */
const BIRTHDAY = '2027-01-07T18:30:00.000Z';

const named = (w: FamilyWorld, name: string) => w.signIn(nextPhone(), { name });
const service = (w: FamilyWorld) => w.app.locals.familyService as FamilyService;

async function dependent(guardians: Person[], dob = DOB, name = 'Riya Test') {
  const p = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: guardians[0]!.userId, fullName: name, dateOfBirth: new Date(dob), gender: 'FEMALE', profileCompletedAt: new Date(), aiReadingEnabled: true } }));
  const grants: string[] = [];
  for (const g of guardians) {
    const row = await sys(() => db().profileGrant.create({ data: { patientProfileId: p.id, granteeUserId: g.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g.userId } }));
    grants.push(row.id);
  }
  return { pid: p.id, grants };
}

/** A fresh access token (they last 15 minutes of the test clock). */
async function again(w: FamilyWorld, who: Person): Promise<Person> {
  w.advance(31);
  return { ...who, ...(await w.signIn(who.phone)) };
}

/** Every family of health route, plus export and the guardian's own switches, for one profile. */
async function healthCalls(w: FamilyWorld, g: Person, pid: string) {
  const c = async (method: 'get' | 'post' | 'put', url: string, body?: unknown, header: string | undefined = pid) => (await w.api(method, `${API}${url}`, g, body, header)).status;
  return {
    today: await c('get', '/today'),
    records: await c('get', '/records'),
    courses: await c('get', '/courses'),
    healthProfile: await c('get', '/patient/health-profile'),
    emergencyCard: await c('get', '/patient/emergency-card'),
    notifications: await c('get', '/notifications'),
    addCourse: await c('post', '/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } }),
    exportEstimate: await c('get', '/account/export/estimate'),
    exportRequest: await c('post', '/account/exports', { includeGenetic: false }),
    exportLatest: await c('get', '/account/exports/latest'),
    exportLink: await c('get', `/account/exports/${crypto.randomUUID()}/download-url`),
    aiReading: await c('put', `/family/children/${pid}/ai-reading`, { enabled: true }, undefined),
    consentReceipt: await c('get', `/family/children/${pid}/consent-receipt`, undefined, undefined),
    accessList: await c('get', `/family/access?profileId=${pid}`, undefined, undefined),
    secondGuardian: await c('post', `/family/children/${pid}/guardians`, { phone: nextPhone() }, undefined),
  };
}

describe('the date rule', () => {
  it('turns over at midnight in India, and a 29 February birthday counts from 1 March', () => {
    const dob = new Date(DOB);
    expect(guardianAccessEnded(dob, new Date(DAY_BEFORE))).toBe(false);
    expect(guardianAccessEnded(dob, new Date(BIRTHDAY))).toBe(true);
    expect(eighteenthBirthday('2008-02-29')).toBe('2026-03-01');
    expect(guardianAccessEnded(new Date('2008-02-29'), new Date('2026-02-28T12:00:00Z'))).toBe(false);
    expect(guardianAccessEnded(null, new Date(DAY_BEFORE))).toBe(true);
  });
});

describe('a guardian and the 18th birthday', () => {
  it('has access the day before; from midnight in India every route is 404, with no job run', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    const g = await named(w, 'Asha Test');
    const { pid, grants } = await dependent([g]);
    const sibling = await dependent([g], '2016-03-04', 'Ravi Test');

    // 23:59 (the sign-in above moved the clock a little: put it back).
    w.clock.now = new Date(DAY_BEFORE);
    for (const url of ['/today', '/records', '/account/export/estimate']) expect((await w.api('get', `${API}${url}`, g, undefined, pid)).status, url).toBe(200);
    expect((await w.api('put', `${API}/family/children/${pid}/ai-reading`, g, { enabled: true })).status).toBe(200);

    w.clock.now = new Date(BIRTHDAY);
    const after = await healthCalls(w, g, pid);
    expect(after).toEqual(Object.fromEntries(Object.keys(after).map((k) => [k, 404])));
    // The same body as any other profile the caller cannot act on.
    const mine = await w.api('get', `${API}/today`, g, undefined, pid);
    const nobody = await w.api('get', `${API}/today`, g, undefined, crypto.randomUUID());
    expect(mine.body).toEqual(nobody.body);
    expect((await w.api('patch', `${API}/family/grants/${grants[0]}`, g, { alertLevel: 'ALL' })).status).toBe(404);
    expect((await w.api('delete', `${API}/family/grants/${grants[0]}`, g)).status).toBe(404);

    // The same guardian's own profile and other dependent are untouched.
    expect((await w.api('get', `${API}/today`, g, undefined, g.pid)).status).toBe(200);
    expect((await w.api('get', `${API}/today`, g, undefined, sibling.pid)).status).toBe(200);
    expect((await w.api('put', `${API}/family/children/${sibling.pid}/ai-reading`, g, { enabled: true })).status).toBe(200);

    // All they see of the grown-up child: that the profile exists and where the claim stands.
    const managed = (await w.api('get', `${API}/family/managed`, g)).body.data;
    expect(managed.profiles.map((p: any) => p.profileId)).toEqual([sibling.pid]);
    expect(managed.endedAtEighteen).toEqual([{ profileId: pid, name: 'Riya Test', claimStatus: 'NOT_CLAIMED', phoneMasked: null, inviteExpiresAt: null, sentByYou: null, invitesLeft: null }]);
  });

  it('dose follow-ups no longer reach the guardian', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    const g = await named(w, 'Asha Test');
    const { pid } = await dependent([g]);
    await w.api('put', `${API}/auth/devices/current/push-token`, g, { token: 'ExponentPushToken[synthetic-18]', platform: 'android' });
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    w.clock.now = new Date(DAY_BEFORE);
    expect((await sys(() => alerts.recipients(pid))).map((r) => r.userId)).toEqual([g.userId]);
    w.clock.now = new Date(BIRTHDAY);
    expect(await sys(() => alerts.recipients(pid))).toEqual([]);
  });

  it('the daily job ends the grants once, keeps the data, and tells both guardians', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const { pid, grants } = await dependent([a, b]);
    const sibling = await dependent([a], '2016-03-04', 'Ravi Test');
    for (const [i, p] of [a, b].entries()) await w.api('put', `${API}/auth/devices/current/push-token`, p, { token: `ExponentPushToken[synthetic-${i}]`, platform: 'android' });
    await sys(() => db().allergy.create({ data: { patientProfileId: pid, allergenAsTyped: 'Testallergen' } as any }));

    w.clock.now = new Date(DAY_BEFORE);
    expect((await service(w).dailyChores()).ended).toBe(0);
    w.clock.now = new Date(BIRTHDAY);
    w.push.sent.length = 0;
    expect((await service(w).dailyChores()).ended).toBe(2);
    expect((await service(w).dailyChores()).ended).toBe(0);

    for (const id of grants) expect(await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id } }))).toMatchObject({ status: 'REVOKED', endReason: 'TURNED_18' });
    expect((await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id: sibling.grants[0]! } }))).status).toBe('ACTIVE');
    expect(await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).toMatchObject({ kind: 'DEPENDENT', userId: null, aiReadingEnabled: false });
    expect(await sys(() => db().allergy.count({ where: { patientProfileId: pid } }))).toBe(1);
    expect(await sys(() => db().auditEvent.count({ where: { patientProfileId: pid, action: 'FAMILY_GRANT_ENDED_AT_18' } }))).toBe(2);
    expect(w.push.sent.map((m) => m.to).sort()).toEqual(['ExponentPushToken[synthetic-0]', 'ExponentPushToken[synthetic-1]']);
    expect(JSON.stringify(w.push.sent)).not.toContain('Riya');
    for (const g of [a, b]) {
      const fresh = await again(w, g);
      const feed = JSON.stringify((await w.api('get', `${API}/notifications`, fresh, undefined, g.pid)).body.data);
      expect(feed).toContain('Riya Test turned 18, so your access has ended');
      expect((await w.api('get', `${API}/family/managed`, fresh)).body.data.endedAtEighteen).toMatchObject([{ profileId: pid, claimStatus: 'NOT_CLAIMED' }]);
    }
  });

  it('can send the claim invite after the job; after the claim the parent asks again and the young adult consents', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    let g = await named(w, 'Asha Test');
    const { pid, grants } = await dependent([g]);
    w.clock.now = new Date(BIRTHDAY);
    await service(w).dailyChores();
    g = await again(w, g);

    const phone = nextPhone();
    const first = await w.api('post', `${API}/family/children/${pid}/handover`, g, { phone });
    expect(first.status).toBe(202);
    w.advance(601);
    g = await again(w, g);
    const resent = await w.api('post', `${API}/family/children/${pid}/handover`, g, { phone });
    expect(resent.status).toBe(202);
    expect((await w.api('get', `${API}/family/children/${pid}/handover`, g)).body.data).toMatchObject({ status: 'PENDING', startedByYou: true });
    expect((await w.api('get', `${API}/family/managed`, g)).body.data.endedAtEighteen).toMatchObject([{ claimStatus: 'INVITE_SENT', sentByYou: true }]);

    const installId = crypto.randomUUID();
    const asked = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.91.0.1').send({ phone, installId, termsVersion: TERMS });
    const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: asked.body.data.requestId, code: w.wa.lastCodeFor(phone), device: { installId, name: 'Riya phone', platform: 'android' } });
    expect(v.body.data.claimAvailable).toBe(true);
    w.advance(24 * 3600 + 5);
    const claimed = await w.api('post', `${API}/auth/claim`, { token: v.body.data.accessToken }, { dateOfBirth: DOB, handoverCode: resent.body.data.handoverCode });
    expect(claimed.status).toBe(200);
    const riya = { token: claimed.body.data.accessToken as string };

    g = await again(w, g);
    expect((await w.api('get', `${API}/today`, g, undefined, pid)).status).toBe(404);
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, g, { phone })).status).toBe(404);
    expect((await w.api('get', `${API}/family/managed`, g)).body.data.endedAtEighteen).toEqual([]);

    // The usual adult flow: a new request, allowed by the young adult with their own code.
    w.advance(601);
    g = await again(w, g);
    expect((await w.api('post', `${API}/family/requests`, g, { phone, accessLevel: 'VIEW' })).status).toBe(202);
    const refreshed = await request(w.app).post(`${API}/auth/refresh`).send({ refreshToken: claimed.body.data.refreshToken });
    riya.token = refreshed.body.data.accessToken ?? refreshed.body.data.session.accessToken;
    const incoming = await w.api('get', `${API}/family/requests/incoming`, riya);
    const grantId = incoming.body.data[0].grantId as string;
    expect(grantId).not.toBe(grants[0]);
    const code = await w.api('post', `${API}/family/requests/${grantId}/consent/code`, riya, { installId });
    expect(code.status).toBe(200);
    const ok = await w.api('post', `${API}/family/requests/${grantId}/consent`, riya, { requestId: code.body.data.requestId, code: w.wa.lastCodeFor(phone), noticeVersion: NOTICE });
    expect(ok.status).toBe(200);
    expect((await w.api('get', `${API}/today`, g, undefined, pid)).status).toBe(200);
    expect(await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id: grantId } }))).toMatchObject({ role: 'MANAGER', accessLevel: 'VIEW', status: 'ACTIVE' });
  });

  it('a pending second-guardian invitation cannot be accepted once the dependent is 18', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    const a = await named(w, 'Asha Test');
    let b = await named(w, 'Dev Test');
    const { pid } = await dependent([a]);
    w.clock.now = new Date(DAY_BEFORE);
    expect((await w.api('post', `${API}/family/children/${pid}/guardians`, a, { phone: b.phone })).status).toBe(202);
    const pending = await sys(() => db().profileGrant.findFirstOrThrow({ where: { patientProfileId: pid, granteeUserId: b.userId } }));
    w.clock.now = new Date(BIRTHDAY);
    expect((await w.api('get', `${API}/family/requests/incoming`, b)).body.data).toEqual([]);
    expect((await w.api('post', `${API}/family/requests/${pending.id}/consent/code`, b, { installId: b.installId })).status).toBe(404);
    await service(w).dailyChores();
    expect((await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id: pending.id } }))).endReason).toBe('REQUEST_EXPIRED');
    b = await again(w, b);
    expect((await w.api('get', `${API}/family/managed`, b)).body.data.endedAtEighteen).toEqual([]);
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, b, { phone: nextPhone() })).status).toBe(404);
  });

  it('retention is unchanged: an unclaimed profile is still deleted with its only former guardian', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: DAY_BEFORE });
    let g = await named(w, 'Asha Test');
    const { pid } = await dependent([g]);
    w.clock.now = new Date(BIRTHDAY);
    await service(w).dailyChores();
    g = await again(w, g);
    expect((await w.api('get', `${API}/family/deletion-warning`, g)).body.data).toMatchObject({ deletesChildProfiles: true, children: [{ profileId: pid }] });
    await sys(() => db().user.update({ where: { id: g.userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(Date.now() - 1000), deletionRequestedAt: new Date() } }));
    await sys(() => purgeAccount({ prisma: db(), purgeStorage: async () => undefined }, g.userId));
    expect(await sys(() => db().patientProfile.count({ where: { id: pid } }))).toBe(0);
  });
});
