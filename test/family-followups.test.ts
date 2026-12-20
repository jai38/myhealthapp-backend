/**
 * Phase 12 B4: follow-ups for PR-06 v1.3. Real phone sign-in on the real app; synthetic people only ("Asha Test", "Mom Test",
 * "Testmed A 500 mg", "Testcond ...").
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

const named = (w: FamilyWorld, name: string) => w.signIn(nextPhone(), { name });
const managed = async (w: FamilyWorld, who: Person) => (await w.api('get', `${API}/family/managed`, who)).body.data;
const incoming = async (w: FamilyWorld, who: Person) => (await w.api('get', `${API}/family/requests/incoming`, who)).body.data as any[];
const feed = async (w: FamilyWorld, who: Person, profile?: string) => JSON.stringify((await w.api('get', `${API}/notifications`, who, undefined, profile ?? who.pid)).body.data);

// ------------------------------------------------------------------------------------------------ 1. requester labels

describe('B4-1: the requester\'s own name and relationship', () => {
  it('is stored on the requester side, returned in /family/managed, and never shown to the owner', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    w.advance(601);
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL', relationship: 'AUNT' })).status).toBe(400);
    expect((await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL', displayName: '' })).status).toBe(400);
    const r = await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'FULL', displayName: 'Maami Label', relationship: 'PARENT' });
    expect(r.status).toBe(202);
    const inc = await incoming(w, mom);
    expect(inc).toHaveLength(1);
    const { requestId, code } = await w.codeFor(mom, inc[0].grantId);
    expect((await w.api('post', `${API}/family/requests/${inc[0].grantId}/consent`, mom, { requestId, code, noticeVersion: NOTICE })).status).toBe(200);
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ name: 'Mom Test', displayName: 'Maami Label', relationship: 'PARENT' });
    // The owner never sees either, on any family route or in the bell.
    const theirs = JSON.stringify([inc, (await w.api('get', `${API}/family/access`, mom)).body, (await w.api('get', `${API}/family/access/activity`, mom)).body, await feed(w, mom), await managed(w, mom)]);
    expect(theirs).not.toContain('Maami');
    expect(theirs).not.toContain('PARENT');
    // When the owner removes them, the requester's own bell uses their own name for the person.
    const gid = inc[0].grantId;
    expect((await w.api('delete', `${API}/family/access/${gid}`, mom)).status).toBe(200);
    expect(await feed(w, asha)).toContain('Maami Label');
  });

  it('a label given for a number that is not registered yet carries over when that number signs up', async () => {
    const w = buildFamilyWorld();
    const asha = await named(w, 'Asha Test');
    const phone = nextPhone();
    w.advance(601);
    expect((await w.api('post', `${API}/family/requests`, asha, { phone, accessLevel: 'VIEW', displayName: 'Nani Label', relationship: 'GRANDPARENT' })).status).toBe(202);
    const mom = await named(w, 'Mom Test').then(() => w.signIn(phone, { name: 'Nani Test' }));
    const inc = await incoming(w, mom);
    expect(inc).toHaveLength(1);
    expect(JSON.stringify(inc)).not.toContain('Nani Label');
    const { requestId, code } = await w.codeFor(mom, inc[0].grantId);
    await w.api('post', `${API}/family/requests/${inc[0].grantId}/consent`, mom, { requestId, code, noticeVersion: NOTICE });
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ displayName: 'Nani Label', relationship: 'GRANDPARENT' });
  });

  it('a label with no value is null, and a child can be given one at creation', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
    w.advance(31);
    const made = await w.api('post', `${API}/family/children`, g, {
      fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE,
      requestId: c.body.data.requestId, code: w.wa.lastCodeFor(g.phone), displayName: 'Chotu Label', relationship: 'PARENT',
    });
    expect(made.status).toBe(201);
    expect(made.body.data).toMatchObject({ displayName: 'Chotu Label', relationship: 'PARENT' });
    expect((await managed(w, g)).profiles[0]).toMatchObject({ name: 'Riya Test', displayName: 'Chotu Label', relationship: 'PARENT' });
    const mom = await named(w, 'Mom Test');
    await w.link(g, mom, 'VIEW');
    const rows = (await managed(w, g)).profiles;
    expect(rows.find((p: any) => p.name === 'Mom Test')).toMatchObject({ displayName: null, relationship: null });
  });
});

// ------------------------------------------------------------------------------------------------ 2 + 3. incoming

describe('B4-2/3: who is asking, and Full-access asks', () => {
  it('an incoming request carries the requester\'s last four digits', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    w.advance(601);
    await w.api('post', `${API}/family/requests`, asha, { phone: mom.phone, accessLevel: 'VIEW', displayName: 'Maami Label' });
    const [one] = await incoming(w, mom);
    expect(one).toMatchObject({ kind: 'access', role: 'MANAGER', accessLevel: 'VIEW', requester: { name: 'Asha Test', phoneLast4: asha.phone.slice(-4) } });
    // Only the last four digits: never the whole number.
    expect(JSON.stringify(one)).not.toContain(asha.phone);
    expect(JSON.stringify(one)).not.toContain(asha.phone.slice(-6));
  });

  it('a View-only manager\'s ask for Full access shows in the owner\'s incoming list, is allowed with the code flow, and then leaves it', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    const gid = await w.link(asha, mom, 'VIEW');
    expect(await incoming(w, mom)).toEqual([]);
    expect((await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha)).status).toBe(202);
    const list = await incoming(w, mom);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'full_access', grantId: gid, accessLevel: 'FULL', currentAccessLevel: 'VIEW', requester: { name: 'Asha Test', phoneLast4: asha.phone.slice(-4) } });
    // Not visible to anyone else, nor to the asker.
    expect(await incoming(w, asha)).toEqual([]);
    const { requestId, code } = await w.codeFor(mom, gid);
    expect((await w.api('patch', `${API}/family/access/${gid}`, mom, { accessLevel: 'FULL', requestId, code })).body.data.accessLevel).toBe('FULL');
    expect(await incoming(w, mom)).toEqual([]);
  });

  it('declining the ask removes it from the list and changes nothing for the manager', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    const gid = await w.link(asha, mom, 'VIEW');
    await w.api('post', `${API}/family/grants/${gid}/full-access-request`, asha);
    expect(await incoming(w, mom)).toHaveLength(1);
    expect((await w.api('post', `${API}/family/access/${gid}/full-access/decline`, mom)).status).toBe(200);
    expect(await incoming(w, mom)).toEqual([]);
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ accessLevel: 'VIEW' });
  });
});

// ------------------------------------------------------------------------------------------------ 4. private conditions

describe('B4-4: sharing private conditions with a manager', () => {
  const PRIVATE = 'Testcond Private Alpha';
  const PUBLIC = 'Testcond Public Beta';
  const mk = async (w: FamilyWorld, mom: Person, name: string, isPrivate: boolean) => {
    const r = await w.api('post', `${API}/conditions`, mom, { nameAsTyped: name, status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 2020, month: 3 }, isPrivate });
    expect(r.status).toBe(201);
    return r.body.data.id as string;
  };
  /** Every route that returns conditions or lists them, as JSON text. */
  const sweep = async (w: FamilyWorld, who: Person, profile: string, ids: { priv: string }) => {
    const routes = ['/conditions', '/records/summary', `/conditions/${ids.priv}`, '/medical-timeline', '/patient/emergency-card/', '/patient/emergency-card/preview'];
    const out: Record<string, { status: number; text: string }> = {};
    for (const r of routes) {
      const res = await w.api('get', `${API}${r}`, who, undefined, profile);
      out[r] = { status: res.status, text: JSON.stringify(res.body) };
    }
    return out;
  };

  it('a manager without the switch never sees a private condition on any route; with it they do; the owner always does', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    const ravi = await named(w, 'Ravi Test');
    const gAsha = await w.link(asha, mom, 'FULL');
    const gRavi = await w.link(ravi, mom, 'VIEW');
    const priv = await mk(w, mom, PRIVATE, true);
    await mk(w, mom, PUBLIC, false);
    expect((await sys(() => db().profileGrant.findUnique({ where: { id: gAsha } })))?.sharePrivateConditions).toBe(false);

    const owner = await sweep(w, mom, mom.pid, { priv });
    expect(owner['/conditions']!.text).toContain(PRIVATE);
    expect(owner[`/conditions/${priv}`]!.status).toBe(200);
    expect(owner['/medical-timeline']!.text).toContain(PRIVATE);

    for (const m of [asha, ravi]) {
      const s = await sweep(w, m, mom.pid, { priv });
      for (const [route, r] of Object.entries(s)) expect(r.text, route).not.toContain(PRIVATE);
      expect(s['/conditions']!.text).toContain(PUBLIC);
      expect(s['/medical-timeline']!.text).toContain(PUBLIC);
      expect(s[`/conditions/${priv}`]!.status).toBe(404);
      expect((await w.api('get', `${API}/records/summary`, m, undefined, mom.pid)).body.data).toBeDefined();
    }
    // The summary counts only what they can see.
    const ownerSummary = (await w.api('get', `${API}/records/summary`, mom)).body.data;
    const askedSummary = (await w.api('get', `${API}/records/summary`, asha, undefined, mom.pid)).body.data;
    expect(JSON.stringify(askedSummary)).not.toEqual(JSON.stringify(ownerSummary));

    // Writes on it are 404 too, and they make a private one is refused.
    expect((await w.api('patch', `${API}/conditions/${priv}`, asha, { notes: 'x' }, mom.pid)).status).toBe(404);
    expect((await w.api('post', `${API}/conditions/${priv}/remove`, asha, {}, mom.pid)).status).toBe(404);
    expect((await w.api('post', `${API}/conditions`, asha, { nameAsTyped: 'Testcond Gamma', status: 'CURRENT', certainty: 'CONFIRMED', isPrivate: true }, mom.pid)).status).toBe(403);
    expect((await w.api('post', `${API}/conditions`, asha, { nameAsTyped: 'Testcond Gamma', status: 'CURRENT', certainty: 'CONFIRMED' }, mom.pid)).status).toBe(201);
    expect((await w.api('get', `${API}/conditions/${priv}`, mom)).body.data.isPrivate).toBe(true);

    // The owner switches it on for Asha only.
    expect((await w.api('patch', `${API}/family/access/${gAsha}`, asha, { sharePrivateConditions: true })).status).toBe(404);
    const on = await w.api('patch', `${API}/family/access/${gAsha}`, mom, { sharePrivateConditions: true });
    expect(on.status).toBe(200);
    expect(on.body.data).toMatchObject({ sharePrivateConditions: true });
    const shared = await sweep(w, asha, mom.pid, { priv });
    expect(shared['/conditions']!.text).toContain(PRIVATE);
    expect(shared[`/conditions/${priv}`]!.status).toBe(200);
    expect(shared['/medical-timeline']!.text).toContain(PRIVATE);
    expect((await sweep(w, ravi, mom.pid, { priv }))['/conditions']!.text).not.toContain(PRIVATE);
    expect((await w.api('get', `${API}/family/access`, mom)).body.data.entries.map((e: any) => [e.name, e.sharePrivateConditions]).sort()).toEqual([['Asha Test', true], ['Ravi Test', false]]);
    expect((await managed(w, asha)).profiles[0]).toMatchObject({ privateConditionsShared: true });
    // A switch is logged as an id and a code, nothing more.
    const log = await sys(() => db().auditEvent.findFirst({ where: { action: 'FAMILY_PRIVATE_CONDITIONS_SHARED', resourceId: gAsha } }));
    expect(log).toMatchObject({ userId: mom.userId, patientProfileId: mom.pid });

    // Off again: hidden at once, on the next request.
    await w.api('patch', `${API}/family/access/${gAsha}`, mom, { sharePrivateConditions: false });
    expect((await sweep(w, asha, mom.pid, { priv }))['/conditions']!.text).not.toContain(PRIVATE);
    void gRavi;
  });

  it('the emergency card leaves private conditions out for everyone, a manager included', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    const g = await w.link(asha, mom, 'FULL');
    await mk(w, mom, PRIVATE, true);
    await w.api('patch', `${API}/family/access/${g}`, mom, { sharePrivateConditions: true });
    expect(JSON.stringify((await w.api('get', `${API}/patient/emergency-card/`, asha, undefined, mom.pid)).body)).not.toContain(PRIVATE);
  });

  it('a guardian acts for the child and sees the child\'s private conditions; the switch is for adult managers only', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
    w.advance(31);
    const made = await w.api('post', `${API}/family/children`, g, { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(g.phone) });
    const kid = made.body.data.profileId as string;
    expect((await w.api('post', `${API}/conditions`, g, { nameAsTyped: PRIVATE, status: 'CURRENT', certainty: 'CONFIRMED', isPrivate: true }, kid)).status).toBe(201);
    expect(JSON.stringify((await w.api('get', `${API}/conditions`, g, undefined, kid)).body)).toContain(PRIVATE);
    expect((await w.api('patch', `${API}/family/access/${made.body.data.grantId}`, g, { sharePrivateConditions: true })).status).toBe(404);
  });
});

// ------------------------------------------------------------------------------------------------ 5. guardian download

describe('B4-5: a guardian downloads a child\'s data', () => {
  it('works with X-Profile-Id set to the child; an adult manager is 404 on every export route', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const g = await named(w, 'Asha Test');
    const mom = await named(w, 'Mom Test');
    const c = await w.api('post', `${API}/family/children/consent/code`, g, { installId: g.installId });
    w.advance(31);
    const made = await w.api('post', `${API}/family/children`, g, { fullName: 'Riya Test', dateOfBirth: '2016-03-04', gender: 'FEMALE', guardianDeclaration: true, noticeVersion: NOTICE, requestId: c.body.data.requestId, code: w.wa.lastCodeFor(g.phone) });
    const kid = made.body.data.profileId as string;
    expect((await w.api('get', `${API}/account/export/estimate`, g, undefined, kid)).status).toBe(200);
    const req = await w.api('post', `${API}/account/exports`, g, { includeGenetic: false }, kid);
    expect(req.status).toBe(202);
    let latest: any;
    for (let i = 0; i < 50; i++) {
      latest = (await w.api('get', `${API}/account/exports/latest`, g, undefined, kid)).body.data;
      if (latest?.status === 'ready') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(latest).toMatchObject({ id: req.body.data.id, status: 'ready' });
    const dl = await w.api('get', `${API}/account/exports/${latest.id}/download-url`, g, undefined, kid);
    expect(dl.status).toBe(200);
    expect(dl.body.data.expiresInSeconds).toBeLessThanOrEqual(900);
    // The file belongs to the child's profile: not reachable as the guardian's own profile, nor by an adult manager.
    expect((await w.api('get', `${API}/account/exports/${latest.id}/download-url`, g)).status).toBe(404);
    const gid = await w.link(g, mom, 'FULL');
    void gid;
    for (const [m, u, b] of [['get', '/account/export/estimate'], ['post', '/account/exports', { includeGenetic: false }], ['get', '/account/exports/latest'], ['get', `/account/exports/${latest.id}/download-url`]] as const) {
      expect((await w.api(m, `${API}${u}`, g, b, mom.pid)).status, u).toBe(404);
    }
    // A second guardian who is not linked, or anyone else, gets 404 for the child.
    expect((await w.api('get', `${API}/account/exports/${latest.id}/download-url`, mom, undefined, kid)).status).toBe(404);
  });
});

// ------------------------------------------------------------------------------------------------ 6. audit

describe('B4-6: medicine audit rows carry the acting profile', () => {
  it('every dose and course action by a manager is in the owner\'s Activity, with ids and codes only', async () => {
    const w = buildFamilyWorld();
    const mom = await named(w, 'Mom Test');
    const asha = await named(w, 'Asha Test');
    await w.link(asha, mom, 'FULL');
    const created = await w.api('post', `${API}/courses`, asha, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } }, mom.pid);
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect((await w.api('post', `${API}/courses/${id}/intakes`, asha, { status: 'taken', scheduledDate: '2026-12-19', scheduledTime: '08:00' }, mom.pid)).status).toBeLessThan(300);
    await w.api('put', `${API}/courses/${id}/schedule`, asha, { times: ['09:00'] }, mom.pid);
    for (const a of ['pause', 'resume', 'stop']) await w.api('post', `${API}/courses/${id}/${a}`, asha, {}, mom.pid);
    const rows = await sys(() => db().auditEvent.findMany({ where: { userId: asha.userId } }));
    const medicine = rows.filter((r) => /^(COURSE_|INTAKE_|MEDICINE_)/.test(r.action));
    expect(medicine.length).toBeGreaterThanOrEqual(3);
    for (const r of medicine) expect(r.patientProfileId, r.action).toBe(mom.pid);
    const activity = (await w.api('get', `${API}/family/access/activity`, mom)).body.data as any[];
    expect(activity.filter((a) => a.actorId === asha.userId).map((a) => a.action)).toEqual(expect.arrayContaining(['COURSE_CREATED', 'INTAKE_RECORDED']));
    // Nothing about the medicine is in it.
    expect(JSON.stringify(activity)).not.toContain('Testmed');
    // And the owner's own actions are in their own Activity under their own profile.
    await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed B 5 mg', schedule: { times: ['08:00'] } });
    const own = await sys(() => db().auditEvent.findMany({ where: { userId: mom.userId, action: 'COURSE_CREATED' } }));
    expect(own[0]!.patientProfileId).toBe(mom.pid);
  });
});
