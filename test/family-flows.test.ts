/**
 * Phase 12 B2: consent, invites, revoke and the lists for profiles managed by another user. Real phone sign-in, real codes
 * through the in-memory sender. Synthetic people only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, buildFamilyWorld, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});

const db = () => getPrismaClient();
const grantRow = (id: string) => sys(() => db().profileGrant.findUniqueOrThrow({ where: { id } }));
const events = (grantId: string) => sys(async () => (await db().profileGrantEvent.findMany({ where: { grantId }, orderBy: { createdAt: 'asc' } })).map((e) => e.event));

async function trio(w: FamilyWorld) {
  const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
  const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
  const ravi = await w.signIn(nextPhone(), { name: 'Ravi Test' });
  return { mom, asha, ravi };
}
const todayAs = (w: FamilyWorld, who: Person, pid: string) => w.api('get', `${API}/today`, who, undefined, pid);

describe('Phase 12 B2: adult consent', () => {
  it('request, code to the adult own number, allow: the grant is ACTIVE with a dated receipt, and access starts', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const req = await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'VIEW' });
    expect(req.status).toBe(202);
    // Pending: no access yet.
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);

    const incoming = await w.api('get', `${API}/family/requests/incoming`, mom);
    expect(incoming.body.data).toHaveLength(1);
    expect(incoming.body.data[0]).toMatchObject({ role: 'MANAGER', accessLevel: 'VIEW', requester: { name: 'Asha Test' } });
    const grantId = incoming.body.data[0].grantId;
    // The bell item is on Mom's profile and offers Allow / Decline.
    const feed = await w.api('get', `${API}/notifications`, mom, undefined, mom.pid);
    const item = feed.body.data.attention.find((n: any) => n.type === 'family_request');
    expect(item).toMatchObject({ title: 'Asha Test wants to manage your profile', detail: 'View only', actions: ['allow', 'decline'], opens: 'family_request' });

    const sentBefore = w.wa.sent.length;
    const { requestId, code } = await w.codeFor(mom, grantId);
    // The code went to MOM's number, not the manager's.
    expect(w.wa.sent.slice(sentBefore).map((m) => m.phoneE164)).toEqual([mom.phone]);
    const ok = await w.api('post', `${API}/family/requests/${grantId}/consent`, mom, { requestId, code, noticeVersion: NOTICE });
    expect(ok.status).toBe(200);
    const g = await grantRow(grantId);
    expect(g).toMatchObject({ status: 'ACTIVE', consentMethod: 'ADULT_OTP', consentNoticeVersion: NOTICE, consentedByUserId: mom.userId, accessLevel: 'VIEW' });
    expect(g.consentOtpVerifiedAt).not.toBeNull();
    expect(await events(grantId)).toEqual(['REQUESTED', 'CONSENTED']);
    expect((await todayAs(w, asha, mom.pid)).status).toBe(200);
    // The request item is done once answered.
    const after = await w.api('get', `${API}/notifications`, mom, undefined, mom.pid);
    expect(after.body.data.attention.some((n: any) => n.type === 'family_request')).toBe(false);
  });

  it('the reply is identical whether or not the number is registered, and the unregistered invite stores no plain number', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const stranger = nextPhone();
    const a = await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    const b = await w.api('post', `${API}/family/requests`, asha, { phone: stranger, accessLevel: 'FULL' });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    const norm = (r: any) => ({ ...r.body.data, requestId: 'x' });
    expect(norm(a)).toEqual(norm(b));
    expect(Object.keys(a.body.data).sort()).toEqual(Object.keys(b.body.data).sort());
    expect(a.body.data.message).toBe("If they use Ayoreni, they'll get a request. Otherwise you can send an invite.");
    expect(a.body.data.shareText).toContain('Asha Test');
    const invites = await sys(() => db().profileInvite.findMany({ orderBy: { createdAt: 'asc' } }));
    expect(invites).toHaveLength(2);
    expect(invites[1]).toMatchObject({ kind: 'ADULT_MANAGE', status: 'PENDING', phoneMasked: expect.stringMatching(/^\+91 •••••\d{4}$/) });
    expect(JSON.stringify(invites)).not.toContain(stranger);
    expect(JSON.stringify(invites)).not.toContain(stranger.slice(3));
    // A pending grant exists only for the registered number.
    expect(await sys(() => db().profileGrant.count())).toBe(1);
    // Asha's own number, or a number with a waiting request already: still the same reply.
    const self = await w.api('post', `${API}/family/requests`, asha, { phone: asha.phone, accessLevel: 'FULL' });
    expect(self.status).toBe(202);
    expect(await sys(() => db().profileGrant.count())).toBe(1);
    // Bad numbers say so (nothing to do with registration).
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: '123', accessLevel: 'FULL' })).status).toBe(400);
  });

  it('an invite becomes a pending request when that number signs up, and a share text is returned (no SMS sent by the server)', async () => {
    const w = buildFamilyWorld();
    const { asha } = await trio(w);
    const newcomer = nextPhone();
    const sentBefore = w.wa.sent.length;
    const req = await w.api('post', `${API}/family/requests`, asha, { phone: newcomer, accessLevel: 'FULL' });
    expect(req.body.data.shareText).toMatch(/Open Ayoreni/);
    expect(w.wa.sent.length).toBe(sentBefore);
    const managed = await w.api('get', `${API}/family/managed`, asha);
    expect(managed.body.data.sentRequests).toHaveLength(1);
    expect(managed.body.data.sentRequests[0]).toMatchObject({ kind: 'ADULT_MANAGE', accessLevel: 'FULL', phoneMasked: expect.stringContaining('•••••') });

    const nina = await w.signIn(newcomer, { name: 'Nina Test' });
    const incoming = await w.api('get', `${API}/family/requests/incoming`, nina);
    expect(incoming.body.data).toHaveLength(1);
    expect(incoming.body.data[0].requester.name).toBe('Asha Test');
    const g = await grantRow(incoming.body.data[0].grantId);
    expect(g).toMatchObject({ status: 'PENDING', granteeUserId: asha.userId, patientProfileId: nina.pid });
  });

  it('decline needs no code and ends the request; the requester is not told (v1.3)', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    const grantId = (await w.api('get', `${API}/family/requests/incoming`, mom)).body.data[0].grantId;
    const d = await w.api('post', `${API}/family/requests/${grantId}/decline`, mom);
    expect(d.status).toBe(200);
    expect(await grantRow(grantId)).toMatchObject({ status: 'REVOKED', endReason: 'DECLINED' });
    expect(await events(grantId)).toEqual(['REQUESTED', 'DECLINED']);
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);
    const feed = await w.api('get', `${API}/notifications`, asha, undefined, asha.pid);
    expect(JSON.stringify(feed.body.data)).not.toContain('declined');
    // Closed: a second answer is refused.
    expect((await w.api('post', `${API}/family/requests/${grantId}/decline`, mom)).status).toBe(409);
  });

  it('only the adult can answer: the requester and strangers get 404', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, ravi } = await trio(w);
    await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    const grantId = (await w.api('get', `${API}/family/requests/incoming`, mom)).body.data[0].grantId;
    for (const who of [asha, ravi]) {
      expect((await w.api('post', `${API}/family/requests/${grantId}/decline`, who)).status).toBe(404);
      expect((await w.api('post', `${API}/family/requests/${grantId}/consent/code`, who, { installId: who.installId })).status).toBe(404);
      expect((await w.api('post', `${API}/family/requests/${grantId}/consent`, who, { requestId: grantId, code: '123456', noticeVersion: NOTICE })).status).toBe(404);
    }
    expect((await grantRow(grantId)).status).toBe('PENDING');
  });

  it('an expired request cannot be allowed', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    const grantId = (await w.api('get', `${API}/family/requests/incoming`, mom)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(mom, grantId);
    w.advance(8 * 86_400);
    const r = await w.api('post', `${API}/family/requests/${grantId}/consent`, mom, { requestId, code, noticeVersion: NOTICE });
    expect(r.status).toBe(410);
    expect(r.body.error.code).toBe('REQUEST_EXPIRED');
    expect(await grantRow(grantId)).toMatchObject({ status: 'EXPIRED', endReason: 'REQUEST_EXPIRED' });
    expect((await w.api('get', `${API}/family/requests/incoming`, mom)).body.data).toEqual([]);
  });
});

describe('Phase 12 B2: consent code misuse', () => {
  async function pending(w: FamilyWorld, manager: Person, owner: Person) {
    await w.api('post', `${API}/family/requests`, manager, { phone: owner.phone, accessLevel: 'FULL' });
    const list = (await w.api('get', `${API}/family/requests/incoming`, owner)).body.data;
    return list[0].grantId as string;
  }

  it('a code for one grant cannot confirm another (subject), and a wrong user cannot use it', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, ravi } = await trio(w);
    const g1 = await pending(w, asha, mom);
    const g2 = await pending(w, ravi, mom);
    const { requestId, code } = await w.codeFor(mom, g1);
    const wrongSubject = await w.api('post', `${API}/family/requests/${g2}/consent`, mom, { requestId, code, noticeVersion: NOTICE });
    expect(wrongSubject.status).toBe(404);
    expect((await grantRow(g2)).status).toBe('PENDING');
    // The code is still good for its own grant (a refused attempt used no try).
    expect((await w.api('post', `${API}/family/requests/${g1}/consent`, mom, { requestId, code, noticeVersion: NOTICE })).status).toBe(200);
    // A code of another purpose (a sign-in code) is not a consent code.
    const other = await w.signIn(nextPhone(), { name: 'Other Test' });
    const otp = await sys(() => db().otpRequest.findFirst({ where: { phoneE164: other.phone } }));
    const g3 = await pending(w, asha, ravi);
    const bad = await w.api('post', `${API}/family/requests/${g3}/consent`, ravi, { requestId: otp!.id, code: '000000', noticeVersion: NOTICE });
    expect(bad.status).toBe(404);
  });

  it('wrong codes lock after three tries; an expired code is refused; a code works once', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const g = await pending(w, asha, mom);
    const { requestId, code } = await w.codeFor(mom, g);
    const wrong = code === '111111' ? '222222' : '111111';
    const t1 = await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId, code: wrong, noticeVersion: NOTICE });
    expect(t1.status).toBe(400);
    expect(t1.body.error.details.attemptsLeft).toBe(2);
    await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId, code: wrong, noticeVersion: NOTICE });
    const t3 = await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId, code: wrong, noticeVersion: NOTICE });
    expect(t3.status).toBe(429);
    // Locked: even the right code is refused now.
    expect((await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId, code, noticeVersion: NOTICE })).status).toBe(429);
    expect((await grantRow(g)).status).toBe('PENDING');

    // Expired.
    w.advance(61);
    const second = await w.codeFor(mom, g);
    w.advance(11 * 60);
    const exp = await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId: second.requestId, code: second.code, noticeVersion: NOTICE });
    expect(exp.status).toBe(410);

    // Reuse: a code that raised a level cannot raise it again.
    const third = await w.codeFor(mom, g);
    expect((await w.api('post', `${API}/family/requests/${g}/consent`, mom, { requestId: third.requestId, code: third.code, noticeVersion: NOTICE })).status).toBe(200);
    await w.api('patch', `${API}/family/access/${g}`, mom, { accessLevel: 'VIEW' });
    const up = await w.codeFor(mom, g);
    const raise = await w.api('patch', `${API}/family/access/${g}`, mom, { accessLevel: 'FULL', requestId: up.requestId, code: up.code });
    expect(raise.status).toBe(200);
    await w.api('patch', `${API}/family/access/${g}`, mom, { accessLevel: 'VIEW' });
    const reuse = await w.api('patch', `${API}/family/access/${g}`, mom, { accessLevel: 'FULL', requestId: up.requestId, code: up.code });
    expect(reuse.status).toBe(410);
    expect((await grantRow(g)).accessLevel).toBe('VIEW');
    // Raising with no code is refused; lowering needs none.
    expect((await w.api('patch', `${API}/family/access/${g}`, mom, { accessLevel: 'FULL' })).status).toBe(400);
  });

  it('the code limits of sign-in apply: a second code inside 30 seconds is refused', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const g = await pending(w, asha, mom);
    const first = await w.api('post', `${API}/family/requests/${g}/consent/code`, mom, { installId: mom.installId });
    expect(first.status).toBe(200);
    const second = await w.api('post', `${API}/family/requests/${g}/consent/code`, mom, { installId: mom.installId });
    expect(second.status).toBe(429);
    expect(second.body.error.details.reason).toBe('RESEND_TOO_SOON');
  });
});

describe('Phase 12 B2: limits', () => {
  it('a sixth managed profile is refused, also under concurrent requests (row lock)', async () => {
    const w = buildFamilyWorld();
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    // Two active links already.
    for (let i = 0; i < 2; i++) {
      const owner = await w.signIn(nextPhone(), { name: `Owner ${i} Test` });
      await w.link(asha, owner);
    }
    const numbers = Array.from({ length: 6 }, () => nextPhone());
    const results = await Promise.all(numbers.map((phone) => w.api('post', `${API}/family/requests`, asha, { phone, accessLevel: 'VIEW' })));
    expect(results.filter((r) => r.status === 202)).toHaveLength(3);
    const refused = results.filter((r) => r.status === 409);
    expect(refused).toHaveLength(3);
    expect(refused[0]!.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
    expect(await sys(() => db().profileInvite.count({ where: { inviterUserId: asha.userId, status: 'PENDING' } }))).toBe(3);
  });

  it('the limit is also held at the moment of consent', async () => {
    const w = buildFamilyWorld();
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const owners: Person[] = [];
    for (let i = 0; i < 6; i++) owners.push(await w.signIn(nextPhone(), { name: `Owner ${i} Test` }));
    // Five waiting requests would be refused at the sixth, so build them as grants directly and let consent be the gate.
    for (const o of owners) {
      await sys(() => db().profileGrant.create({ data: { patientProfileId: o.pid, granteeUserId: asha.userId, role: 'MANAGER', accessLevel: 'VIEW', status: 'PENDING', grantedByUserId: asha.userId, expiresAt: new Date(w.clock.now.getTime() + 86_400_000) } }));
    }
    let ok = 0;
    let refused = 0;
    for (const o of owners) {
      const gid = (await w.api('get', `${API}/family/requests/incoming`, o)).body.data[0].grantId;
      const { requestId, code } = await w.codeFor(o, gid);
      const r = await w.api('post', `${API}/family/requests/${gid}/consent`, o, { requestId, code, noticeVersion: NOTICE });
      if (r.status === 200) ok++;
      else {
        refused++;
        expect(r.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
      }
    }
    expect([ok, refused]).toEqual([5, 1]);
  });

  it('too many requests in a day is 429; a number with many waiting requests quietly adds nothing, with the same reply', async () => {
    const w = buildFamilyWorld();
    const target = nextPhone();
    const people = [];
    for (let i = 0; i < 4; i++) people.push(await w.signIn(nextPhone(), { name: `Req ${i} Test` }));
    const replies = [];
    for (const p of people) replies.push(await w.api('post', `${API}/family/requests`, p, { phone: target, accessLevel: 'VIEW' }));
    expect(replies.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    expect(await sys(() => db().profileInvite.count({ where: { status: 'PENDING' } }))).toBe(3);

    const asha = people[0]!;
    // Ten requests (the first above counts) is the daily limit.
    for (let i = 0; i < 9; i++) {
      // Cancel as we go so the 5-profile limit does not hide the rate limit.
      const r = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
      expect(r.status).toBe(202);
      await w.api('delete', `${API}/family/requests/${r.body.data.requestId}`, asha);
    }
    const over = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('Phase 12 B2: revoke and lists', () => {
  it('the owner removes a manager: the very next request is 404 with the same token, with events and an audit row', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const grantId = await w.link(asha, mom, 'FULL');
    expect((await todayAs(w, asha, mom.pid)).status).toBe(200);
    const access = await w.api('get', `${API}/family/access`, mom);
    expect(access.body.data.isOwner).toBe(true);
    expect(access.body.data.entries[0]).toMatchObject({ grantId, name: 'Asha Test', accessLevel: 'FULL', alertLevel: 'ALL', status: 'ACTIVE', canChange: true, canRemove: true });
    const rm = await w.api('delete', `${API}/family/access/${grantId}`, mom);
    expect(rm.status).toBe(200);
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);
    expect(await grantRow(grantId)).toMatchObject({ status: 'REVOKED', endReason: 'REMOVED_BY_OWNER', revokedByUserId: mom.userId });
    expect(await events(grantId)).toEqual(['REQUESTED', 'CONSENTED', 'REVOKED']);
    const audit = await sys(() => db().auditEvent.findMany({ where: { resourceId: grantId }, orderBy: { createdAt: 'asc' } }));
    expect(audit.map((a) => a.action)).toEqual(['FAMILY_REQUEST_SENT', 'FAMILY_GRANT_CONSENTED', 'FAMILY_GRANT_REVOKED']);
    expect(audit.every((a) => a.patientProfileId === mom.pid)).toBe(true);
    // Asha is told; a second removal is 404.
    expect(JSON.stringify((await w.api('get', `${API}/notifications`, asha, undefined, asha.pid)).body.data)).toContain("Your access to Mom Test's profile was removed");
    expect((await w.api('delete', `${API}/family/access/${grantId}`, mom)).status).toBe(404);
  });

  it('the manager stops managing: 404 on the next request, the owner is told, and only the grantee can', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, ravi } = await trio(w);
    const grantId = await w.link(asha, mom);
    expect((await w.api('delete', `${API}/family/grants/${grantId}`, ravi)).status).toBe(404);
    expect((await w.api('delete', `${API}/family/grants/${grantId}`, mom)).status).toBe(404);
    const managed = await w.api('get', `${API}/family/managed`, asha);
    expect(managed.body.data.profiles[0]).toMatchObject({ grantId, profileId: mom.pid, name: 'Mom Test', role: 'MANAGER', accessLevel: 'FULL', alertLevel: 'ALL', status: 'ACTIVE', available: true });
    expect(managed.body.data.limits).toEqual({ maxProfiles: 5, used: 1, canAdd: true });
    expect((await w.api('delete', `${API}/family/grants/${grantId}`, asha)).status).toBe(200);
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);
    expect(await grantRow(grantId)).toMatchObject({ status: 'REVOKED', endReason: 'STOPPED_BY_MANAGER' });
    expect(JSON.stringify((await w.api('get', `${API}/notifications`, mom, undefined, mom.pid)).body.data)).toContain('Asha Test stopped managing your profile');
    expect((await w.api('get', `${API}/family/managed`, asha)).body.data.profiles).toEqual([]);
  });

  it('a waiting request can be withdrawn by the one who sent it', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, ravi } = await trio(w);
    const r = await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    expect((await w.api('delete', `${API}/family/requests/${r.body.data.requestId}`, ravi)).status).toBe(404);
    expect((await w.api('delete', `${API}/family/requests/${r.body.data.requestId}`, asha)).status).toBe(200);
    expect((await w.api('get', `${API}/family/requests/incoming`, mom)).body.data).toEqual([]);
    expect(await sys(() => db().profileGrant.findFirst())).toMatchObject({ status: 'REVOKED', endReason: 'STOPPED_BY_MANAGER' });
  });

  it('the owner can see what managers did: who, an action code and when, and nothing about health', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom, 'FULL');
    const course = await w.api('post', `${API}/courses`, asha, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } }, mom.pid);
    expect(course.status).toBe(201);
    const list = await w.api('get', `${API}/family/access/activity`, mom);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(0);
    for (const row of list.body.data) expect(Object.keys(row).sort()).toEqual(['action', 'actorId', 'actorName', 'at', 'isYou', 'label']);
    expect(list.body.data.some((r: any) => r.actorName === 'Asha Test' && r.isYou === false)).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('Testmed');
    // Only the owner of a profile reads its activity: Asha gets her own (none from Mom's profile).
    const mine = await w.api('get', `${API}/family/access/activity`, asha);
    expect(JSON.stringify(mine.body)).not.toContain('Testmed');
  });

  it('with the family switch off every family route is 404', async () => {
    const w = buildFamilyWorld({ familyEnabled: false });
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    for (const [m, u] of [['get', '/family/managed'], ['get', '/family/requests/incoming'], ['get', '/family/access']] as const) {
      expect((await w.api(m, `${API}${u}`, asha)).status).toBe(404);
    }
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'FULL' })).status).toBe(404);
  });

  it('family routes act on the caller own login: another profile in X-Profile-Id is 404', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom);
    expect((await w.api('get', `${API}/family/managed`, asha, undefined, mom.pid)).status).toBe(404);
    expect((await w.api('get', `${API}/family/managed`, asha, undefined, asha.pid)).status).toBe(200);
  });

  it('an owner who is deactivated gives managers no access, and the manager list says so', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom);
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'DEACTIVATED' } }));
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);
    expect((await w.api('get', `${API}/family/managed`, asha)).body.data.profiles[0].available).toBe(false);
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'PENDING_DELETION' } }));
    expect((await todayAs(w, asha, mom.pid)).status).toBe(404);
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'ACTIVE' } }));
    expect((await todayAs(w, asha, mom.pid)).status).toBe(200);
  });
});
