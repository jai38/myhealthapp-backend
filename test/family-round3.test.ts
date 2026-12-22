/**
 * Round 3 security findings on the turning-18 handover and the reviewer account (R3-01, 02, 03, 07). Synthetic people only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, TERMS, NOTICE, buildFamilyWorld, freshIp, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { env } from '../src/config/env.js';
import { KeyedHasher } from '../src/modules/phone-auth/keyed-hash.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const HOURS = 3600;
const DOB = '2008-06-01';

async function child(guardians: Person[], dob = DOB, name = 'Riya Test') {
  const p = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: guardians[0]!.userId, fullName: name, dateOfBirth: new Date(dob), gender: 'FEMALE', profileCompletedAt: new Date() } }));
  for (const g of guardians) await sys(() => db().profileGrant.create({ data: { patientProfileId: p.id, granteeUserId: g.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g.userId } }));
  return p.id;
}
const named = (w: FamilyWorld, name: string) => w.signIn(nextPhone(), { name });

/** Signs a number in as the app does, on a fresh install unless one is given. */
async function signInOn(w: FamilyWorld, phone: string, installId: string = crypto.randomUUID()) {
  w.advance(601);
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId, termsVersion: TERMS });
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: { installId, name: 'Some phone', platform: 'android' } });
  w.advance(31);
  return { token: v.body.data.accessToken as string, claimAvailable: v.body.data.claimAvailable === true };
}
const start = (w: FamilyWorld, g: Person, pid: string, phone: string) => w.api('post', `${API}/family/children/${pid}/handover`, g, { phone });
const claim = (w: FamilyWorld, s: { token: string }, handoverCode: string, dateOfBirth = DOB) => w.api('post', `${API}/auth/claim`, s, { dateOfBirth, handoverCode });
const object = (w: FamilyWorld, g: Person, pid: string) => w.api('post', `${API}/family/children/${pid}/handover/object`, g);
const bell = async (w: FamilyWorld, g: Person) => JSON.stringify((await w.api('get', `${API}/notifications`, g, undefined, g.pid)).body.data);
const profileOf = (id: string) => sys(() => db().patientProfile.findUniqueOrThrow({ where: { id } }));
const world = (now?: string) => buildFamilyWorld({ childSwitch: true, ...(now ? { now } : {}) });

describe('R3-01: brakes on a sole former guardian', () => {
  it('waits 24 hours, and the guardian gets a bell item and a push when the claim finishes', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    await w.api('put', `${API}/auth/devices/current/push-token`, g, { token: 'ExponentPushToken[synthetic-g]', platform: 'android' });
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    expect(h.body.data.claimableAfter).not.toBeNull();
    const s = await signInOn(w, phone);
    const early = await claim(w, s, h.body.data.handoverCode);
    expect([early.status, early.body.error.code]).toEqual([409, 'HANDOVER_COOLING_OFF']);
    expect((await profileOf(pid)).userId).toBeNull();
    w.advance(24 * HOURS);
    w.push.sent.length = 0;
    expect((await claim(w, s, h.body.data.handoverCode)).status).toBe(200);
    expect(await bell(w, g)).toContain("Riya Test's profile was claimed");
    expect(w.push.sent).toHaveLength(1);
    expect(w.push.sent[0]).toMatchObject({ to: 'ExponentPushToken[synthetic-g]', body: 'A profile you looked after was claimed' });
    expect(JSON.stringify(w.push.sent)).not.toContain('Riya');
  });

  it('names the young adult in the push only on a phone that switched lock-screen names on', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    await w.api('put', `${API}/auth/devices/current/push-token`, g, { token: 'ExponentPushToken[synthetic-n]', platform: 'android' });
    await sys(() => db().device.update({ where: { id: g.deviceId }, data: { lockScreenNames: true } }));
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    const s = await signInOn(w, phone);
    w.advance(24 * HOURS);
    w.push.sent.length = 0;
    expect((await claim(w, s, h.body.data.handoverCode)).status).toBe(200);
    expect(w.push.sent.map((m) => m.body)).toEqual(["Riya Test's profile was claimed"]);
  });

  it('an invite sent just before the birthday still waits; one sent well before does not', async () => {
    // 2027-01-08 is the birthday; this is 22:00 the evening before in India.
    const w = world('2027-01-07T16:30:00.000Z');
    const g = await named(w, 'Asha Test');
    const pid = await child([g], '2009-01-08');
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    expect(h.body.data.claimableAfter).not.toBeNull();
    const s = await signInOn(w, phone);
    w.advance(3 * HOURS);
    expect((await claim(w, s, h.body.data.handoverCode, '2009-01-08')).body.error.code).toBe('HANDOVER_COOLING_OFF');

    const far = world('2026-12-20T10:00:00.000Z');
    const g2 = await named(far, 'Dev Test');
    const pid2 = await child([g2], '2009-01-08');
    expect((await start(far, g2, pid2, nextPhone())).body.data.claimableAfter).toBeNull();
  });

  it('refuses a claim from a phone a former guardian has signed in on, without using a try or ending the handover', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    // The guardian's own install, signed in on the second number.
    const sameInstall = await signInOn(w, phone, g.installId);
    w.advance(24 * HOURS);
    for (let i = 0; i < 4; i++) {
      const r = await claim(w, sameInstall, h.body.data.handoverCode);
      expect([r.status, r.body.error.code]).toEqual([403, 'CLAIM_NOT_ALLOWED_FROM_THIS_PHONE']);
    }
    expect((await profileOf(pid)).userId).toBeNull();
    expect(await sys(() => db().profileClaim.findFirstOrThrow({ where: { patientProfileId: pid } }))).toMatchObject({ status: 'PENDING', dobCheckAttempts: 0 });
    // Her own phone works.
    expect((await claim(w, await signInOn(w, phone), h.body.data.handoverCode)).status).toBe(200);
  });

  it('refuses the phone of either former guardian, and a guardian claiming with their own account', async () => {
    const w = world();
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const pid = await child([a, b]);
    const phone = nextPhone();
    const h = await start(w, a, pid, phone);
    const onOthers = await signInOn(w, phone, b.installId);
    w.advance(25 * HOURS);
    expect((await claim(w, onOthers, h.body.data.handoverCode)).body.error.code).toBe('CLAIM_NOT_ALLOWED_FROM_THIS_PHONE');
    const h2 = await start(w, a, pid, a.phone);
    const own = await signInOn(w, a.phone);
    w.advance(25 * HOURS);
    expect((await claim(w, own, h2.body.data.handoverCode)).body.error.code).toBe('CLAIM_NOT_ALLOWED_FROM_THIS_PHONE');
    expect((await profileOf(pid)).userId).toBeNull();
    expect((await profileOf(a.pid)).userId).toBe(a.userId);
  });
});

describe('R3-02: one objection each after the birthday', () => {
  it('the second guardian cannot block for ever: the next invite stands after its 24 hours, and both are told', async () => {
    const w = world();
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const pid = await child([a, b]);
    const phone = nextPhone();
    await start(w, a, pid, phone);
    expect((await object(w, b, pid)).status).toBe(200);
    expect(await bell(w, a)).toContain('Dev Test objected to Riya Test');
    w.advance(61);
    const h = await start(w, a, pid, phone);
    expect(await bell(w, b)).toContain('You have used your objection');
    expect((await w.api('get', `${API}/family/children/${pid}/handover`, b)).body.data.canObject).toBe(false);
    const again = await object(w, b, pid);
    expect([again.status, again.body.error.code]).toEqual([409, 'OBJECTION_ALREADY_USED']);
    const s = await signInOn(w, phone);
    expect((await claim(w, s, h.body.data.handoverCode)).body.error.code).toBe('HANDOVER_COOLING_OFF');
    w.advance(24 * HOURS);
    expect((await claim(w, s, h.body.data.handoverCode)).status).toBe(200);
    for (const g of [a, b]) expect(await bell(w, g)).toContain("Riya Test's profile was claimed");
  });

  it('the other guardian keeps their own objection, and objections before the birthday are not counted', async () => {
    const w = world('2026-12-20T10:00:00.000Z');
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const pid = await child([a, b], '2009-01-08');
    await start(w, a, pid, nextPhone());
    expect((await object(w, b, pid)).status).toBe(200);
    w.clock.now = new Date('2027-01-09T10:00:00.000Z');
    const fresh = async (g: Person) => ({ ...g, ...(await w.signIn(g.phone)) });
    const a2 = await fresh(a);
    const b2 = await fresh(b);
    await start(w, a2, pid, nextPhone());
    expect((await object(w, b2, pid)).status).toBe(200);
    await start(w, b2, pid, nextPhone());
    expect((await object(w, a2, pid)).status).toBe(200);
    await start(w, b2, pid, nextPhone());
    expect((await object(w, a2, pid)).body.error.code).toBe('OBJECTION_ALREADY_USED');
  });
});

describe('R3-02: two invites on a contested profile, and a window to object', () => {
  const two = async (w: FamilyWorld) => {
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    return { a, b, pid: await child([a, b]) };
  };
  const refused = (r: { status: number; body: any }) => [r.status, r.body.error?.code];
  const cancel = (w: FamilyWorld, g: Person, pid: string) => w.api('delete', `${API}/family/children/${pid}/handover`, g);

  it('a sole former guardian has no cap, so wrong numbers never strand the profile', async () => {
    const w = world();
    const a = await named(w, 'Asha Test');
    const pid = await child([a]);
    for (let i = 0; i < 4; i++) expect((await start(w, a, pid, nextPhone())).status).toBe(202);
    // The daily limit still holds.
    expect((await start(w, a, pid, nextPhone())).status).toBe(202);
    expect(refused(await start(w, a, pid, nextPhone()))).toEqual([429, 'RATE_LIMITED']);
  });

  it('two guardians with no objection have no cap either', async () => {
    const w = world();
    const { a, pid } = await two(w);
    for (let i = 0; i < 4; i++) expect((await start(w, a, pid, nextPhone())).status).toBe(202);
  });

  it('once objected to, two more invites: a third is refused, to any number, even after closed invites are deleted', async () => {
    const w = world();
    const { a, b, pid } = await two(w);
    const phone = nextPhone();
    await start(w, a, pid, phone);
    expect((await object(w, b, pid)).status).toBe(200);
    expect((await start(w, a, pid, phone)).status).toBe(202);
    expect((await cancel(w, a, pid)).status).toBe(200);
    expect((await start(w, a, pid, phone)).status).toBe(202);
    expect(refused(await start(w, a, pid, nextPhone()))).toEqual([409, 'INVITE_LIMIT_REACHED']);
    // The pending one is not replaced by the refused start.
    expect(await sys(() => db().profileClaim.count({ where: { patientProfileId: pid, status: 'PENDING' } }))).toBe(1);
    expect((await cancel(w, a, pid)).status).toBe(200);
    await sys(() => db().profileClaim.deleteMany({ where: { patientProfileId: pid } }));
    expect(refused(await start(w, a, pid, phone))).toEqual([409, 'INVITE_LIMIT_REACHED']);
    // The one who objected is not capped.
    for (let i = 0; i < 3; i++) expect((await start(w, b, pid, nextPhone())).status).toBe(202);
  });

  it('the blocking loop ends: after its objection and two invites a guardian can hold the other out no longer', async () => {
    const w = world();
    const { a, b, pid } = await two(w);
    await start(w, b, pid, nextPhone());
    expect((await object(w, a, pid)).status).toBe(200);
    expect((await start(w, b, pid, nextPhone())).status).toBe(202);
    expect(refused(await object(w, a, pid))).toEqual([409, 'OBJECTION_ALREADY_USED']);
    expect((await start(w, b, pid, nextPhone())).status).toBe(202);
    w.advance(14 * 24 * HOURS + 60);
    const a2 = { ...a, ...(await w.signIn(a.phone)) };
    const b2 = { ...b, ...(await w.signIn(b.phone)) };
    expect(refused(await start(w, b2, pid, nextPhone()))).toEqual([409, 'INVITE_LIMIT_REACHED']);
    const phone = nextPhone();
    await start(w, a2, pid, phone);
    expect((await object(w, b2, pid)).status).toBe(200);
    const h = await start(w, a2, pid, phone);
    expect(h.status).toBe(202);
    const s = await signInOn(w, phone);
    w.advance(24 * HOURS);
    expect((await claim(w, s, h.body.data.handoverCode)).status).toBe(200);
  });

  it('a guardian left alone is no longer capped', async () => {
    const w = world();
    const { a, b, pid } = await two(w);
    await start(w, a, pid, nextPhone());
    await object(w, b, pid);
    await start(w, a, pid, nextPhone());
    await start(w, a, pid, nextPhone());
    expect(refused(await start(w, a, pid, nextPhone()))).toEqual([409, 'INVITE_LIMIT_REACHED']);
    await sys(() => db().profileGrant.deleteMany({ where: { patientProfileId: pid, granteeUserId: b.userId } }));
    expect((await start(w, a, pid, nextPhone())).status).toBe(202);
  });

  it('an invite whose 24 hours passed can no longer be objected to, and its starter can still cancel it', async () => {
    const w = world();
    const { a, b, pid } = await two(w);
    await start(w, a, pid, nextPhone());
    w.advance(24 * HOURS + 60);
    const b2 = { ...b, ...(await w.signIn(b.phone)) };
    expect((await w.api('get', `${API}/family/children/${pid}/handover`, b2)).body.data.canObject).toBe(false);
    expect(refused(await object(w, b2, pid))).toEqual([409, 'OBJECTION_WINDOW_CLOSED']);
    const a2 = { ...a, ...(await w.signIn(a.phone)) };
    expect((await cancel(w, a2, pid)).status).toBe(200);
  });
});

describe('follow-ups: invitesLeft and claimAvailable on the account', () => {
  const ended = async (w: FamilyWorld, g: Person) => (await w.api('get', `${API}/family/managed`, g)).body.data.endedAtEighteen[0];
  const account = async (w: FamilyWorld, s: { token: string }) => (await w.api('get', `${API}/auth/account`, s)).body.data;

  it('invitesLeft is null until the guardian is objected to, then counts down to 0, and null again when left alone', async () => {
    const w = world();
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const pid = await child([a, b]);
    await start(w, a, pid, nextPhone());
    expect((await ended(w, a)).invitesLeft).toBeNull();
    expect((await object(w, b, pid)).status).toBe(200);
    expect((await ended(w, a)).invitesLeft).toBe(2);
    // The one who objected is not capped.
    expect((await ended(w, b)).invitesLeft).toBeNull();
    await start(w, a, pid, nextPhone());
    expect((await ended(w, a)).invitesLeft).toBe(1);
    await start(w, a, pid, nextPhone());
    expect((await ended(w, a)).invitesLeft).toBe(0);
    await sys(() => db().profileGrant.deleteMany({ where: { patientProfileId: pid, granteeUserId: b.userId } }));
    expect((await ended(w, a)).invitesLeft).toBeNull();
  });

  it('an already signed-in person sees claimAvailable on GET /auth/account while an invite waits', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const s = await signInOn(w, phone);
    expect(await account(w, s)).not.toHaveProperty('claimAvailable');
    const h = await start(w, g, pid, phone);
    expect((await account(w, s)).claimAvailable).toBe(true);
    expect(await account(w, g)).not.toHaveProperty('claimAvailable');
    w.advance(24 * HOURS);
    expect((await claim(w, s, h.body.data.handoverCode)).status).toBe(200);
  });

  it('stops saying so once the handover is cancelled or has expired', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const s = await signInOn(w, phone);
    await start(w, g, pid, phone);
    await w.api('delete', `${API}/family/children/${pid}/handover`, g);
    expect(await account(w, s)).not.toHaveProperty('claimAvailable');
    await start(w, g, pid, phone);
    await sys(() => db().profileClaim.updateMany({ where: { patientProfileId: pid, status: 'PENDING' }, data: { expiresAt: new Date(0) } }));
    expect(await account(w, s)).not.toHaveProperty('claimAvailable');
  });

  it('the claim it leads to is still refused on a guardian phone, and for an account that holds health data', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    const onGuardians = await signInOn(w, phone, g.installId);
    w.advance(24 * HOURS);
    expect((await account(w, onGuardians)).claimAvailable).toBe(true);
    expect((await claim(w, onGuardians, h.body.data.handoverCode)).body.error.code).toBe('CLAIM_NOT_ALLOWED_FROM_THIS_PHONE');
    const own = await signInOn(w, phone);
    const user = await sys(() => db().user.findFirstOrThrow({ where: { phoneE164: phone }, include: { patientProfile: true } }));
    await sys(() => db().allergy.create({ data: { patientProfileId: user.patientProfile!.id, allergenAsTyped: 'Testallergen' } as any }));
    expect((await claim(w, own, h.body.data.handoverCode)).body.error.code).toBe('CLAIM_ACCOUNT_EXISTS');
    expect((await profileOf(pid)).userId).toBeNull();
    expect(await account(w, own)).not.toHaveProperty('claimAvailable');
  });
});

describe('R3-03: finished sign-up details give way to the claimed profile', () => {
  const account = (w: FamilyWorld, s: { token: string }) => w.api('put', `${API}/auth/account`, s, { fullName: 'Riya Own', dateOfBirth: '2007-02-02', gender: 'OTHER', healthDataConsentVersion: '2026-11-health-data-v1' });

  it('claims after completing S03 through the app route, when the account holds no health data', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    const s = await signInOn(w, phone);
    expect((await account(w, s)).status).toBe(200);
    w.advance(24 * HOURS);
    const r = await claim(w, s, h.body.data.handoverCode);
    expect(r.status).toBe(200);
    expect(await profileOf(pid)).toMatchObject({ kind: 'SELF', fullName: 'Riya Test', gender: 'FEMALE', dateOfBirth: new Date(DOB) });
    const user = await sys(() => db().user.findUniqueOrThrow({ where: { phoneE164: phone }, include: { patientProfile: true } }));
    expect(user.patientProfile!.id).toBe(pid);
  });

  it('is still refused when the account holds health data', async () => {
    const w = world();
    const g = await named(w, 'Asha Test');
    const pid = await child([g]);
    const phone = nextPhone();
    const h = await start(w, g, pid, phone);
    const s = await signInOn(w, phone);
    expect((await account(w, s)).status).toBe(200);
    expect((await w.api('post', `${API}/courses`, s, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } })).status).toBe(201);
    w.advance(24 * HOURS);
    const r = await claim(w, s, h.body.data.handoverCode);
    expect([r.status, r.body.error.code]).toEqual([409, 'CLAIM_ACCOUNT_EXISTS']);
    expect((await profileOf(pid)).userId).toBeNull();
  });
});

describe('R3-07: requests made before the reviewer account existed', () => {
  const NUMBER = '+919876599002';
  const CODE = '482913';
  const reviewerWorld = () =>
    buildFamilyWorld({ childSwitch: true, now: '2026-12-19T10:00:00.000Z', reviewer: { number: NUMBER, codeHash: new KeyedHasher(env.OTP_HMAC_SECRET).hash('reviewer_code', CODE), until: new Date('2026-12-29T10:00:00.000Z') } });
  async function reviewerSignIn(w: FamilyWorld) {
    const installId = crypto.randomUUID();
    const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone: NUMBER, installId, termsVersion: TERMS });
    const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: CODE, device: { installId, name: 'Review phone', platform: 'android' } });
    return { token: v.body.data.accessToken as string, installId, claimAvailable: v.body.data.claimAvailable === true };
  }

  it('are not attached to it: no grant, nothing incoming, no claim', async () => {
    const w = reviewerWorld();
    const adult = await named(w, 'Asha Test');
    const pid = await child([adult], '2016-03-04');
    const grownPid = await child([adult]);
    expect((await w.api('post', `${API}/family/requests`, adult, { phone: NUMBER, accessLevel: 'FULL' })).status).toBe(202);
    expect((await w.api('post', `${API}/family/children/${pid}/guardians`, adult, { phone: NUMBER })).status).toBe(202);
    expect((await start(w, adult, grownPid, NUMBER)).status).toBe(202);
    const me = await reviewerSignIn(w);
    expect(me.claimAvailable).toBe(false);
    expect((await w.api('get', `${API}/family/requests/incoming`, me)).body.data).toEqual([]);
    const user = await sys(() => db().user.findUniqueOrThrow({ where: { phoneE164: NUMBER }, include: { patientProfile: true } }));
    expect(await sys(() => db().profileGrant.count({ where: { OR: [{ granteeUserId: user.id }, { patientProfileId: user.patientProfile!.id }] } }))).toBe(0);

    // A grant that was attached before this rule can never be allowed by the reviewer.
    const old = await sys(() => db().profileGrant.create({ data: { patientProfileId: user.patientProfile!.id, granteeUserId: adult.userId, role: 'MANAGER', accessLevel: 'FULL', status: 'PENDING', grantedByUserId: adult.userId, expiresAt: new Date('2026-12-25T00:00:00Z') } }));
    expect((await w.api('get', `${API}/family/requests/incoming`, me)).body.data).toEqual([]);
    expect((await w.api('post', `${API}/family/requests/${old.id}/consent/code`, me, { installId: me.installId })).status).toBe(404);
    expect((await w.api('post', `${API}/family/requests/${old.id}/consent`, me, { requestId: crypto.randomUUID(), code: '123456', noticeVersion: NOTICE })).status).toBe(404);
  });
});
