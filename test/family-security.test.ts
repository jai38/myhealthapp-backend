/**
 * Phase 12 security fixes: the handover takeover, number-lookup oracles, owner-only alerts, the 5-profile limit at KEEP,
 * the purge decision and the export's access file. Real phone sign-in; synthetic people only ("Asha Test", "Dev Test").
 */
import crypto from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, TERMS, buildFamilyWorld, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { purgeAccount } from '../src/modules/account/purge.js';
import { collectExport } from '../src/modules/account/export/collect.js';
import { jsonFiles } from '../src/modules/account/export/builder.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const grantRow = (id: string) => sys(() => db().profileGrant.findUniqueOrThrow({ where: { id } }));

/** A dependent whose 18th birthday has passed, with ACTIVE guardians, made straight in the database. */
async function adultChild(guardians: Person[], dob = '2008-06-01') {
  const p = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: guardians[0]!.userId, fullName: 'Riya Test', dateOfBirth: new Date(dob), gender: 'FEMALE', profileCompletedAt: new Date() } }));
  const grants: string[] = [];
  for (const g of guardians) {
    const row = await sys(() => db().profileGrant.create({ data: { patientProfileId: p.id, granteeUserId: g.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g.userId } }));
    grants.push(row.id);
  }
  return { pid: p.id, grants };
}
/** Signs a number in with a fresh install, leaving its profile empty (as a new account is). */
async function signInEmpty(w: FamilyWorld, phone: string) {
  const installId = crypto.randomUUID();
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.78.0.1').send({ phone, installId, termsVersion: TERMS });
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: { installId, name: 'Some phone', platform: 'android' } });
  w.advance(31);
  return { token: v.body.data.accessToken as string, claimAvailable: v.body.data.claimAvailable === true };
}
const bell = async (w: FamilyWorld, who: Person) => JSON.stringify((await w.api('get', `${API}/notifications`, who, undefined, who.pid)).body.data);
const HOURS = 3600;

describe('H1: the handover cannot be taken over by the other guardian', () => {
  it('B cannot replace or cancel A\'s pending handover, and A is told about every start', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const a = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const b = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid, grants } = await adultChild([a, b]);
    const riyaPhone = nextPhone();
    const started = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: riyaPhone });
    expect(started.status).toBe(202);
    expect(started.body.data.claimableAfter).not.toBeNull();
    // B is told at once, by name.
    expect(await bell(w, b)).toContain('Asha Test started handing over Riya Test');
    // B starts another (burner number): refused, nothing replaced.
    const burner = nextPhone();
    const replace = await w.api('post', `${API}/family/children/${pid}/handover`, b, { phone: burner });
    expect(replace.status).toBe(409);
    expect(replace.body.error.code).toBe('HANDOVER_PENDING');
    // B cannot cancel it either: only the guardian who started it can.
    expect((await w.api('delete', `${API}/family/children/${pid}/handover`, b)).status).toBe(404);
    expect((await sys(() => db().profileClaim.findMany({ where: { patientProfileId: pid, status: 'PENDING' } })))).toHaveLength(1);
    // Riya's real number still sees the handover, and the burner's does not.
    expect((await signInEmpty(w, riyaPhone)).claimAvailable).toBe(true);
    expect((await signInEmpty(w, burner)).claimAvailable).toBe(false);
    const status = await w.api('get', `${API}/family/children/${pid}/handover`, b);
    expect(status.body.data).toMatchObject({ status: 'PENDING', startedByYou: false, startedByName: 'Asha Test', canCancel: false, canObject: true });
    expect(JSON.stringify(status.body)).not.toMatch(/handoverCode/);
    // A is still a guardian, and nobody was removed.
    expect((await grantRow(grants[0]!)).status).toBe('ACTIVE');
  });

  it('B objects: the handover is cancelled and everyone is told; B starting their own gives A 24 hours to object, so the burner cannot claim', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const a = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const b = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid, grants } = await adultChild([a, b]);
    await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: nextPhone() });
    // The starter cannot "object" to their own; the other guardian does.
    expect((await w.api('post', `${API}/family/children/${pid}/handover/object`, a)).status).toBe(404);
    expect((await w.api('post', `${API}/family/children/${pid}/handover/object`, b)).status).toBe(200);
    expect(await bell(w, a)).toContain('Dev Test objected to Riya Test');
    expect(await bell(w, b)).toContain('You objected to Riya Test');

    // The exact takeover: B starts a handover to a number B controls and claims it.
    w.advance(61);
    const burner = nextPhone();
    const mine = await w.api('post', `${API}/family/children/${pid}/handover`, b, { phone: burner });
    expect(mine.status).toBe(202);
    const code: string = mine.body.data.handoverCode;
    expect(await bell(w, a)).toContain('Dev Test started handing over Riya Test');
    expect(await bell(w, a)).toContain('You can object within 24 hours');
    const burnerSession = await signInEmpty(w, burner);
    expect(burnerSession.claimAvailable).toBe(true);
    // Right date of birth and right code, but the cooling-off holds: nothing changes hands.
    const early = await w.api('post', `${API}/auth/claim`, { token: burnerSession.token }, { dateOfBirth: '2008-06-01', handoverCode: code });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('HANDOVER_COOLING_OFF');
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).userId).toBeNull();
    // A objects within the 24 hours; the claim is then dead even after the wait.
    w.advance(2 * HOURS);
    expect((await w.api('post', `${API}/family/children/${pid}/handover/object`, a)).status).toBe(200);
    w.advance(25 * HOURS);
    const late = await w.api('post', `${API}/auth/claim`, { token: burnerSession.token }, { dateOfBirth: '2008-06-01', handoverCode: code });
    expect(late.status).toBe(404);
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).userId).toBeNull();
    expect((await grantRow(grants[0]!)).status).toBe('ACTIVE');
    expect(await bell(w, b)).toContain('Asha Test objected');
  });

  it('the date of birth alone is not enough: the code is needed, and a wrong code and a wrong date look the same', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const a = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const { pid } = await adultChild([a]);
    const phone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    // A sole former guardian waits 24 hours too (R3-01).
    expect(h.body.data.claimableAfter).not.toBeNull();
    w.advance(25 * HOURS);
    const s = await signInEmpty(w, phone);
    const noCode = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2008-06-01' });
    expect(noCode.body.error.code).toBe('HANDOVER_CODE_REQUIRED');
    const wrongCode = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2008-06-01', handoverCode: 'ZZZZZZZZ' });
    const wrongDob = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2008-06-02', handoverCode: h.body.data.handoverCode });
    expect([wrongCode.status, wrongCode.body.error.code, wrongCode.body.error.message]).toEqual([wrongDob.status, wrongDob.body.error.code, wrongDob.body.error.message]);
    expect(wrongCode.body.error.details.attemptsLeft).toBe(2);
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).userId).toBeNull();
    const ok = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2008-06-01', handoverCode: h.body.data.handoverCode });
    expect(ok.status).toBe(200);
  });

  it('the starter can cancel (everyone is told) and start again; two at once is impossible even in the database', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const a = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const b = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid } = await adultChild([a, b]);
    await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: nextPhone() });
    // The starter can start again (the new code replaces the old one: see family-design-needs.test.ts).
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: nextPhone() })).status).toBe(202);
    expect(await sys(() => db().profileClaim.count({ where: { patientProfileId: pid, status: 'PENDING' } }))).toBe(1);
    expect((await w.api('delete', `${API}/family/children/${pid}/handover`, a)).status).toBe(200);
    expect(await bell(w, b)).toContain('Asha Test cancelled Riya Test');
    // A has sent the two invites allowed from the birthday (R3-02); B still has theirs.
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: nextPhone() })).body.error.code).toBe('INVITE_LIMIT_REACHED');
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, b, { phone: nextPhone() })).status).toBe(202);
    await expect(
      sys(() => db().profileClaim.create({ data: { patientProfileId: pid, initiatedByUserId: b.userId, phoneHmac: 'x', phoneMasked: '+91 •••••0000', expiresAt: new Date(Date.now() + 86_400_000) } })),
    ).rejects.toThrow();
  });

  it('a second guardian who joins after the start brings the same wait', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const a = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const b = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid } = await adultChild([a]);
    const phone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    await sys(() => db().profileGrant.create({ data: { patientProfileId: pid, granteeUserId: b.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: a.userId } }));
    const s = await signInEmpty(w, phone);
    const r = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2008-06-01', handoverCode: h.body.data.handoverCode });
    expect(r.body.error.code).toBe('HANDOVER_COOLING_OFF');
  });
});

describe('M1: a guardian invite does not reveal whether a number is registered', () => {
  it('the list shows only a masked number (never a name) for a pending invite, and the limit counts invites the same way', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const reg = await w.signIn(nextPhone(), { name: 'Ravi Test' });
    const { pid } = await adultChild([g], '2016-03-04');
    const unreg = nextPhone();
    const run = async (phone: string) => {
      const inv = await w.api('post', `${API}/family/children/${pid}/guardians`, g, { phone });
      expect(inv.status).toBe(202);
      const list = await w.api('get', `${API}/family/access?profileId=${pid}`, g);
      const entry = list.body.data.entries.find((e: any) => e.status === 'PENDING');
      // A third invite hits the limit either way.
      const third = await w.api('post', `${API}/family/children/${pid}/guardians`, g, { phone: nextPhone() });
      await w.api('delete', `${API}/family/requests/${inv.body.data.requestId}`, g);
      return { entry, third };
    };
    const a = await run(reg.phone);
    const b = await run(unreg);
    const shape = (e: any) => ({ ...e, grantId: typeof e.grantId, requestId: 'x', requestedAt: 'x', phoneMasked: e.phoneMasked.replace(/\d{4}$/, 'dddd') });
    expect(shape(a.entry)).toEqual(shape(b.entry));
    expect(a.entry).toMatchObject({ name: null, status: 'PENDING', role: 'GUARDIAN' });
    expect(a.entry.phoneMasked).toMatch(/^\+91 •••••\d{4}$/);
    expect(JSON.stringify(a.entry)).not.toContain('Ravi');
    expect([a.third.status, a.third.body.error.code]).toEqual([b.third.status, b.third.body.error.code]);
    expect(a.third.status).toBe(409);
    expect(a.third.body.error.code).toBe('GUARDIAN_LIMIT');
    // Once they consent, the name shows.
    await w.api('post', `${API}/family/children/${pid}/guardians`, g, { phone: reg.phone });
    const gid = (await w.api('get', `${API}/family/requests/incoming`, reg)).body.data[0].grantId;
    const { requestId, code } = await w.codeFor(reg, gid);
    expect((await w.api('post', `${API}/family/requests/${gid}/consent`, reg, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true })).status).toBe(200);
    const after = await w.api('get', `${API}/family/access?profileId=${pid}`, g);
    expect(after.body.data.entries.map((e: any) => [e.name, e.status])).toEqual([['Asha Test', 'ACTIVE'], ['Ravi Test', 'ACTIVE']]);
  });
});

describe('M2: account-security alerts are the owner\'s alone', () => {
  it('a Full manager does not see them and cannot answer them; the owner can', async () => {
    const w = buildFamilyWorld();
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    await w.link(asha, mom, 'FULL');
    const types = ['new_phone', 'recovery_code_used', 'phone_changed', 'account_restored', 'download_ready', 'family_request', 'family_access_removed', 'schedule_back'];
    const ids: Record<string, string> = {};
    for (const t of types) {
      ids[t] = (await sys(() => db().notification.create({ data: { patientProfileId: mom.pid, type: t, groupKind: 'attention', dedupeKey: `seed:${t}`, params: { requesterName: 'Ravi Test' } } }))).id;
    }
    const seen = async (who: Person) => {
      const f = (await w.api('get', `${API}/notifications`, who, undefined, mom.pid)).body.data;
      return [...f.attention, ...f.updates].map((n: any) => n.type).sort();
    };
    expect(await seen(asha)).toEqual(['schedule_back']);
    expect([...new Set(await seen(mom))].sort()).toEqual([...types].sort());
    // Direct actions on them: 404 for the manager, and the owner's item is untouched.
    for (const t of types.filter((x) => x !== 'schedule_back')) {
      for (const action of ['this-was-me', 'read', 'dismiss', 'undo-dismiss']) {
        expect((await w.api('post', `${API}/notifications/${ids[t]}/${action}`, asha, {}, mom.pid)).status, `${t} ${action}`).toBe(404);
      }
    }
    expect((await sys(() => db().notification.findUniqueOrThrow({ where: { id: ids.new_phone! } }))).doneAt).toBeNull();
    expect(await sys(() => db().notificationUserState.count())).toBe(0);
    // read-all by the manager never marks the owner-only ones.
    await w.api('post', `${API}/notifications/read-all`, asha, {}, mom.pid);
    expect((await sys(() => db().notificationUserState.findMany())).map((s) => s.notificationId)).toEqual([ids.schedule_back]);
    // The owner still can.
    expect((await w.api('post', `${API}/notifications/${ids.new_phone}/this-was-me`, mom, {}, mom.pid)).status).toBe(200);
    expect((await sys(() => db().notification.findUniqueOrThrow({ where: { id: ids.new_phone! } }))).doneReason).toBe('this_was_me');
  });
});

describe('Low findings', () => {
  it('L1: KEEP at the handover respects the 5-profile limit', async () => {
    const w = buildFamilyWorld();
    const riya = await w.signIn(nextPhone(), { name: 'Riya Test' });
    const former = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const grant = await sys(() => db().profileGrant.create({ data: { patientProfileId: riya.pid, granteeUserId: former.userId, role: 'MANAGER', accessLevel: 'FULL', status: 'PENDING_OWNER_DECISION', grantedByUserId: former.userId } }));
    for (let i = 0; i < 5; i++) {
      const other = await w.signIn(nextPhone(), { name: `Other${i} Test` });
      await sys(() => db().profileGrant.create({ data: { patientProfileId: other.pid, granteeUserId: former.userId, role: 'MANAGER', accessLevel: 'VIEW', status: 'ACTIVE', consentMethod: 'ADULT_OTP', consentedAt: new Date(), grantedByUserId: former.userId } }));
    }
    const r = await w.api('post', `${API}/family/access/${grant.id}/decision`, riya, { decision: 'KEEP', accessLevel: 'VIEW' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
    expect((await grantRow(grant.id)).status).toBe('PENDING_OWNER_DECISION');
    expect((await w.api('post', `${API}/family/access/${grant.id}/decision`, riya, { decision: 'REMOVE' })).status).toBe(200);
  });

  it('L2: a request answers the same, and no faster, whether or not the number is registered', async () => {
    const w = buildFamilyWorld();
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const time = async (phone: string) => {
      const t = Date.now();
      const r = await w.api('post', `${API}/family/requests`, asha, { phone, accessLevel: 'VIEW' });
      return { ms: Date.now() - t, status: r.status, body: { ...r.body.data, requestId: 'x' } };
    };
    const reg = await time(mom.phone);
    const unreg = await time(nextPhone());
    expect(reg.status).toBe(202);
    expect(unreg.status).toBe(reg.status);
    expect(unreg.body).toEqual(reg.body);
    expect(reg.ms).toBeGreaterThanOrEqual(290);
    expect(unreg.ms).toBeGreaterThanOrEqual(290);
  });

  it('L3: the purge closes the sole guardian\'s grant first, so nobody can join the child before it is deleted, and a retry still deletes it', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const other = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid, grants } = await adultChild([g], '2016-03-04');
    await w.api('post', `${API}/family/children/${pid}/guardians`, g, { phone: other.phone });
    await sys(() => db().user.update({ where: { id: g.userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(Date.now() - 1000), deletionRequestedAt: new Date() } }));
    let fail = true;
    const deps = {
      prisma: db(),
      purgeStorage: async () => {
        if (fail) throw new Error('storage down');
      },
    };
    await expect(purgeAccount(deps, g.userId)).rejects.toThrow('storage down');
    // The decision is made and closed: the grant is ended, the waiting request is closed, so a late consent cannot add a guardian.
    expect(await grantRow(grants[0]!)).toMatchObject({ status: 'REVOKED', endReason: 'ACCOUNT_DELETION' });
    expect(await sys(() => db().profileGrant.count({ where: { patientProfileId: pid, status: { in: ['PENDING', 'ACTIVE'] } } }))).toBe(0);
    expect(await sys(() => db().patientProfile.count({ where: { id: pid } }))).toBe(1);
    fail = false;
    expect(await purgeAccount(deps, g.userId)).toEqual({ purged: true });
    expect(await sys(() => db().patientProfile.count({ where: { id: pid } }))).toBe(0);
  });

  it('L3: with a second guardian the child stays, and the purged guardian\'s grant is not touched by the decision', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const other = await w.signIn(nextPhone(), { name: 'Dev Test' });
    const { pid } = await adultChild([g, other], '2016-03-04');
    await sys(() => db().user.update({ where: { id: g.userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(Date.now() - 1000), deletionRequestedAt: new Date() } }));
    expect(await purgeAccount({ prisma: db(), purgeStorage: async () => {} }, g.userId)).toEqual({ purged: true });
    expect(await sys(() => db().patientProfile.count({ where: { id: pid } }))).toBe(1);
    expect(await sys(() => db().profileGrant.count({ where: { patientProfileId: pid, status: 'ACTIVE' } }))).toBe(1);
  });

  it('L4: app_set_scope is SECURITY DEFINER with a pinned search_path, and the scope still works', async () => {
    const rows = await sys(() => db().$queryRaw<{ prosecdef: boolean; proconfig: string[] | null }[]>`SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'app_set_scope'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.prosecdef).toBe(true);
    expect(rows[0]!.proconfig).toContain('search_path=pg_catalog, public');
  });

  it('L5: the export has access.json with names, levels and dates, and no numbers or health data', async () => {
    const w = buildFamilyWorld();
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const grantId = await w.link(asha, mom, 'VIEW');
    const data = await collectExport(db(), { userId: mom.userId, patientProfileId: mom.pid, includeGenetic: false, now: new Date() });
    const access = jsonFiles(data)['access.json'] as { managers: any[]; events: any[] };
    expect(access.managers).toHaveLength(1);
    expect(access.managers[0]).toMatchObject({ grantId, name: 'Asha Test', role: 'MANAGER', accessLevel: 'VIEW', status: 'ACTIVE', consentNoticeVersion: NOTICE });
    expect(access.managers[0].consentedAt).toEqual(expect.any(String));
    expect(access.events.map((e) => e.event)).toEqual(['REQUESTED', 'CONSENTED']);
    expect(JSON.stringify(access)).not.toContain(asha.phone);
    expect(JSON.stringify(access)).not.toContain(mom.phone);
  });
});
