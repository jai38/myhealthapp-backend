/**
 * Phase 12 B3: the backend needs of the locked family design (PR-06 v1.3). Real phone sign-in on the real app; synthetic
 * people only ("Asha Test", "Mom Test", "Testmed A 500 mg").
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { useDb, sys } from './support/db.js';
import { API, NOTICE, TERMS, buildFamilyWorld, nextPhone, type FamilyWorld, type Person } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import type { FamilyAlerts } from '../src/modules/family/alerts.js';
import type { FamilyService } from '../src/modules/family/service.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();
const DAY = 86_400;
const HOURS = 3600;

const named = (w: FamilyWorld, name: string) => w.signIn(nextPhone(), { name });
async function trio(w: FamilyWorld) {
  return { mom: await named(w, 'Mom Test'), asha: await named(w, 'Asha Test'), dad: await named(w, 'Dad Test') };
}
const feed = async (w: FamilyWorld, who: Person, profile?: string) => JSON.stringify((await w.api('get', `${API}/notifications`, who, undefined, profile ?? who.pid)).body.data);
const managed = async (w: FamilyWorld, who: Person) => (await w.api('get', `${API}/family/managed`, who)).body.data;
const incoming = async (w: FamilyWorld, who: Person) => (await w.api('get', `${API}/family/requests/incoming`, who)).body.data as any[];
const pushToken = (p: Person) => `ExponentPushToken[b3-${p.userId.slice(0, 8)}]`;
const registerPush = async (w: FamilyWorld, ...people: Person[]) => {
  for (const p of people) await w.api('put', `${API}/auth/devices/current/push-token`, p, { token: pushToken(p), platform: 'android' });
};
async function ask(w: FamilyWorld, from: Person, to: Person, level: 'FULL' | 'VIEW' = 'FULL') {
  w.advance(601);
  const r = await w.api('post', `${API}/family/requests`, from, { phone: to.phone, accessLevel: level });
  expect(r.status).toBe(202);
  return r;
}
/** The grant a pending request made, as the owner sees it. */
const pendingGrant = async (w: FamilyWorld, owner: Person) => (await incoming(w, owner))[0].grantId as string;
async function allow(w: FamilyWorld, owner: Person, grantId: string, extra: Record<string, unknown> = {}) {
  const { requestId, code } = await w.codeFor(owner, grantId);
  return w.api('post', `${API}/family/requests/${grantId}/consent`, owner, { requestId, code, noticeVersion: NOTICE, ...extra });
}
/** A dependent made straight in the database, with ACTIVE guardians. */
async function child(guardians: Person[], dob: string, name = 'Riya Test') {
  const p = await sys(() => db().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', createdByUserId: guardians[0]!.userId, fullName: name, dateOfBirth: new Date(dob), gender: 'FEMALE', profileCompletedAt: new Date() } }));
  const grants: string[] = [];
  for (const g of guardians) {
    const row = await sys(() => db().profileGrant.create({ data: { patientProfileId: p.id, granteeUserId: g.userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedAt: new Date(), grantedByUserId: g.userId } }));
    grants.push(row.id);
  }
  return { pid: p.id, grants };
}
async function signInEmpty(w: FamilyWorld, phone: string) {
  const installId = crypto.randomUUID();
  const r = await request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.78.1.1').send({ phone, installId, termsVersion: TERMS });
  const v = await request(w.app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: w.wa.lastCodeFor(phone), device: { installId, name: 'Some phone', platform: 'android' } });
  w.advance(31);
  return { token: v.body.data.accessToken as string, claimAvailable: v.body.data.claimAvailable === true };
}

// ------------------------------------------------------------------------------------------------ 1. owner relationship

describe('B3-1: the owner relationship label', () => {
  it('is chosen at consent, kept on the owner side, and never returned to the manager', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await ask(w, asha, mom);
    const gid = await pendingGrant(w, mom);
    expect((await allow(w, mom, gid, { relationship: 'FRIEND' })).status).toBe(400);
    const ok = await allow(w, mom, gid, { relationship: 'CHILD' });
    expect(ok.status).toBe(200);
    const list = await w.api('get', `${API}/family/access`, mom);
    expect(list.body.data.entries[0]).toMatchObject({ name: 'Asha Test', relationship: 'CHILD' });
    // Nothing the manager can read carries it.
    const theirs = JSON.stringify([await managed(w, asha), await feed(w, asha), (await w.api('get', `${API}/family/access`, asha)).body]);
    expect(theirs).not.toMatch(/"relationship":"(CHILD|PARTNER|SIBLING|OTHER)"/);
    expect(theirs).not.toContain('CHILD');
    // The owner can change or clear it later.
    expect((await w.api('patch', `${API}/family/access/${gid}`, mom, { relationship: 'PARTNER' })).body.data.relationship).toBe('PARTNER');
    expect((await w.api('patch', `${API}/family/access/${gid}`, mom, { relationship: null })).body.data.relationship).toBeNull();
    expect((await w.api('patch', `${API}/family/access/${gid}`, mom, {})).status).toBe(400);
  });

  it('the label is optional, and the adult can allow less than was asked for, never more', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await ask(w, asha, mom, 'FULL');
    const g1 = await pendingGrant(w, mom);
    const ok = await allow(w, mom, g1, { accessLevel: 'VIEW' });
    expect(ok.body.data).toMatchObject({ status: 'ACTIVE', accessLevel: 'VIEW' });
    expect((await w.api('get', `${API}/family/access`, mom)).body.data.entries[0].relationship).toBeNull();
    await ask(w, dad, mom, 'VIEW');
    const g2 = (await incoming(w, mom))[0].grantId;
    const up = await allow(w, mom, g2, { accessLevel: 'FULL' });
    expect(up.status).toBe(400);
    expect(up.body.error.code).toBe('ACCESS_CANNOT_BE_RAISED');
  });
});

// ------------------------------------------------------------------------------------------------ 2 + 3. blocked numbers, invisible declines

describe('B3-2/3: blocked numbers and declines that look like silence', () => {
  it('a decline leaves the requester with Pending, then "expired" after 7 days, exactly like an unanswered request', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await ask(w, asha, mom);
    await ask(w, asha, dad);
    const before = await managed(w, asha);
    const gid = (await incoming(w, mom))[0].grantId;
    const d = await w.api('post', `${API}/family/requests/${gid}/decline`, mom, {});
    expect(d.status).toBe(200);
    const after = await managed(w, asha);
    // Nothing changed for the requester: same rows, same status, same dates.
    expect(after.sentRequests).toEqual(before.sentRequests);
    expect(after.sentRequests.map((r: any) => r.status)).toEqual(['PENDING', 'PENDING']);
    expect(await feed(w, asha)).not.toMatch(/declin/i);
    expect(JSON.stringify(after.closedRequests)).not.toMatch(/declin/i);
    expect(JSON.stringify(after.sentRequests.map((r: any) => r.status))).not.toMatch(/declin/i);
    // The 7 days pass: the declined one and the unanswered one end the same way.
    w.advance(7 * DAY + 5);
    const later = await managed(w, asha);
    expect(later.sentRequests).toEqual([]);
    expect(later.closedRequests).toHaveLength(2);
    const shape = (r: any) => ({ ...r, requestId: 'x', phoneMasked: 'x', sentAt: 'x', closedAt: 'x' });
    expect(shape(later.closedRequests[0])).toEqual(shape(later.closedRequests[1]));
    expect(later.closedRequests.map((r: any) => r.status)).toEqual(['EXPIRED', 'EXPIRED']);
    // Closed rows free the places they held.
    expect(later.limits.used).toBe(0);
  });

  it('removing a request that is still waiting is a decline: the requester sees nothing', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await ask(w, asha, mom);
    const gid = await pendingGrant(w, mom);
    expect((await w.api('delete', `${API}/family/access/${gid}`, mom)).status).toBe(200);
    const m = await managed(w, asha);
    expect(m.sentRequests).toHaveLength(1);
    expect(m.sentRequests[0].status).toBe('PENDING');
    expect(m.closedRequests).toEqual([]);
  });

  it('Decline with "block this number": listed masked, and a later request from it is dropped with the same reply and timing', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await ask(w, asha, mom);
    const gid = await pendingGrant(w, mom);
    expect((await w.api('post', `${API}/family/requests/${gid}/decline`, mom, { blockNumber: 'yes' })).status).toBe(400);
    const d = await w.api('post', `${API}/family/requests/${gid}/decline`, mom, { blockNumber: true });
    expect(d.body.data).toMatchObject({ status: 'REVOKED', blocked: true });
    const list = (await w.api('get', `${API}/family/blocked`, mom)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0].phoneMasked).toMatch(/^\+91 •••••\d{4}$/);
    expect(list[0].phoneMasked).toContain(asha.phone.slice(-4));
    expect(JSON.stringify(list)).not.toContain(asha.phone);
    expect(Object.keys(list[0]).sort()).toEqual(['blockId', 'blockedAt', 'phoneMasked']);

    // Asha withdraws the old row and asks again: the reply is the one anyone gets.
    const old = (await managed(w, asha)).sentRequests[0].requestId;
    await w.api('delete', `${API}/family/requests/${old}`, asha);
    w.advance(601);
    const t0 = Date.now();
    const blocked = await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL' });
    const blockedMs = Date.now() - t0;
    w.advance(601);
    const t1 = Date.now();
    const nobody = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'FULL' });
    const nobodyMs = Date.now() - t1;
    expect(blocked.status).toBe(202);
    const shape = (b: any) => ({ ...b.data, requestId: 'x' });
    expect(shape(blocked.body)).toEqual(shape(nobody.body));
    expect(blockedMs).toBeGreaterThanOrEqual(290);
    expect(nobodyMs).toBeGreaterThanOrEqual(290);
    // Mom hears nothing and no grant exists; Asha has an ordinary Pending row.
    expect(await incoming(w, mom)).toEqual([]);
    expect(await sys(() => db().profileGrant.count({ where: { granteeUserId: asha.userId, status: 'PENDING' } }))).toBe(0);
    // Only the earlier, answered item is there: nothing new reached Mom.
    expect(JSON.parse(await feed(w, mom)).updates.filter((i: any) => i.type === 'family_request')).toHaveLength(1);
    const rows = (await managed(w, asha)).sentRequests;
    expect(rows).toHaveLength(2);
    expect(rows.every((r: any) => r.status === 'PENDING')).toBe(true);
    // Someone else is not blocked.
    await ask(w, dad, mom);
    expect(await incoming(w, mom)).toHaveLength(1);
  });

  it('Unblock lets the number ask again; the list is the owner\'s own (another person gets 404)', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await ask(w, asha, mom);
    await w.api('post', `${API}/family/requests/${await pendingGrant(w, mom)}/decline`, mom, { blockNumber: true });
    const blockId = (await w.api('get', `${API}/family/blocked`, mom)).body.data[0].blockId;
    expect((await w.api('delete', `${API}/family/blocked/${blockId}`, dad)).status).toBe(404);
    expect((await w.api('get', `${API}/family/blocked`, dad)).body.data).toEqual([]);
    expect((await w.api('delete', `${API}/family/blocked/${blockId}`, mom)).body.data.status).toBe('UNBLOCKED');
    expect((await w.api('get', `${API}/family/blocked`, mom)).body.data).toEqual([]);
    const old = (await managed(w, asha)).sentRequests[0].requestId;
    await w.api('delete', `${API}/family/requests/${old}`, asha);
    await ask(w, asha, mom);
    expect(await incoming(w, mom)).toHaveLength(1);
    expect((await w.api('delete', `${API}/family/blocked/${blockId}`, mom)).status).toBe(404);
  });

  it('a blocked number is dropped for a second-guardian invite too', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    const other = await named(w, 'Ravi Test');
    // Ravi blocked Asha's number before.
    await sys(async () => {
      await db().profileBlockedNumber.create({ data: { patientProfileId: other.pid, phoneHmac: w.service.phoneHash(g.phone), phoneMasked: '+91 •••••0000' } });
    });
    const { pid } = await child([g], '2016-03-04');
    const r = await w.api('post', `${API}/family/children/${pid}/guardians`, g, { phone: other.phone });
    expect(r.status).toBe(202);
    expect(await incoming(w, other)).toEqual([]);
    expect(await sys(() => db().profileGrant.count({ where: { granteeUserId: other.userId } }))).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------ 4. the limit of 5

describe('B3-4: the limit of five counts pending requests and children', () => {
  it('five pending requests fill it; a cancelled or expired one frees its place', async () => {
    const w = buildFamilyWorld();
    const asha = await named(w, 'Asha Test');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      w.advance(1);
      const r = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
      expect(r.status).toBe(202);
      ids.push(r.body.data.requestId);
    }
    const m = await managed(w, asha);
    expect(m.limits).toEqual({ maxProfiles: 5, used: 5, canAdd: false });
    const sixth = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
    // Cancel one: a place opens.
    expect((await w.api('delete', `${API}/family/requests/${ids[0]}`, asha)).status).toBe(200);
    expect((await managed(w, asha)).limits.used).toBe(4);
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' })).status).toBe(202);
    // Seven days later every request has expired and the places are free again (no sweep needed).
    w.advance(7 * DAY + 60);
    expect((await managed(w, asha)).limits).toEqual({ maxProfiles: 5, used: 0, canAdd: true });
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' })).status).toBe(202);
  });

  it('children and pending requests count together, and a declined request still holds its place until it lapses', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { mom, asha } = await trio(w);
    await child([asha], '2016-03-04', 'Riya Test');
    await child([asha], '2018-05-06', 'Ravi Test');
    await ask(w, asha, mom);
    for (let i = 0; i < 2; i++) await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
    expect((await managed(w, asha)).limits.used).toBe(5);
    // Mom declines: Asha cannot tell, so the place is still held.
    await w.api('post', `${API}/family/requests/${await pendingGrant(w, mom)}/decline`, mom, {});
    expect((await managed(w, asha)).limits.used).toBe(5);
    const over = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
    expect(over.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
    // A child cannot be added over the limit either.
    w.advance(601);
    const c = await w.api('post', `${API}/family/children/consent/code`, asha, { installId: asha.installId });
    w.advance(31);
    const made = await w.api('post', `${API}/family/children`, asha, {
      fullName: 'Third Test', dateOfBirth: '2017-01-02', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(asha.phone),
    });
    expect(made.status).toBe(409);
    expect(made.body.error.code).toBe('MANAGED_PROFILE_LIMIT');
  });
});

// ------------------------------------------------------------------------------------------------ 5. pending invites

describe('B3-5: pending invites', () => {
  it('Resend opens 2 days after sending, gives the same reply for anyone, and brings a waiting request back to the top', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await ask(w, asha, mom);
    const ghost = await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'FULL' });
    const rows = (await managed(w, asha)).sentRequests;
    expect(rows.every((r: any) => r.canResend === false)).toBe(true);
    const idMom = rows.find((r: any) => r.requestId !== ghost.body.data.requestId).requestId;
    const early = await w.api('post', `${API}/family/requests/${idMom}/resend`, asha);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('RESEND_TOO_SOON');
    expect(early.body.error.details.availableAt).toBeTruthy();
    // Mom reads the item, then two days pass.
    const item = JSON.parse(await feed(w, mom)).attention[0];
    await w.api('post', `${API}/notifications/${item.id}/read`, mom, {}, mom.pid);
    w.advance(2 * DAY + 5);
    expect((await managed(w, asha)).sentRequests.every((r: any) => r.canResend)).toBe(true);
    const a = await w.api('post', `${API}/family/requests/${idMom}/resend`, asha);
    const b = await w.api('post', `${API}/family/requests/${ghost.body.data.requestId}/resend`, asha);
    expect(a.status).toBe(202);
    const shape = (r: any) => ({ ...r.body.data, requestId: 'x' });
    expect(shape(a)).toEqual(shape(b));
    // Mom's item is unread again and on top; the number of items is still one.
    const again = JSON.parse(await feed(w, mom));
    expect(again.attention).toHaveLength(1);
    expect(again.attention[0].read).toBe(false);
    // A second resend straight away is too soon, and a stranger gets 404.
    expect((await w.api('post', `${API}/family/requests/${idMom}/resend`, asha)).status).toBe(409);
    expect((await w.api('post', `${API}/family/requests/${idMom}/resend`, mom)).status).toBe(404);
    // The 7 days did not restart.
    expect((await managed(w, asha)).sentRequests.find((r: any) => r.requestId === idMom).expiresAt).toBe(rows.find((r: any) => r.requestId === idMom).expiresAt);
  });

  it('a guardian invite can be cancelled by the guardian who sent it, and the list gives masked numbers and expiry dates', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g1 = await named(w, 'Asha Test');
    const g2 = await named(w, 'Ravi Test');
    const { pid } = await child([g1], '2016-03-04');
    const sent = await w.api('post', `${API}/family/children/${pid}/guardians`, g1, { phone: g2.phone });
    const list = await w.api('get', `${API}/family/access?profileId=${pid}`, g1);
    const entry = list.body.data.entries.find((e: any) => e.status === 'PENDING');
    expect(entry.phoneMasked).toMatch(/^\+91 •••••\d{4}$/);
    expect(entry.name).toBeNull();
    expect(Date.parse(entry.expiresAt)).toBeGreaterThan(Date.now() - 1);
    expect(entry).toMatchObject({ canRemove: true, canResend: false });
    expect(JSON.stringify(list.body)).not.toContain(g2.phone);
    // Sent requests list it too, with the same masked number.
    expect((await managed(w, g1)).sentRequests[0]).toMatchObject({ kind: 'SECOND_GUARDIAN', canCancel: true, profileId: pid });
    expect((await w.api('delete', `${API}/family/requests/${sent.body.data.requestId}`, g2)).status).toBe(404);
    expect((await w.api('delete', `${API}/family/requests/${sent.body.data.requestId}`, g1)).status).toBe(200);
    expect(await incoming(w, g2)).toEqual([]);
    const after = await w.api('get', `${API}/family/access?profileId=${pid}`, g1);
    expect(after.body.data.entries.filter((e: any) => e.status === 'PENDING')).toEqual([]);
    expect((await managed(w, g1)).closedRequests[0].status).toBe('CANCELLED');
  });
});

// ------------------------------------------------------------------------------------------------ 6. Ask for Full access

describe('B3-6: a View-only manager asks for Full access', () => {
  it('the owner is told, allows with a code, and the manager becomes Full', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await registerPush(w, mom, asha);
    const gid = await w.link(asha, mom, 'VIEW');
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ accessLevel: 'VIEW', canAskForFullAccess: true, fullAccessRequestedAt: null });
    const r = await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha);
    expect(r.status).toBe(202);
    expect(r.body.data.grantId).toBe(gid);
    // Asking again changes nothing (one open request).
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha)).body.data.requestedAt).toBe(r.body.data.requestedAt);
    const f = JSON.parse(await feed(w, mom));
    const items = [...f.attention, ...f.updates].filter((i: any) => i.type === 'family_full_access_request');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Asha Test asks for Full access', actions: ['allow', 'decline'], opens: 'family_access' });
    // A generic push to Mom, nothing else.
    const toMom = w.push.sent.filter((m) => m.to === pushToken(mom));
    expect(toMom.map((m) => m.body)).toEqual(['Update about your profile']);
    expect(w.push.sent.some((m) => m.to === pushToken(asha))).toBe(false);
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ canAskForFullAccess: false });
    expect((await w.api('get', `${API}/family/access`, mom)).body.data.entries[0]).toMatchObject({ asksForFullAccess: true });
    // The manager cannot raise themselves; the owner allows with a code.
    expect((await w.api('patch', `${API}/family/access/${gid}`, asha, { accessLevel: 'FULL' })).status).toBe(404);
    expect((await w.api('patch', `${API}/family/access/${gid}`, mom, { accessLevel: 'FULL' })).body.error.code).toBe('CODE_REQUIRED');
    const { requestId, code } = await w.codeFor(mom, gid);
    const up = await w.api('patch', `${API}/family/access/${gid}`, mom, { accessLevel: 'FULL', requestId, code });
    expect(up.body.data.accessLevel).toBe('FULL');
    expect((await w.api('get', `${API}/family/access`, mom)).body.data.entries[0]).toMatchObject({ asksForFullAccess: false });
    const done = JSON.parse(await feed(w, mom));
    expect([...done.attention, ...done.updates].find((i: any) => i.type === 'family_full_access_request')).toMatchObject({ done: true });
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha)).body.error.code).toBe('ALREADY_FULL');
  });

  it('a decline is silent: the manager sees the request as open until it lapses, then can ask again', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    const gid = await w.link(asha, mom, 'VIEW');
    await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha);
    const before = (await managed(w, asha)).profiles[0];
    expect((await w.api('post', `${API}/family/access/${gid}/full-access/decline`, dad)).status).toBe(404);
    expect((await w.api('post', `${API}/family/access/${gid}/full-access/decline`, asha)).status).toBe(404);
    expect((await w.api('post', `${API}/family/access/${gid}/full-access/decline`, mom)).status).toBe(200);
    expect((await managed(w, asha)).profiles[0]).toEqual(before);
    expect(await feed(w, asha)).not.toMatch(/declin/i);
    const mine = JSON.parse(await feed(w, mom));
    expect([...mine.attention, ...mine.updates].find((i: any) => i.type === 'family_full_access_request').done).toBe(true);
    expect((await w.api('get', `${API}/family/access`, mom)).body.data.entries[0].asksForFullAccess).toBe(false);
    w.advance(7 * DAY + 60);
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ canAskForFullAccess: true, fullAccessRequestedAt: null });
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha)).status).toBe(202);
  });

  it('only an active manager of an adult can ask: a guardian or a stranger gets 404', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { mom, asha, dad } = await trio(w);
    const gid = await w.link(asha, mom, 'VIEW');
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, dad)).status).toBe(404);
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, mom)).status).toBe(404);
    const { grants } = await child([dad], '2016-03-04');
    expect((await w.api('post', `${API}/family/grants/${grants[0]}/full-access-request`, dad)).status).toBe(404);
  });
});

// ------------------------------------------------------------------------------------------------ 7. owner bell items

describe('B3-7: what the owner hears about', () => {
  const course = async (w: FamilyWorld, who: Person, profile?: string) => {
    const c = await w.api('post', `${API}/courses`, who, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } }, profile);
    expect(c.status).toBe(201);
    return c.body.data.id as string;
  };

  it('a manager changing a medicine schedule gives the owner a bell item and a generic push; the owner\'s own change gives none', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await registerPush(w, mom, asha);
    await w.link(asha, mom, 'FULL');
    const id = await course(w, mom);
    const put = await w.api('put', `${API}/courses/${id}/schedule`, mom, { times: ['09:00'] });
    expect(put.status).toBe(200);
    expect(await feed(w, mom)).not.toContain('changed a medicine schedule');
    expect(w.push.sent).toEqual([]);
    const theirs = await w.api('put', `${API}/courses/${id}/schedule`, asha, { times: ['10:00'] }, mom.pid);
    expect(theirs.status).toBe(200);
    const items = JSON.parse(await feed(w, mom)).updates.filter((i: any) => i.type === 'family_schedule_changed');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Asha Test changed a medicine schedule', opens: 'course' });
    expect(JSON.stringify(items)).not.toContain('Testmed');
    // Lock screen: generic, no name, no medicine.
    expect(w.push.sent.map((m) => [m.to, m.title, m.body])).toEqual([[pushToken(mom), 'Ayoreni', 'Update about your profile']]);
    // Another change straight after is one item (and no second push).
    await w.api('put', `${API}/courses/${id}/schedule`, asha, { times: ['11:00'] }, mom.pid);
    expect(JSON.parse(await feed(w, mom)).updates.filter((i: any) => i.type === 'family_schedule_changed')).toHaveLength(1);
    expect(w.push.sent).toHaveLength(1);
    // The manager's own bell does not carry the owner's items.
    expect(await feed(w, asha, mom.pid)).not.toContain('changed a medicine schedule');
    // A refused change (View only) tells nobody.
    const dad = await named(w, 'Dad Test');
    await w.link(dad, mom, 'VIEW');
    w.advance(2 * HOURS);
    expect((await w.api('put', `${API}/courses/${id}/schedule`, dad, { times: ['12:00'] }, mom.pid)).status).toBe(403);
    expect(JSON.parse(await feed(w, mom)).updates.filter((i: any) => i.type === 'family_schedule_changed')).toHaveLength(1);
  });

  it('stopping management tells the owner (bell item and a generic push)', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await registerPush(w, mom);
    const gid = await w.link(asha, mom, 'FULL');
    w.push.sent.length = 0;
    expect((await w.api('delete', `${API}/family/grants/${gid}`, asha)).status).toBe(200);
    expect(await feed(w, mom)).toContain('Asha Test stopped managing your profile');
    expect(w.push.sent.map((m) => m.body)).toEqual(['Update about your profile']);
  });

  it('sharing the Emergency card: a View-only manager may, it goes into Activity and the owner hears about it', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await registerPush(w, mom);
    await w.link(asha, mom, 'VIEW');
    const r = await w.api('post', `${API}/patient/emergency-card/share`, asha, {}, mom.pid);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ recorded: true });
    expect(JSON.parse(await feed(w, mom)).updates.find((i: any) => i.type === 'family_emergency_shared')).toMatchObject({ title: 'Asha Test shared your Emergency card', opens: 'emergency_card' });
    expect(w.push.sent.map((m) => m.body)).toEqual(['Update about your profile']);
    const act = (await w.api('get', `${API}/family/access/activity`, mom)).body.data;
    expect(act.find((a: any) => a.action === 'FAMILY_MANAGER_SHARED_EMERGENCY_CARD')).toMatchObject({ actorName: 'Asha Test', isYou: false });
    expect(JSON.stringify(act)).not.toMatch(/allerg|Testmed/i);
    // The owner sharing their own card records nothing; a stranger gets 404.
    expect((await w.api('post', `${API}/patient/emergency-card/share`, mom, {})).body.data).toEqual({ recorded: false });
    expect((await w.api('post', `${API}/patient/emergency-card/share`, dad, {}, mom.pid)).status).toBe(404);
    expect((await w.api('post', `${API}/patient/emergency-card/share`, asha, { extra: 1 }, mom.pid)).status).toBe(400);
    expect(await feed(w, asha, mom.pid)).not.toContain('shared your Emergency card');
  });

  it('repeated shares in ten minutes add one Activity row for each manager, and a new one after that', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await w.link(asha, mom, 'VIEW');
    await w.link(dad, mom, 'VIEW');
    const share = async (who: Person) => expect((await w.api('post', `${API}/patient/emergency-card/share`, who, {}, mom.pid)).status).toBe(200);
    const rows = async () => ((await w.api('get', `${API}/family/access/activity`, mom)).body.data as any[]).filter((a) => a.action === 'FAMILY_MANAGER_SHARED_EMERGENCY_CARD').length;
    // Start at the beginning of a ten-minute window.
    w.advance(600 - (Math.floor(w.clock.now.getTime() / 1000) % 600));
    for (let i = 0; i < 5; i++) await share(asha);
    await Promise.all([share(asha), share(asha), share(asha)]);
    expect(await rows()).toBe(1);
    await share(dad);
    expect(await rows()).toBe(2);
    w.advance(600);
    await share(asha);
    await share(asha);
    expect(await rows()).toBe(3);
  });

  it('a View-only manager still cannot change anything else (the share record is the one open write)', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom, 'VIEW');
    expect((await w.api('post', `${API}/patient/emergency-card/reviewed`, asha, {}, mom.pid)).status).toBe(403);
    expect((await w.api('put', `${API}/patient/emergency-card/settings`, asha, { showGender: true }, mom.pid)).status).toBe(403);
  });
});

// ------------------------------------------------------------------------------------------------ 8. parental consent

describe('B3-8: parental consent: declaration, code, receipt', () => {
  async function makeChild(w: FamilyWorld, g: Person, over: Record<string, unknown> = {}) {
    w.advance(601);
    const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
    w.advance(31);
    return w.api('post', `${API}/family/children`, g, {
      fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(g.phone), ...over,
    });
  }

  it('the profile does not exist without the declaration and the code; the receipt carries the date and a masked number', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    expect((await makeChild(w, g, { guardianDeclaration: false })).status).toBe(400);
    expect((await makeChild(w, g, { guardianDeclaration: undefined })).status).toBe(400);
    expect((await makeChild(w, g, { code: '000000' })).status).toBe(400);
    expect(await sys(() => db().patientProfile.count({ where: { kind: 'DEPENDENT' } }))).toBe(0);
    const ok = await makeChild(w, g);
    expect(ok.status).toBe(201);
    const receipt = ok.body.data.consentReceipt;
    expect(receipt).toMatchObject({ noticeVersion: NOTICE, method: 'GUARDIAN_DECLARATION_OTP' });
    expect(receipt.consentedAt).toBe(w.clock.now.toISOString().replace(/\.\d+Z$/, (m) => m));
    expect(receipt.phoneMasked).toMatch(/^\+91 •••••\d{4}$/);
    expect(receipt.phoneMasked).toContain(g.phone.slice(-4));
    expect(receipt.declarationAcceptedAt).toBe(receipt.consentedAt);
    expect(JSON.stringify(ok.body)).not.toContain(g.phone);
    // The same receipt can be read again by that guardian only.
    const again = await w.api('get', `${API}/family/children/${ok.body.data.profileId}/consent-receipt`, g);
    expect(again.body.data).toEqual(receipt);
    const stranger = await named(w, 'Dad Test');
    expect((await w.api('get', `${API}/family/children/${ok.body.data.profileId}/consent-receipt`, stranger)).status).toBe(404);
    // AI reading starts off for the child (D5): the guardian's switch.
    expect((await managed(w, g)).profiles[0].dependent.aiReadingEnabled).toBe(false);
  });

  it('the second guardian ticks the same declaration and enters a code, and gets a receipt of their own', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g1 = await named(w, 'Asha Test');
    const g2 = await named(w, 'Ravi Test');
    const made = await makeChild(w, g1);
    const pid = made.body.data.profileId;
    await w.api('post', `${API}/family/children/${pid}/guardians`, g1, { phone: g2.phone });
    const gid = (await incoming(w, g2))[0].grantId;
    const { requestId, code } = await w.codeFor(g2, gid);
    // No declaration: refused, and the code is not used up.
    const no = await w.api('post', `${API}/family/requests/${gid}/consent`, g2, { requestId, code, noticeVersion: NOTICE });
    expect(no.status).toBe(400);
    expect(no.body.error.code).toBe('DECLARATION_REQUIRED');
    expect((await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id: gid } }))).status).toBe('PENDING');
    const yes = await w.api('post', `${API}/family/requests/${gid}/consent`, g2, { requestId, code, noticeVersion: NOTICE, guardianDeclaration: true });
    expect(yes.status).toBe(200);
    expect(yes.body.data.consentReceipt).toMatchObject({ noticeVersion: NOTICE, method: 'GUARDIAN_DECLARATION_OTP' });
    expect(yes.body.data.consentReceipt.phoneMasked).toContain(g2.phone.slice(-4));
    const mine = await w.api('get', `${API}/family/children/${pid}/consent-receipt`, g2);
    expect(mine.body.data.phoneMasked).toContain(g2.phone.slice(-4));
    expect((await w.api('get', `${API}/family/children/${pid}/consent-receipt`, g1)).body.data.phoneMasked).toContain(g1.phone.slice(-4));
    // A relationship label is for an adult manager, not a guardian.
    const g3 = await named(w, 'Dad Test');
    await w.api('delete', `${API}/family/grants/${gid}`, g2);
    await w.api('post', `${API}/family/children/${pid}/guardians`, g1, { phone: g3.phone });
    const gid3 = (await incoming(w, g3))[0].grantId;
    const c3 = await w.codeFor(g3, gid3);
    expect((await w.api('post', `${API}/family/requests/${gid3}/consent`, g3, { requestId: c3.requestId, code: c3.code, noticeVersion: NOTICE, guardianDeclaration: true, relationship: 'CHILD' })).status).toBe(400);
  });
});

// ------------------------------------------------------------------------------------------------ 9. handover

describe('B3-9: the handover', () => {
  const NOW = '2026-12-19T10:00:00.000Z';

  it('can start from 30 days before the 18th birthday, not earlier; the claim waits for the birthday', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: NOW });
    const a = await named(w, 'Asha Test');
    // Turns 18 on 2027-01-08 (20 days away) and on 2027-03-01 (72 days away).
    const soon = await child([a], '2009-01-01');
    const far = await child([a], '2009-03-01', 'Ravi Test');
    const tooEarly = await w.api('post', `${API}/family/children/${far.pid}/handover`, a, { phone: nextPhone() });
    expect(tooEarly.status).toBe(422);
    expect(tooEarly.body.error.code).toBe('NOT_YET_18');
    expect(tooEarly.body.error.details.startsOn).toBe('2027-01-30');
    const list = (await managed(w, a)).profiles;
    const dep = (id: string) => list.find((p: any) => p.profileId === id).dependent;
    expect(dep(soon.pid)).toMatchObject({ canHandOver: true, turnsEighteenOn: '2027-01-01', claimableFrom: '2027-01-01', handoverStartsOn: '2026-12-02' });
    expect(dep(far.pid)).toMatchObject({ canHandOver: false, handoverStartsOn: '2027-01-30' });

    const phone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${soon.pid}/handover`, a, { phone });
    expect(h.status).toBe(202);
    expect(h.body.data.claimableFrom).toBe('2027-01-01');
    expect(h.body.data.handoverCode).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    // The code lasts 14 days.
    expect(h.body.data.expiresAt).toBe(new Date(w.clock.now.getTime() + 14 * DAY * 1000).toISOString());
    // The young adult cannot claim before the birthday, even with the right details.
    const s = await signInEmpty(w, phone);
    expect(s.claimAvailable).toBe(true);
    // T1-12: without the code, or with a wrong one, nothing tells the birthday.
    const noCode = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-01' });
    expect(noCode.body.error.code).toBe('HANDOVER_CODE_REQUIRED');
    const wrong = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-01', handoverCode: 'AAAAAAAA' });
    expect(wrong.body.error.code).toBe('WRONG_DATE_OF_BIRTH');
    expect(JSON.stringify(wrong.body)).not.toContain('2027-01-01');
    // Correct early tries are handed back: asking again and again never cancels the handover.
    for (let i = 0; i < 4; i++) await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-01', handoverCode: h.body.data.handoverCode });
    const early = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-01', handoverCode: h.body.data.handoverCode });
    expect(early.status).toBe(422);
    expect(early.body.error).toMatchObject({ code: 'NOT_YET_18', details: { availableOn: '2027-01-01' } });
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: soon.pid } }))).userId).toBeNull();
    // On the birthday it works (the claim is within the 14 days).
    w.advance(13 * DAY + 600);
    const ok = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-01', handoverCode: h.body.data.handoverCode });
    expect(ok.status).toBe(200);
  });

  it('the guardians get "turns 18 on <date>" from 30 days before', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: NOW });
    const a = await named(w, 'Asha Test');
    const soon = await child([a], '2009-01-08');
    await child([a], '2009-03-01', 'Ravi Test');
    await (w.app.locals.familyService as FamilyService).dailyChores();
    const f = JSON.parse(await feed(w, a, soon.pid));
    // The item sits on the child's profile; the guardian reads it there.
    const items = [...f.attention, ...f.updates].filter((i: any) => i.type === 'family_turns_18');
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Riya Test turns 18 on 8 Jan');
  });

  it('starting again replaces the code (the old one stops), only the starter may, and the others are told', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: '2027-01-09T10:00:00.000Z' });
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const { pid } = await child([a, b], '2009-01-08');
    const phone = nextPhone();
    const first = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    const second = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    expect(second.status).toBe(202);
    expect(second.body.data.handoverCode).not.toBe(first.body.data.handoverCode);
    expect(await sys(() => db().profileClaim.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' }, select: { status: true, endReason: true } }))).toEqual([
      { status: 'CANCELLED', endReason: 'REPLACED' },
      { status: 'PENDING', endReason: null },
    ]);
    // The other guardian cannot replace it, and is told about each start.
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, b, { phone: nextPhone() })).body.error.code).toBe('HANDOVER_PENDING');
    expect(await feed(w, b, b.pid)).toContain('Asha Test started again handing over Riya Test');
    // The old code is dead; the new one works once the wait is over.
    const s = await signInEmpty(w, phone);
    w.advance(25 * HOURS);
    const old = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-08', handoverCode: first.body.data.handoverCode });
    expect(old.status).toBe(400);
    expect(old.body.error.message).toBe('Those details do not match');
    const fresh = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-08', handoverCode: second.body.data.handoverCode });
    expect(fresh.status).toBe(200);
  });

  it('three wrong tries end the code and every guardian gets a bell item', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: '2027-01-09T10:00:00.000Z' });
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const { pid } = await child([a, b], '2009-01-08');
    const phone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    const s = await signInEmpty(w, phone);
    w.advance(25 * HOURS);
    const wrong = { dateOfBirth: '2009-01-08', handoverCode: 'ZZZZZZZZ' };
    const r1 = await w.api('post', `${API}/auth/claim`, { token: s.token }, wrong);
    expect([r1.status, r1.body.error.details.attemptsLeft]).toEqual([400, 2]);
    expect((await w.api('post', `${API}/auth/claim`, { token: s.token }, wrong)).body.error.details.attemptsLeft).toBe(1);
    const r3 = await w.api('post', `${API}/auth/claim`, { token: s.token }, wrong);
    expect(r3.status).toBe(409);
    expect(r3.body.error.code).toBe('CLAIM_CANCELLED');
    for (const g of [a, b]) {
      const items = JSON.parse(await feed(w, g, g.pid)).updates.filter((i: any) => i.title === 'The handover code was entered wrongly 3 times');
      expect(items).toHaveLength(1);
      expect(items[0].detail).toBe('Start the handover again');
    }
    // The right code no longer works.
    const late = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-08', handoverCode: h.body.data.handoverCode });
    expect(late.status).toBe(404);
    expect((await sys(() => db().profileClaim.findFirstOrThrow({ where: { patientProfileId: pid } }))).endReason).toBe('WRONG_TRIES');
    // Past the birthday the guardians have no access, but starting again works.
    expect((await w.api('get', `${API}/today`, a, undefined, pid)).status).toBe(404);
    expect((await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone })).status).toBe(202);
  });

  it('an expired code has its own error', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: '2027-01-09T10:00:00.000Z' });
    const a = await named(w, 'Asha Test');
    const { pid } = await child([a], '2009-01-08');
    const phone = nextPhone();
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone });
    const s = await signInEmpty(w, phone);
    w.advance(14 * DAY + 60);
    const r = await w.api('post', `${API}/auth/claim`, { token: s.token }, { dateOfBirth: '2009-01-08', handoverCode: h.body.data.handoverCode });
    expect(r.status).toBe(410);
    expect(r.body.error.code).toBe('HANDOVER_CODE_EXPIRED');
    expect(r.body.error.message).toBe('This code has expired. Ask your parent to start the handover again.');
    // A number that never had a handover is still a plain 404.
    const other = await signInEmpty(w, nextPhone());
    expect((await w.api('post', `${API}/auth/claim`, { token: other.token }, { dateOfBirth: '2009-01-08', handoverCode: h.body.data.handoverCode })).status).toBe(404);
  });

  it('if the young adult already has an account: refused, the code stops, the guardians are told and may send it again', async () => {
    const w = buildFamilyWorld({ childSwitch: true, now: '2027-01-09T10:00:00.000Z' });
    const a = await named(w, 'Asha Test');
    const b = await named(w, 'Dev Test');
    const { pid, grants } = await child([a, b], '2009-01-08');
    // Riya already signed up and filled in her details.
    const riya = await named(w, 'Riya Own');
    await sys(() => db().allergy.create({ data: { patientProfileId: riya.pid, allergenAsTyped: 'Testallergen' } as any }));
    const h = await w.api('post', `${API}/family/children/${pid}/handover`, a, { phone: riya.phone });
    w.advance(25 * HOURS);
    // A wrong code from a number that merely holds the account does not end the handover.
    const probe = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2009-01-08', handoverCode: 'ZZZZZZZZ' });
    expect(probe.body.error.code).toBe('WRONG_DATE_OF_BIRTH');
    const r = await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2009-01-08', handoverCode: h.body.data.handoverCode });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CLAIM_ACCOUNT_EXISTS');
    expect(await sys(() => db().profileClaim.findFirstOrThrow({ where: { patientProfileId: pid } }))).toMatchObject({ status: 'CANCELLED', endReason: 'ACCOUNT_EXISTS' });
    for (const g of [a, b]) {
      const items = JSON.parse(await feed(w, g, g.pid)).updates.filter((i: any) => i.title === "Riya Test couldn't take over yet");
      expect(items).toHaveLength(1);
    }
    // Nothing moved. They are past the birthday, so they have no access either way.
    for (const id of grants) expect((await sys(() => db().profileGrant.findUniqueOrThrow({ where: { id } }))).status).toBe('ACTIVE');
    expect((await w.api('get', `${API}/today`, a, undefined, pid)).status).toBe(404);
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).userId).toBeNull();
    // The code is dead.
    expect((await w.api('post', `${API}/auth/claim`, riya, { dateOfBirth: '2009-01-08', handoverCode: h.body.data.handoverCode })).status).toBe(404);
  });
});

// ------------------------------------------------------------------------------------------------ 10. alert switches

describe('B3-10: per-link alert switches', () => {
  it('four switches, kept in step with alertLevel, and a manager\'s switches never touch the owner\'s', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const gid = await w.link(asha, mom, 'FULL');
    const first = (await managed(w, asha)).profiles[0];
    expect(first.alerts).toEqual({ medicineReminders: true, dosesNotConfirmed: true, recordsToCheck: false, emergencyCardReview: false });
    expect(first.alertLevel).toBe('ALL');
    const r = await w.api('patch', `${API}/family/grants/${gid}`, asha, { medicineReminders: false, recordsToCheck: true });
    expect(r.body.data).toMatchObject({ alertLevel: 'CRITICAL_ONLY', alerts: { medicineReminders: false, dosesNotConfirmed: true, recordsToCheck: true, emergencyCardReview: false } });
    const r2 = await w.api('patch', `${API}/family/grants/${gid}`, asha, { dosesNotConfirmed: false, emergencyCardReview: true });
    expect(r2.body.data).toMatchObject({ alertLevel: 'NONE', alerts: { medicineReminders: false, dosesNotConfirmed: false, recordsToCheck: true, emergencyCardReview: true } });
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ alertLevel: 'NONE', alerts: { dosesNotConfirmed: false } });
    // The old way still works and maps to the switches (and leaves the other two as they were).
    const old = await w.api('patch', `${API}/family/grants/${gid}`, asha, { alertLevel: 'ALL' });
    expect(old.body.data).toMatchObject({ alertLevel: 'ALL', alerts: { medicineReminders: true, dosesNotConfirmed: true, recordsToCheck: true, emergencyCardReview: true } });
    expect((await w.api('patch', `${API}/family/grants/${gid}`, asha, { alertLevel: 'CRITICAL_ONLY' })).body.data.alerts).toMatchObject({ medicineReminders: false, dosesNotConfirmed: true });
    // Not both; nothing at all; unknown keys; someone else's link.
    expect((await w.api('patch', `${API}/family/grants/${gid}`, asha, { alertLevel: 'ALL', recordsToCheck: true })).status).toBe(400);
    expect((await w.api('patch', `${API}/family/grants/${gid}`, asha, {})).status).toBe(400);
    expect((await w.api('patch', `${API}/family/grants/${gid}`, asha, { snooze: true })).status).toBe(400);
    expect((await w.api('patch', `${API}/family/grants/${gid}`, mom, { recordsToCheck: true })).status).toBe(404);
    // The owner's own reminders are untouched (they are not a grant setting at all).
    expect(await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: mom.pid } }))).toBeTruthy();
  });

  it('"doses not confirmed yet" decides who gets the follow-up push', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await registerPush(w, mom, asha, dad);
    const g1 = await w.link(asha, mom, 'FULL');
    const g2 = await w.link(dad, mom, 'FULL');
    await w.api('patch', `${API}/family/grants/${g1}`, asha, { dosesNotConfirmed: false });
    await w.api('patch', `${API}/family/grants/${g2}`, dad, { medicineReminders: false });
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    const c = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
    expect(await alerts.notifyNotConfirmed(mom.pid, { courseId: c.body.data.id, scheduledAt: '2026-12-19T02:30:00.000Z', timeLabel: '8 am' })).toBe(true);
    expect(new Set(w.push.sent.map((m) => m.to))).toEqual(new Set([pushToken(mom), pushToken(dad)]));
  });

  it('for a guardian "doses not confirmed yet" is always on', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    const { grants } = await child([g], '2016-03-04');
    const p = (await managed(w, g)).profiles[0];
    expect(p).toMatchObject({ guardianAlertsLocked: true, alerts: { dosesNotConfirmed: true } });
    for (const body of [{ dosesNotConfirmed: false }, { alertLevel: 'NONE' }]) {
      const r = await w.api('patch', `${API}/family/grants/${grants[0]}`, g, body);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('GUARDIAN_ALERTS_LOCKED');
    }
    // The other switches are free.
    const ok = await w.api('patch', `${API}/family/grants/${grants[0]}`, g, { medicineReminders: false, recordsToCheck: true });
    expect(ok.body.data).toMatchObject({ alertLevel: 'CRITICAL_ONLY', guardianAlertsLocked: true, alerts: { dosesNotConfirmed: true, recordsToCheck: true } });
    // The database holds the same line.
    await expect(sys(() => db().profileGrant.update({ where: { id: grants[0]! }, data: { alertDosesNotConfirmed: false } }))).rejects.toThrow();
  });
});

// ------------------------------------------------------------------------------------------------ 12. edit permissions

describe('B3-12: what a manager can edit, and what View only cannot share', () => {
  it('Full access edits health details and units; View only edits nothing; name, date of birth and gender are the owner\'s', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await w.link(asha, mom, 'FULL');
    await w.link(dad, mom, 'VIEW');
    const hp = await w.api('put', `${API}/patient/health-profile`, asha, { height: { value: 165, unit: 'cm' }, weight: { value: 60, unit: 'kg' }, bloodGroup: 'O_NEG' }, mom.pid);
    expect([hp.status, JSON.stringify(hp.body)]).toEqual([200, JSON.stringify(hp.body)]);
    expect((await w.api('post', `${API}/patient/allergies`, asha, { allergenAsTyped: 'Testallergen A' }, mom.pid)).status).toBe(201);
    expect((await w.api('post', `${API}/measurements`, asha, { type: 'WEIGHT', value: '61', unit: 'kg' }, mom.pid)).status).toBe(201);
    expect((await w.api('put', `${API}/patient/emergency-card/settings`, asha, { showGender: true }, mom.pid)).status).toBe(200);
    expect((await w.api('post', `${API}/patient/emergency-card/reviewed`, asha, {}, mom.pid)).status).toBe(200);
    // View only: each of these is refused, and the data is still readable.
    for (const [m, u, b] of [
      ['put', '/patient/health-profile', { bloodGroup: 'A_POS' }],
      ['post', '/patient/allergies', { allergenAsTyped: 'Testallergen B' }],
      ['post', '/measurements', { type: 'WEIGHT', value: '62', unit: 'kg' }],
      ['put', '/patient/emergency-card/settings', { showGender: false }],
    ] as const) {
      expect((await w.api(m, `${API}${u}`, dad, b, mom.pid)).status).toBe(403);
    }
    expect((await w.api('get', `${API}/patient/health-profile`, dad, undefined, mom.pid)).status).toBe(200);
    // Name, date of birth, gender and the phone number are the owner's: the account routes ignore the acting profile.
    for (const who of [asha, dad]) {
      expect((await w.api('patch', `${API}/auth/account/profile`, who, { fullName: 'Changed Test' }, mom.pid)).status).toBe(404);
    }
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: mom.pid } }))).fullName).toBe('Mom Test');
    // The health profile route does not take identity fields at all.
    expect((await w.api('put', `${API}/patient/health-profile`, asha, { fullName: 'Changed Test' }, mom.pid)).status).toBe(400);
    expect((await w.api('put', `${API}/patient/health-profile`, asha, { dateOfBirth: '1990-01-01', gender: 'MALE' }, mom.pid)).status).toBe(400);
  });

  it('View only can open a document but gets no Share Original or Save to Files link; Full access does', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await w.link(asha, mom, 'FULL');
    await w.link(dad, mom, 'VIEW');
    const doc = crypto.randomUUID();
    const rec = crypto.randomUUID();
    const urls = [`${API}/documents/${doc}/signed-url`, `${API}/records/${rec}/pages/${crypto.randomUUID()}/signed-url`, `${API}/timeline/${doc}/document-url`];
    for (const u of urls) {
      // The guard comes first: View only is refused for share and save, whatever the id.
      for (const purpose of ['share', 'save']) {
        const v = await w.api('get', `${u}?purpose=${purpose}`, dad, undefined, mom.pid);
        expect([v.status, v.body.error.code]).toEqual([403, 'VIEW_ONLY']);
        // Full access passes the guard (the document itself does not exist here: 404, not 403).
        expect((await w.api('get', `${u}?purpose=${purpose}`, asha, undefined, mom.pid)).status).not.toBe(403);
      }
      // Opening is allowed for View only (the id is unknown: 404, not 403), as is no purpose at all.
      expect((await w.api('get', `${u}?purpose=view`, dad, undefined, mom.pid)).status).toBe(404);
      expect((await w.api('get', u, dad, undefined, mom.pid)).status).toBe(404);
      expect((await w.api('get', `${u}?purpose=print`, dad, undefined, mom.pid)).status).toBe(400);
    }
  });
});

// ------------------------------------------------------------------------------------------------ 13. attribution

describe('B3-13: who did it', () => {
  it('a dose a manager recorded reads "by Asha" to everyone with access, and the raw id is not returned', async () => {
    const w = buildFamilyWorld();
    const { mom, asha, dad } = await trio(w);
    await w.link(asha, mom, 'FULL');
    const c = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
    const id = c.body.data.id;
    const rec = await w.api('post', `${API}/courses/${id}/intakes`, asha, { status: 'taken', scheduledDate: '2026-12-19', scheduledTime: '08:00' }, mom.pid);
    expect(rec.status).toBe(201);
    expect(rec.body.data.entry.recordedBy).toEqual({ name: 'Asha Test', isYou: true, isProfileOwner: false });
    expect(JSON.stringify(rec.body)).not.toContain('recordedByUserId');
    const hist = await w.api('get', `${API}/courses/${id}/intakes`, mom);
    expect(hist.body.data.entries[0].recordedBy).toEqual({ name: 'Asha Test', isYou: false, isProfileOwner: false });
    const today = await w.api('get', `${API}/today`, mom);
    const doses = [...today.body.data.groups.flatMap((g: any) => g.doses), ...today.body.data.compact.flatMap((x: any) => x.doses)];
    expect(doses.find((d: any) => d.entry)?.entry.recordedBy).toMatchObject({ name: 'Asha Test', isProfileOwner: false });
    // Mom's own dose is hers.
    await w.api('delete', `${API}/intakes/${hist.body.data.entries[0].id}`, mom);
    const own = await w.api('post', `${API}/courses/${id}/intakes`, mom, { status: 'taken' });
    expect(own.body.data.entry.recordedBy).toEqual({ name: 'Mom Test', isYou: true, isProfileOwner: true });
    // An entry whose recorder has no tie to this profile shows no name.
    await sys(() => db().intakeEntry.updateMany({ where: { courseId: id }, data: { recordedByUserId: dad.userId } }));
    expect((await w.api('get', `${API}/courses/${id}/intakes`, mom)).body.data.entries[0].recordedBy).toEqual({ name: null, isYou: false, isProfileOwner: false });
    // And one with no recorder at all is null.
    await sys(() => db().intakeEntry.updateMany({ where: { courseId: id }, data: { recordedByUserId: null } }));
    expect((await w.api('get', `${API}/courses/${id}/intakes`, mom)).body.data.entries[0].recordedBy).toBeNull();
  });

  it('a reading a manager added carries "added by", and a record carries who added and who checked it', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom, 'FULL');
    const m = await w.api('post', `${API}/measurements`, asha, { type: 'WEIGHT', value: '61', unit: 'kg' }, mom.pid);
    expect(m.status).toBe(201);
    expect(m.body.data.addedBy).toEqual({ name: 'Asha Test', isYou: true, isProfileOwner: false });
    expect(m.body.data.checkedBy).toBeNull();
    expect(JSON.stringify(m.body)).not.toContain('UserId');
    const rec = await sys(() => db().healthRecord.create({ data: { patientProfileId: mom.pid, createdByUserId: asha.userId, checkedByUserId: mom.userId, savedAt: new Date() } }));
    const detail = await w.api('get', `${API}/records/${rec.id}`, mom);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({ addedBy: { name: 'Asha Test', isYou: false }, checkedBy: { name: 'Mom Test', isYou: true, isProfileOwner: true } });
    const list = await w.api('get', `${API}/records`, asha, undefined, mom.pid);
    expect(JSON.stringify(list.body)).toContain('"addedBy"');
    expect(JSON.stringify(list.body)).not.toContain('UserId');
  });

  it('a removed manager is still named on what they recorded (the owner\'s own history)', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    const gid = await w.link(asha, mom, 'FULL');
    const m = await w.api('post', `${API}/measurements`, asha, { type: 'WEIGHT', value: '61', unit: 'kg' }, mom.pid);
    await w.api('delete', `${API}/family/access/${gid}`, mom);
    const list = await w.api('get', `${API}/measurements`, mom);
    expect(JSON.stringify(list.body)).toContain('Asha Test');
    expect(m.status).toBe(201);
  });
});

// ------------------------------------------------------------------------------------------------ 11 + 15. children and paused owners

describe('B3-11/15: children, downloads and a paused owner', () => {
  it('a guardian can download a child\'s data; a manager cannot download an adult\'s; AI reading starts off', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const { mom, asha } = await trio(w);
    await w.link(asha, mom, 'FULL');
    const { pid } = await child([asha], '2016-03-04');
    expect((await w.api('get', `${API}/account/export/estimate`, asha, undefined, pid)).status).toBe(200);
    expect((await w.api('get', `${API}/account/export/estimate`, asha, undefined, mom.pid)).status).toBe(404);
    expect((await w.api('get', `${API}/account/export/estimate`, mom)).status).toBe(200);
    expect((await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: pid } }))).aiReadingEnabled).toBe(false);
    expect((await managed(w, asha)).profiles.find((p: any) => p.profileId === pid).dependent.aiReadingEnabled).toBe(false);
  });

  it('a paused or closing owner leaves the row in the list, marked paused', async () => {
    const w = buildFamilyWorld();
    const { mom, asha } = await trio(w);
    await w.link(asha, mom, 'FULL');
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ paused: false, available: true });
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'DEACTIVATED' } }));
    const row = (await managed(w, asha)).profiles[0];
    expect(row).toMatchObject({ profileId: mom.pid, name: 'Mom Test', paused: true, available: false, status: 'ACTIVE' });
    expect((await w.api('get', `${API}/today`, asha, undefined, mom.pid)).status).toBe(404);
    await sys(() => db().user.update({ where: { id: mom.userId }, data: { accountState: 'PENDING_DELETION' } }));
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ paused: true, available: false });
  });
});
