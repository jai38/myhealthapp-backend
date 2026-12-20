/**
 * Phase 12 B2: child profiles, second guardian, turning 18, lifecycle and alerts. Real phone sign-in; synthetic people only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, TERMS, buildFamilyWorld, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { FamilyAlerts, timeLabel } from '../src/modules/family/alerts.js';
import { runAsSystem } from '../src/modules/persistence/patient-context.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const grantRow = (id: string) => sys(() => db().profileGrant.findUniqueOrThrow({ where: { id } }));

async function guardian(w: FamilyWorld, name = 'Asha Test') {
  return w.signIn(nextPhone(), { name });
}

/** Child creation end to end through the API. */
async function makeChild(w: FamilyWorld, g: Person, over: Record<string, unknown> = {}) {
  w.advance(601);
  const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
  if (c.status !== 200) throw new Error(`child code ${c.status} ${JSON.stringify(c.body)}`);
  w.advance(31);
  const body = {
    fullName: 'Riya Test',
    dateOfBirth: '2016-03-04',
    gender: 'FEMALE',
    guardianDeclaration: true,
    noticeVersion: NOTICE,
    requestId: c.body.data.requestId,
    code: w.wa.lastCodeFor(g.phone),
    ...over,
  };
  return w.api('post', `${API}/family/children`, g, body);
}

describe('Phase 12 B2: child profiles (switch on and off)', () => {
  it('switch off: creation and its code are 404; the owner of nothing is hurt', async () => {
    const w = buildFamilyWorld({ childSwitch: false });
    const g = await guardian(w);
    expect((await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId })).status).toBe(404);
    const r = await w.api('post', `${API}/family/children`, g, { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: g.installId, code: '123456' });
    expect(r.status).toBe(404);
    expect(await sys(() => db().patientProfile.count({ where: { kind: 'DEPENDENT' } }))).toBe(0);
  });

  it('switch on: a guardian OTP and a declaration create a dependent with an ACTIVE guardian grant and a dated receipt', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const r = await makeChild(w, g);
    expect(r.status).toBe(201);
    const { profileId, grantId } = r.body.data;
    const p = await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: profileId } }));
    expect(p).toMatchObject({ userId: null, kind: 'DEPENDENT', createdByUserId: g.userId, fullName: 'Riya Test', aiReadingEnabled: false });
    expect(p.profileCompletedAt).not.toBeNull();
    expect(await sys(() => db().patientAccess.count({ where: { patientProfileId: profileId } }))).toBe(0);
    expect(await grantRow(grantId)).toMatchObject({ role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentNoticeVersion: NOTICE, consentedByUserId: g.userId });
    const ev = await sys(() => db().profileGrantEvent.findMany({ where: { grantId } }));
    expect(ev.map((e) => e.event)).toEqual(['CONSENTED']);
    expect(ev[0]!.otpVerifiedAt).not.toBeNull();
    // The guardian can act on the child; the child has no login and no phone.
    expect((await w.api('get', `${API}/today`, g, undefined, profileId)).status).toBe(200);
    const managed = await w.api('get', `${API}/family/managed`, g);
    expect(managed.body.data.profiles[0]).toMatchObject({ kind: 'DEPENDENT', role: 'GUARDIAN', name: 'Riya Test', dependent: { aiReadingEnabled: false, guardianCount: 1, soleGuardian: true, canHandOver: false } });
  });

  it('refuses 18 or over, a missing declaration, a wrong code, and a code reused', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    expect((await makeChild(w, g, { dateOfBirth: '2008-12-19' })).status).toBe(422); // turns 18 today
    expect((await makeChild(w, g, { dateOfBirth: '2027-01-01' })).status).toBe(400);
    expect((await makeChild(w, g, { guardianDeclaration: false })).status).toBe(400);
    w.advance(61);
    expect((await makeChild(w, g, { code: '000000' })).status).toBe(400);
    expect(await sys(() => db().patientProfile.count({ where: { kind: 'DEPENDENT' } }))).toBe(0);
    // A good code works once.
    w.advance(61);
    const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
    w.advance(31);
    const body = { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(g.phone) };
    expect((await w.api('post', `${API}/family/children`, g, body)).status).toBe(201);
    expect((await w.api('post', `${API}/family/children`, g, body)).status).toBe(410);
    expect(await sys(() => db().patientProfile.count({ where: { kind: 'DEPENDENT' } }))).toBe(1);
  });

  it('a code for adult consent cannot create a child, and a child code cannot consent to a grant', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    await w.api('post', `${API}/family/requests`, mom, { phone: g.phone, accessLevel: 'VIEW' });
    const grantId = (await w.api('get', `${API}/family/requests/incoming`, g)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(g, grantId);
    const r = await w.api('post', `${API}/family/children`, g, { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId, code });
    expect(r.status).toBe(404);
  });

  it('switch off later: existing children stay reachable and manageable; only new ones are blocked', async () => {
    const on = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(on);
    const child = (await makeChild(on, g)).body.data.profileId;
    // Same database, same people, new app with the switch off.
    const off = buildFamilyWorld({ childSwitch: false });
    expect((await off.api('get', `${API}/today`, g, undefined, child)).status).toBe(200);
    expect((await off.api('get', `${API}/family/managed`, g)).body.data.profiles).toHaveLength(1);
    expect((await off.api('put', `${API}/family/children/${child}/ai-reading`, g, { enabled: true })).status).toBe(200);
    expect((await off.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId })).status).toBe(404);
  });

  it('under-18 sign-up is still refused (A04 regression)', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const kid = await w.signIn(nextPhone(), { complete: false, name: 'Kid Test' });
    const r = await request(w.app).put(`${API}/auth/account`).set('Authorization', `Bearer ${kid.token}`).send({ fullName: 'Kid Test', dateOfBirth: '2015-01-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });

  it('the AI reading switch is the guardian\'s, off by default, and decides reading for the child', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const child = (await makeChild(w, g)).body.data.profileId;
    expect((await w.api('put', `${API}/family/children/${child}/ai-reading`, mom, { enabled: true })).status).toBe(404);
    const on = await w.api('put', `${API}/family/children/${child}/ai-reading`, g, { enabled: true });
    expect(on.status).toBe(200);
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: child } }))).aiReadingEnabled).toBe(true);
    const audit = await sys(() => db().auditEvent.findMany({ where: { action: 'DEPENDENT_AI_READING_CHANGED' } }));
    expect(audit).toHaveLength(1);
    // The reading service honours the profile's switch, not the guardian's own consent.
    const { ReadingService } = await import('../src/modules/records/reading-service.js');
    const svc = new ReadingService(db(), w.storage as any, { provider: undefined as any, autoStart: false });
    const probe = (pid: string) => runAsSystem(async () => svc.aiReadingOn(db() as any, g.userId, pid));
    expect(await probe(child)).toBe(true);
    await w.api('put', `${API}/family/children/${child}/ai-reading`, g, { enabled: false });
    expect(await probe(child)).toBe(false);
    // A managed adult: the owner's own consent decides, not the manager's.
    await sys(() => db().consentRecord.create({ data: { userId: mom.userId, kind: 'AI_READING', version: 'ai-reading-1', action: 'WITHDRAWN' } }));
    expect(await probe(mom.pid)).toBe(false);
  });
});

describe('Phase 12 B2: second guardian', () => {
  async function pair(w: FamilyWorld) {
    const g1 = await guardian(w, 'Asha Test');
    const g2 = await guardian(w, 'Dev Test');
    const child = (await makeChild(w, g1)).body.data.profileId as string;
    return { g1, g2, child };
  }

  it('invite by number, the second guardian consents with a guardian code, at most two guardians', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { g1, g2, child } = await pair(w);
    const third = await guardian(w, 'Third Test');
    const r = await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: g2.phone });
    expect(r.status).toBe(202);
    const inc = await w.api('get', `${API}/family/requests/incoming`, g2);
    expect(inc.body.data[0]).toMatchObject({ role: 'GUARDIAN', profile: { name: 'Riya Test' }, requester: { name: 'Asha Test' } });
    const gid = inc.body.data[0].grantId;
    expect((await w.api('get', `${API}/today`, g2, undefined, child)).status).toBe(404);
    const { requestId, code } = await w.codeFor(g2, gid);
    const sent = w.wa.sent.at(-1)!;
    expect(sent.phoneE164).toBe(g2.phone);
    expect((await w.api('post', `${API}/family/requests/${gid}/consent`, g2, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true })).status).toBe(200);
    expect(await grantRow(gid)).toMatchObject({ status: 'ACTIVE', role: 'GUARDIAN', consentMethod: 'GUARDIAN_DECLARATION_OTP', accessLevel: 'FULL' });
    expect((await w.api('get', `${API}/today`, g2, undefined, child)).status).toBe(200);
    // A third is refused; so is a guardian on an adult (the database says so too).
    const t = await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: third.phone });
    expect(t.status).toBe(409);
    expect(t.body.error.code).toBe('GUARDIAN_LIMIT');
    await expect(sys(() => db().profileGrant.create({ data: { patientProfileId: third.pid, granteeUserId: g1.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'PENDING', grantedByUserId: g1.userId } }))).rejects.toThrow();
    // Someone who is not a guardian of the child cannot invite.
    expect((await w.api('post', `${API}/family/children/${child}/guardians`, third, { phone: g1.phone })).status).toBe(404);
  });

  it('the reply is the same for a registered and an unregistered number, and an unregistered one is matched at sign-up', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { g1, g2, child } = await pair(w);
    const a = await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: g2.phone });
    await w.api('delete', `${API}/family/requests/${a.body.data.requestId}`, g1);
    const fresh = nextPhone();
    const b = await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: fresh });
    expect(a.status).toBe(b.status);
    expect({ ...a.body.data, requestId: 'x' }).toEqual({ ...b.body.data, requestId: 'x' });
    const dev = await w.signIn(fresh, { name: 'Late Test' });
    const inc = await w.api('get', `${API}/family/requests/incoming`, dev);
    expect(inc.body.data[0]).toMatchObject({ role: 'GUARDIAN', profile: { name: 'Riya Test' } });
  });

  it('a guardian can remove only themselves, never the other guardian; the sole guardian cannot walk away', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { g1, g2, child } = await pair(w);
    await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: g2.phone });
    const gid2 = (await w.api('get', `${API}/family/requests/incoming`, g2)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(g2, gid2);
    await w.api('post', `${API}/family/requests/${gid2}/consent`, g2, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true });
    const gid1 = (await w.api('get', `${API}/family/managed`, g1)).body.data.profiles[0].grantId;
    // Neither route removes the other: not-found, and the grant is untouched.
    expect((await w.api('delete', `${API}/family/grants/${gid2}`, g1)).status).toBe(404);
    expect((await w.api('delete', `${API}/family/access/${gid2}`, g1)).status).toBe(404);
    expect((await grantRow(gid2)).status).toBe('ACTIVE');
    // The list shows who can see the child; a guardian may remove only their own entry.
    const list = await w.api('get', `${API}/family/access?profileId=${child}`, g1);
    expect(list.body.data.entries.map((e: any) => [e.isYou, e.canRemove, e.canChange])).toEqual([[true, true, false], [false, false, false]]);
    // Own link: fine while another guardian remains.
    expect((await w.api('delete', `${API}/family/grants/${gid1}`, g1)).status).toBe(200);
    expect((await w.api('get', `${API}/today`, g1, undefined, child)).status).toBe(404);
    // The last one cannot.
    const sole = await w.api('delete', `${API}/family/grants/${gid2}`, g2);
    expect(sole.status).toBe(409);
    expect(sole.body.error.code).toBe('SOLE_GUARDIAN');
  });
});

describe('Phase 12 B2: turning 18', () => {
  /** A dependent whose 18th birthday has passed, with an ACTIVE guardian, made straight in the database. */
  async function adultChild(w: FamilyWorld, g: Person, dob = '2008-06-01') {
    const p = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: g.userId, fullName: 'Riya Test', dateOfBirth: new Date(dob), gender: 'FEMALE', profileCompletedAt: new Date() } }));
    const grant = await sys(() =>
      db().profileGrant.create({ data: { patientProfileId: p.id, granteeUserId: g.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g.userId } }),
    );
    return { pid: p.id, grantId: grant.id };
  }
  const signInAs = async (w: FamilyWorld, phone: string) => {
    const installId = crypto.randomUUID();
    const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.77.0.1').send({ phone, installId, termsVersion: TERMS });
    const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: { installId, name: 'Riya phone', platform: 'android' } });
    w.advance(31);
    return v.body.data;
  };

  it('before 18 a handover is refused', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const child = (await makeChild(w, g)).body.data.profileId;
    const r = await w.api('post', `${API}/family/children/${child}/handover`, g, { phone: nextPhone() });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('NOT_YET_18');
  });

  it('handover: number signs in (claimAvailable), confirms the date of birth, becomes the owner; guardians wait for her decision', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g1 = await guardian(w, 'Asha Test');
    const g2 = await guardian(w, 'Dev Test');
    const { pid, grantId } = await adultChild(w, g1);
    const g2grant = await sys(() => db().profileGrant.create({ data: { patientProfileId: pid, granteeUserId: g2.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g1.userId } }));
    const riyaPhone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, g1, { phone: riyaPhone });
    expect(h.status).toBe(202);
    expect(h.body.data.shareText).toContain('Asha Test');
    const hcode: string = h.body.data.handoverCode;
    expect(hcode).toMatch(/^[2-9A-Z]{8}$/);
    // The code is never stored; with a second guardian the claim waits 24 hours.
    expect(JSON.stringify(await sys(() => db().profileClaim.findMany()))).not.toContain(hcode);
    expect((await w.api('get', `${API}/family/managed`, g1)).body.data.profiles[0].dependent.canHandOver).toBe(true);

    const session = await signInAs(w, riyaPhone);
    expect(session.status).toBe('SIGNED_IN');
    expect(session.claimAvailable).toBe(true);
    const riya = { token: session.accessToken, deviceId: session.deviceId } as any;
    // The cooling-off: nothing completes yet, and the wait costs no tries.
    const early = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-01', handoverCode: hcode });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('HANDOVER_COOLING_OFF');
    w.advance(24 * 3600 + 5);
    // No code is not a try; a wrong code and a wrong date give the same answer. Three tries, then it is cancelled and the guardians are told.
    const none = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-01' });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('HANDOVER_CODE_REQUIRED');
    const w1 = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-02', handoverCode: hcode });
    expect(w1.status).toBe(400);
    expect(w1.body.error.details.attemptsLeft).toBe(2);
    expect((await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-01', handoverCode: 'AAAAAAAA' })).body.error.code).toBe('WRONG_DATE_OF_BIRTH');
    const w3 = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-02', handoverCode: hcode });
    expect(w3.status).toBe(409);
    expect(w3.body.error.code).toBe('CLAIM_CANCELLED');
    expect((await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-01', handoverCode: hcode })).status).toBe(404);
    expect(JSON.stringify((await w.api('get', `${API}/notifications`, g1, undefined, g1.pid)).body.data)).toContain('The handover code was entered wrongly 3 times');

    // A new handover, and the right date.
    w.advance(61);
    const h2 = await w.api('post', `${API}/family/children/${pid}/handover`, g1, { phone: riyaPhone });
    w.advance(24 * 3600 + 5);
    const ok = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2008-06-01', handoverCode: h2.body.data.handoverCode.toLowerCase().replace(/^(....)/, '$1-') });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ profileId: pid, name: 'Riya Test' });
    const profile = await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }));
    expect(profile).toMatchObject({ kind: 'SELF', userId: session ? expect.any(String) : null });
    expect(profile.claimedAt).not.toBeNull();
    expect(await sys(() => db().patientAccess.count({ where: { patientProfileId: pid, role: 'OWNER', revokedAt: null } }))).toBe(1);
    // The empty placeholder profile is gone; the old token (for it) no longer works; the new one acts on the profile.
    expect((await w.api('get', `${API}/auth/me`, riya)).status).toBe(401);
    const fresh = { token: ok.body.data.accessToken };
    expect((await w.api('get', `${API}/today`, fresh, undefined, pid)).status).toBe(200);
    // Guardians: no access at all until she decides.
    expect((await grantRow(grantId)).status).toBe('PENDING_OWNER_DECISION');
    expect((await w.api('get', `${API}/today`, g1, undefined, pid)).status).toBe(404);
    expect((await w.api('get', `${API}/today`, g2, undefined, pid)).status).toBe(404);
    expect(JSON.stringify((await w.api('get', `${API}/notifications`, g1, undefined, g1.pid)).body.data)).toContain('Riya Test took over their profile');
    // Her list shows both as waiting for her decision.
    const list = await w.api('get', `${API}/family/access`, fresh);
    expect(list.body.data.entries.map((e: any) => [e.status, e.needsDecision])).toEqual([['PENDING_OWNER_DECISION', true], ['PENDING_OWNER_DECISION', true]]);
    // Keep one (as a viewer), remove the other.
    const keep = await w.api('post', `${API}/family/access/${grantId}/decision`, fresh, { decision: 'KEEP', accessLevel: 'VIEW' });
    expect(keep.status).toBe(200);
    expect(await grantRow(grantId)).toMatchObject({ status: 'ACTIVE', role: 'MANAGER', accessLevel: 'VIEW', consentMethod: 'OWNER_KEPT_AT_CLAIM' });
    expect((await w.api('get', `${API}/today`, g1, undefined, pid)).status).toBe(200);
    expect((await w.api('post', `${API}/courses`, g1, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } }, pid)).status).toBe(403);
    const rm = await w.api('post', `${API}/family/access/${g2grant.id}/decision`, fresh, { decision: 'REMOVE' });
    expect(rm.status).toBe(200);
    expect(await grantRow(g2grant.id)).toMatchObject({ status: 'REVOKED', endReason: 'REMOVED_AT_CLAIM' });
    expect((await w.api('get', `${API}/today`, g2, undefined, pid)).status).toBe(404);
    const kinds = await sys(async () => (await db().profileGrantEvent.findMany({ where: { grantId: g2grant.id } })).map((e) => e.event));
    expect(kinds).toEqual(['REMOVED_AT_CLAIM']);
    // As a manager she can now lower or change alerts but a manager may go to NONE.
    expect((await w.api('patch', `${API}/family/grants/${grantId}`, g1, { alertLevel: 'NONE' })).status).toBe(200);
  });

  it('refuses when the number already has an account with its own details (no merge yet), and when the guardian has no handover', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const { pid } = await adultChild(w, g);
    const existing = await w.signIn(nextPhone(), { name: 'Riya Own Test' });
    const hc1 = (await w.api('post', `${API}/family/children/${pid}/handover`, g, { phone: existing.phone })).body.data.handoverCode;
    const sign = await signInAs(w, existing.phone);
    expect(sign.claimAvailable).toBe(true);
    const r = await w.api('post', `${API}/auth/claim`, { token: sign.accessToken }, { dateOfBirth: '2008-06-01', handoverCode: hc1 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CLAIM_ACCOUNT_EXISTS');
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).userId).toBeNull();
    // Someone with no handover waiting.
    const other = await w.signIn(nextPhone(), { complete: false, name: 'Nobody Test' });
    expect((await w.api('post', `${API}/auth/claim`, other, { dateOfBirth: '2008-06-01' })).status).toBe(404);
    // A number that holds data (not completed, but with a record) is refused too.
    const holder = nextPhone();
    const hs = await w.signIn(holder, { complete: false, name: 'Holder Test' });
    await sys(() => db().allergy.create({ data: { patientProfileId: hs.pid, allergenAsTyped: 'Testallergen' } as any }));
    const p2 = await adultChild(w, g, '2007-01-01');
    const hc2 = (await w.api('post', `${API}/family/children/${p2.pid}/handover`, g, { phone: holder })).body.data.handoverCode;
    const s2 = await signInAs(w, holder);
    const r2 = await w.api('post', `${API}/auth/claim`, { token: s2.accessToken }, { dateOfBirth: '2007-01-01', handoverCode: hc2 });
    expect(r2.status).toBe(409);
  });

  it('the daily job adds the "turns 18" bell item once, for the guardians', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const { pid } = await adultChild(w, g, '2008-12-19');
    const svc = (w.app.locals.familyService as any);
    await svc.dailyChores();
    await svc.dailyChores();
    const items = await sys(() => db().notification.findMany({ where: { patientProfileId: pid, type: 'family_turns_18' } }));
    expect(items).toHaveLength(1);
    const feed = await w.api('get', `${API}/notifications`, g, undefined, pid);
    expect(feed.body.data.attention[0]).toMatchObject({ title: 'Riya Test turns 18', detail: 'Hand over their profile', opens: 'family_handover' });
  });
});

describe('Phase 12 B2: deletion and purge', () => {
  async function due(userId: string) {
    await sys(() => db().user.update({ where: { id: userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(Date.now() - 1000), deletionRequestedAt: new Date() } }));
  }

  it('the API warns a sole guardian before deleting the account; with a second guardian there is no warning', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g1 = await guardian(w, 'Asha Test');
    const g2 = await guardian(w, 'Dev Test');
    const child = (await makeChild(w, g1)).body.data.profileId;
    const warn = await w.api('get', `${API}/family/deletion-warning`, g1);
    expect(warn.body.data).toEqual({ deletesChildProfiles: true, children: [{ profileId: child, name: 'Riya Test' }], suggestion: 'ADD_SECOND_GUARDIAN' });
    await w.api('post', `${API}/family/children/${child}/guardians`, g1, { phone: g2.phone });
    const gid = (await w.api('get', `${API}/family/requests/incoming`, g2)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(g2, gid);
    await w.api('post', `${API}/family/requests/${gid}/consent`, g2, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true });
    expect((await w.api('get', `${API}/family/deletion-warning`, g1)).body.data).toEqual({ deletesChildProfiles: false, children: [], suggestion: null });
  });

  it('purge of a sole guardian deletes the child (files first, then rows); with a second guardian the child stays', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g1 = await guardian(w, 'Asha Test');
    const g2 = await guardian(w, 'Dev Test');
    const solo = (await makeChild(w, g1)).body.data.profileId as string;
    const shared = (await makeChild(w, g1, { fullName: 'Kabir Test' })).body.data.profileId as string;
    await w.api('post', `${API}/family/children/${shared}/guardians`, g1, { phone: g2.phone });
    const gid = (await w.api('get', `${API}/family/requests/incoming`, g2)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(g2, gid);
    await w.api('post', `${API}/family/requests/${gid}/consent`, g2, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true });
    // A pending invite to a number, and a pending claim started by g1, both must go with g1.
    await w.api('post', `${API}/family/requests`, g1, { phone: nextPhone(), accessLevel: 'VIEW' });
    const calls: string[] = [];
    // Files first: record that storage was purged for the child before its rows are gone.
    const origPurge = w.storage.purgeByPatientProfile?.bind(w.storage);
    (w.storage as any).purgeByPatientProfile = async (pid: string) => {
      calls.push(`${pid}:${(await sys(() => db().patientProfile.count({ where: { id: pid } })))}`);
      return origPurge?.(pid);
    };
    await due(g1.userId);
    const out = await (w.app.locals.purgeAccount as (u: string) => Promise<any>)(g1.userId);
    expect(out).toEqual({ purged: true });
    expect(await sys(() => db().patientProfile.count({ where: { id: solo } }))).toBe(0);
    expect(await sys(() => db().patientProfile.count({ where: { id: shared } }))).toBe(1);
    expect(await sys(() => db().user.count({ where: { id: g1.userId } }))).toBe(0);
    // The shared child's guardian grants of g1 are gone; g2's remains.
    const grants = await sys(() => db().profileGrant.findMany({ where: { patientProfileId: shared } }));
    expect(grants.map((x) => x.granteeUserId)).toEqual([g2.userId]);
    expect(await sys(() => db().profileInvite.count({ where: { inviterUserId: g1.userId } }))).toBe(0);
    // Audit survives and holds no names.
    const audit = await sys(() => db().auditEvent.findMany({ where: { action: 'DEPENDENT_PURGED' } }));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ resourceId: solo, patientProfileId: solo });
    expect(await sys(() => db().profileGrantEvent.count({ where: { patientProfileId: solo } }))).toBe(0);
  });

  it('purge of an adult removes grants on and by them, and invites and claims addressed to their number', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const ravi = await w.signIn(nextPhone(), { name: 'Ravi Test' });
    await w.link(asha, mom);
    await w.link(mom, ravi);
    // Someone invited Mom's number as a waiting invite; and a claim addressed to it.
    const hash = w.service.phoneHash(mom.phone);
    await sys(() => db().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: ravi.userId, phoneHmac: hash, phoneMasked: '+91 •••••0000', accessLevel: 'VIEW', expiresAt: new Date(Date.now() + 86_400_000) } }));
    const child = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', fullName: 'Riya Test', dateOfBirth: new Date('2008-06-01'), profileCompletedAt: new Date() } }));
    await sys(() => db().profileClaim.create({ data: { patientProfileId: child.id, initiatedByUserId: ravi.userId, phoneHmac: hash, phoneMasked: '+91 •••••0000', expiresAt: new Date(Date.now() + 86_400_000) } }));
    await due(mom.userId);
    expect(await (w.app.locals.purgeAccount as (u: string) => Promise<any>)(mom.userId)).toEqual({ purged: true });
    expect(await sys(() => db().profileGrant.count({ where: { OR: [{ patientProfileId: mom.pid }, { granteeUserId: mom.userId }] } }))).toBe(0);
    expect(await sys(() => db().profileInvite.count({ where: { phoneHmac: hash } }))).toBe(0);
    expect(await sys(() => db().profileClaim.count({ where: { phoneHmac: hash } }))).toBe(0);
    // Asha and Ravi are untouched, and Asha's manager list no longer has Mom.
    expect((await w.api('get', `${API}/family/managed`, asha)).body.data.profiles).toEqual([]);
  });
});

describe('Phase 12 B2: alerts', () => {
  async function setup(w: FamilyWorld) {
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const people: Record<string, Person> = {};
    for (const name of ['all', 'critical', 'none', 'revoked', 'pending']) people[name] = await w.signIn(nextPhone(), { name: `Mgr ${name} Test` });
    await w.link(people.all!, mom);
    const gc = await w.link(people.critical!, mom);
    const gn = await w.link(people.none!, mom);
    const gr = await w.link(people.revoked!, mom);
    await w.api('patch', `${API}/family/grants/${gc}`, people.critical!, { alertLevel: 'CRITICAL_ONLY' });
    await w.api('patch', `${API}/family/grants/${gn}`, people.none!, { alertLevel: 'NONE' });
    await w.api('delete', `${API}/family/access/${gr}`, mom);
    await w.api('post', `${API}/family/requests`, people.pending!, { phone: mom.phone, accessLevel: 'FULL' });
    const c = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
    dose = { ...dose, courseId: c.body.data.id };
    // One push token per phone, as the app registers it.
    for (const p of [mom, ...Object.values(people)]) {
      await w.api('put', `${API}/auth/devices/current/push-token`, p, { token: `ExponentPushToken[test-${p.userId.slice(0, 8)}]`, platform: 'android' });
    }
    return { mom, people };
  }
  const tokenOf = (p: Person) => `ExponentPushToken[test-${p.userId.slice(0, 8)}]`;
  let dose = { courseId: '', scheduledAt: '2026-12-19T02:30:00.000Z', timeLabel: '8 am' };

  it('fans out by level: owner, ALL and CRITICAL_ONLY get the follow-up; NONE, revoked and pending get nothing', async () => {
    const w = buildFamilyWorld();
    const { mom, people } = await setup(w);
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    expect(await alerts.notifyNotConfirmed(mom.pid, dose)).toBe(true);
    expect(new Set(w.push.sent.map((m) => m.to))).toEqual(new Set([tokenOf(mom), tokenOf(people.all!), tokenOf(people.critical!)]));
    // Once per dose.
    expect(await alerts.notifyNotConfirmed(mom.pid, dose)).toBe(false);
    expect(w.push.sent).toHaveLength(3);
    expect(await sys(() => db().notification.count({ where: { patientProfileId: mom.pid, type: 'family_not_confirmed' } }))).toBe(1);
  });

  it('wording: "not confirmed yet", never "missed"; generic on the lock screen unless that phone switched names on; no medicine anywhere', async () => {
    const w = buildFamilyWorld();
    const { mom, people } = await setup(w);
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    // The "all" manager switches names on for their phone.
    expect((await w.api('put', `${API}/auth/devices/current/lock-screen-names`, people.all!, { enabled: true })).body.data.lockScreenNames).toBe(true);
    await alerts.notifyNotConfirmed(mom.pid, dose);
    const byTo = new Map(w.push.sent.map((m) => [m.to, m]));
    expect(byTo.get(tokenOf(people.all!))).toMatchObject({ title: 'Mom Test', body: "Mom Test's 8 am dose is not confirmed yet" });
    expect(byTo.get(tokenOf(people.critical!))).toMatchObject({ title: 'Ayoreni', body: 'A medicine reminder' });
    const text = JSON.stringify(w.push.sent);
    expect(text).not.toMatch(/\bmissed\b/i);
    expect(JSON.stringify(w.push.sent.map((m) => m.data))).toBe(JSON.stringify(w.push.sent.map(() => ({ type: 'family_not_confirmed', patientProfileId: mom.pid }))));
    // The bell always names the person.
    const feed = await w.api('get', `${API}/notifications`, people.critical!, undefined, mom.pid);
    expect(JSON.stringify(feed.body.data)).toContain("Mom Test's 8 am dose is not confirmed yet");
    expect(JSON.stringify(feed.body.data)).not.toMatch(/\bmissed\b/i);
    // Default is off.
    expect((await w.api('get', `${API}/auth/devices/current/reminders`, people.critical!)).body.data.lockScreenNames).toBe(false);
  });

  it('a guardian can lower alerts to CRITICAL_ONLY but never NONE (API and database); a manager may mute', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await guardian(w);
    const r = await makeChild(w, g);
    const grantId = r.body.data.grantId;
    expect((await w.api('patch', `${API}/family/grants/${grantId}`, g, { alertLevel: 'CRITICAL_ONLY' })).status).toBe(200);
    const none = await w.api('patch', `${API}/family/grants/${grantId}`, g, { alertLevel: 'NONE' });
    expect(none.status).toBe(422);
    expect(none.body.error.code).toBe('GUARDIAN_ALERTS_LOCKED');
    expect((await grantRow(grantId)).alertLevel).toBe('CRITICAL_ONLY');
    await expect(sys(() => db().profileGrant.update({ where: { id: grantId }, data: { alertLevel: 'NONE' } }))).rejects.toThrow();
    // Someone else's grant, and a bad level.
    const other = await guardian(w, 'Other Test');
    expect((await w.api('patch', `${API}/family/grants/${grantId}`, other, { alertLevel: 'ALL' })).status).toBe(404);
    expect((await w.api('patch', `${API}/family/grants/${grantId}`, g, { alertLevel: 'LOUD' })).status).toBe(400);
  });

  it("a manager's alert level changes only their own link: the profile's own reminders and the other manager are untouched", async () => {
    const w = buildFamilyWorld();
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const a = await w.signIn(nextPhone(), { name: 'A Test' });
    const b = await w.signIn(nextPhone(), { name: 'B Test' });
    const ga = await w.link(a, mom);
    const gb = await w.link(b, mom);
    const course = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'], remindersOn: true } });
    expect(course.status).toBe(201);
    await w.api('patch', `${API}/family/grants/${ga}`, a, { alertLevel: 'NONE' });
    expect((await grantRow(gb)).alertLevel).toBe('ALL');
    const after = await w.api('get', `${API}/courses/${course.body.data.id}`, mom);
    expect(JSON.stringify(after.body.data.schedule)).toContain('"remindersOn":true');
    const ev = await sys(async () => (await db().profileGrantEvent.findMany({ where: { grantId: ga } })).map((e) => e.event));
    expect(ev).toContain('ALERTS_CHANGED');
  });

  it('the sweep finds doses that are not confirmed, once, and writes no dose, intake or health data to audit or logs (rules 8, 14, 15)', async () => {
    const w = buildFamilyWorld({ now: '2026-12-19T06:00:00.000Z' });
    const { mom } = await setup(w);
    // 08:00 IST = 02:30Z has passed its window by 06:00Z.
    const course = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Zorbexilan-PLANTED-DRUG', schedule: { times: ['08:00'] } });
    expect(course.status).toBe(201);
    const logs: string[] = [];
    const spy = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
    const origLog = console.log;
    const origErr = console.error;
    console.log = spy as any;
    console.error = spy as any;
    const { MedicineService } = await import('../src/modules/medicines/service.js');
    const meds = new MedicineService(db(), () => w.clock.now);
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    const intakesBefore = await sys(() => db().intakeEntry.count());
    let made: number;
    let again: number;
    try {
      made = await alerts.sweep(meds);
      again = await alerts.sweep(meds);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    expect(made).toBe(2); // the setup's course and this one
    expect(again).toBe(0);
    expect(await sys(() => db().intakeEntry.count())).toBe(intakesBefore);
    const all = JSON.stringify([w.push.sent, logs, await sys(() => db().auditEvent.findMany()), await sys(() => db().notification.findMany()), await sys(() => db().profileGrantEvent.findMany())]);
    expect(all).not.toContain('PLANTED');
    expect(all).not.toMatch(/\bmissed\b/i);
    expect(w.push.sent.length).toBeGreaterThan(0);
    // Delivery of a push changes no dose: the dose is still "not confirmed".
    const today = await w.api('get', `${API}/today`, mom);
    expect(today.body.data.hero.needsConfirming).toBe(2);
    expect(today.body.data.hero.taken).toBe(0);
  });

  it('a deactivated owner is not alerted about or by managers; time labels are plain', async () => {
    const w = buildFamilyWorld();
    const { mom } = await setup(w);
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'DEACTIVATED' } }));
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    await alerts.notifyNotConfirmed(mom.pid, dose);
    expect(w.push.sent).toEqual([]);
    expect([timeLabel('08:00'), timeLabel('18:30'), timeLabel('00:05'), timeLabel('12:00')]).toEqual(['8 am', '6:30 pm', '12:05 am', '12 pm']);
  });
});
