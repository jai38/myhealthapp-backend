/**
 * Phase 12 B1: profiles managed by another user. The acting-profile guard (X-Profile-Id), View only, owner-only routes,
 * the identity of the acting profile, the audit's acting profile, and a viewer's own bell marks.
 *
 * Grants are seeded straight into the table: the flows that create them are B2. Synthetic people only.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { GrantRole, AccessLevel, GrantStatus } from '@prisma/client';
import { useDb, createPatient, sys, type TestPatient } from './support/db.js';
import { API, buildWorld, seedPatientA, type PatientAResources, type World } from './invariants/helpers.js';
import { ROUTE_POLICY, defaultCollectionBody, fill, listRoutes, send, type Policy } from './invariants/route-policy.js';
import { VIEW_WRITE_ALLOWLIST } from '../src/modules/access/acting-profile.js';
import { collectExport } from '../src/modules/account/export/collect.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { createApp } from '../src/app.js';

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found' } };

type RouteClass = 'public' | 'owner-only' | 'acting';
/** Routes under /account that act on the profile (the rest of /account and all of /auth act on the login). */
const ACTING_UNDER_ACCOUNT = new Set([
  `GET ${API}/account/pauses`,
  `GET ${API}/account/export/estimate`,
  `POST ${API}/account/exports`,
  `GET ${API}/account/exports/latest`,
  `GET ${API}/account/exports/:id/download-url`,
]);
function classOf(key: string, policy: Policy): RouteClass {
  if (policy.kind === 'public') return 'public';
  if (ACTING_UNDER_ACCOUNT.has(key)) return 'acting';
  const path = key.split(' ')[1]!;
  return path.startsWith(`${API}/auth/`) || path.startsWith(`${API}/account/`) || path.startsWith(`${API}/family/`) ? 'owner-only' : 'acting';
}
const routesOf = (cls: RouteClass) => Object.entries(ROUTE_POLICY).filter(([k, p]) => classOf(k, p) === cls);

async function addGrant(o: {
  pid: string;
  grantee: TestPatient;
  role?: GrantRole;
  level?: AccessLevel;
  status?: GrantStatus;
}) {
  const status = o.status ?? 'ACTIVE';
  const role = o.role ?? 'MANAGER';
  const consented = status === 'ACTIVE' || status === 'PENDING_OWNER_DECISION';
  return sys(() =>
    getPrismaClient().profileGrant.create({
      data: {
        patientProfileId: o.pid,
        granteeUserId: o.grantee.userId,
        role,
        accessLevel: role === 'GUARDIAN' ? 'FULL' : (o.level ?? 'FULL'),
        status,
        grantedByUserId: o.grantee.userId,
        consentMethod: consented ? (role === 'GUARDIAN' ? 'GUARDIAN_DECLARATION_OTP' : 'ADULT_OTP') : null,
        consentedAt: consented ? new Date() : null,
        expiresAt: status === 'PENDING' ? new Date(Date.now() + 7 * 86_400_000) : null,
        revokedAt: status === 'REVOKED' ? new Date() : null,
        endReason: status === 'REVOKED' ? 'REMOVED_BY_OWNER' : status === 'EXPIRED' ? 'REQUEST_EXPIRED' : null,
      },
    }),
  );
}

/** Counts of every row that belongs to a profile, to prove a refused write wrote nothing. */
async function snapshot(pid: string): Promise<Record<string, number>> {
  return sys(async () => {
    const prisma = getPrismaClient();
    const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'patient_profile_id' ORDER BY 1`,
    );
    const out: Record<string, number> = {};
    for (const { table_name } of tables) {
      const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table_name}" WHERE "patient_profile_id" = $1::uuid`, pid);
      out[table_name] = row!.n;
    }
    return out;
  });
}

describe('Phase 12 B1: the acting-profile guard', () => {
  useDb('file');
  let w: World;
  let a: PatientAResources;
  let asha: TestPatient; // the manager's own account
  const users: Record<string, TestPatient> = {};
  const header = (p: string) => ({ 'X-Profile-Id': p });
  const call = (method: string, url: string, token: string, profile?: string, body?: unknown) => {
    let req = (request(w.app) as any)[method.toLowerCase()](url).set('Authorization', token);
    if (profile !== undefined) req = req.set('X-Profile-Id', profile);
    return body === undefined ? req : req.send(body);
  };

  beforeAll(async () => {
    // The guard sweeps send hundreds of writes as one account; the write limit (T14-02) has its own tests.
    w = await buildWorld(undefined, {}, { familyProfilesEnabled: true, writeLimits: { writes: 100_000, doseWrites: 100_000 } });
    a = await seedPatientA(w);
    const prisma = getPrismaClient();
    // A is "Mom Test" with a finished profile; every grantee is a separate synthetic account.
    await sys(() => prisma.patientProfile.update({ where: { id: w.A.patientProfileId }, data: { fullName: 'Mom Test', dateOfBirth: new Date('1960-04-02'), gender: 'female', profileCompletedAt: new Date() } }));
    for (const name of ['full', 'view', 'pending', 'revoked', 'expired', 'pod', 'none', 'other']) {
      users[name] = await createPatient({ fullName: `Manager ${name} Test` });
    }
    asha = users.full!;
    await sys(() => prisma.patientProfile.update({ where: { userId: asha.userId }, data: { fullName: 'Asha Test', dateOfBirth: new Date('1990-01-01'), gender: 'female', profileCompletedAt: new Date() } }));
    const pid = w.A.patientProfileId;
    await addGrant({ pid, grantee: users.full!, level: 'FULL' });
    await addGrant({ pid, grantee: users.view!, level: 'VIEW' });
    await addGrant({ pid, grantee: users.pending!, status: 'PENDING' });
    await addGrant({ pid, grantee: users.revoked!, status: 'REVOKED' });
    await addGrant({ pid, grantee: users.expired!, status: 'EXPIRED' });
    await addGrant({ pid, grantee: users.pod!, status: 'PENDING_OWNER_DECISION' });
    await addGrant({ pid: w.B.patientProfileId, grantee: users.other!, level: 'FULL' }); // a grant, on someone else
  });
  afterAll(async () => {
    await getPrismaClient().$disconnect();
  });

  // ------------------------------------------------------------------ classification

  it('classifies every registered route as public, owner-only or acting, and each class is non-trivial', () => {
    const registered = listRoutes(w.app);
    expect(registered.filter((r) => !(r in ROUTE_POLICY))).toEqual([]);
    expect(routesOf('acting').length).toBeGreaterThan(120);
    expect(routesOf('owner-only').length).toBeGreaterThan(15);
    expect(routesOf('public').length).toBeGreaterThan(10);
  });

  it('the View-only write allowlist is exactly the three notification routes and the Emergency card share record, and each is a registered route', () => {
    expect(VIEW_WRITE_ALLOWLIST.map((r) => r.label).sort()).toEqual([
      'POST /notifications/:id/dismiss',
      'POST /notifications/:id/read',
      'POST /notifications/read-all',
      'POST /patient/emergency-card/share',
    ]);
    const registered = listRoutes(w.app);
    for (const r of VIEW_WRITE_ALLOWLIST) expect(registered).toContain(r.label.replace(' /', ` ${API}/`));
  });

  // ------------------------------------------------------------------ no access is 404, everywhere

  it('no grant: every acting route answers 404 with one body, for the six ways of having no access', async () => {
    const cases: Array<[string, string, string]> = [
      ['no grant at all', users.none!.token, w.A.patientProfileId],
      ['a PENDING grant', users.pending!.token, w.A.patientProfileId],
      ['a REVOKED grant', users.revoked!.token, w.A.patientProfileId],
      ['an EXPIRED grant', users.expired!.token, w.A.patientProfileId],
      ['PENDING_OWNER_DECISION', users.pod!.token, w.A.patientProfileId],
      ["someone else's grant", users.other!.token, w.A.patientProfileId],
    ];
    const failures: string[] = [];
    for (const [label, token, pid] of cases) {
      for (const [key, policy] of routesOf('acting')) {
        const [method, path] = key.split(' ');
        const body = policy.body ? policy.body(a) : method === 'POST' ? defaultCollectionBody(path!) : undefined;
        const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), token, body).set(header(pid));
        if (res.status !== 404 || JSON.stringify(res.body) !== JSON.stringify(NOT_FOUND)) failures.push(`${label}: ${key} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('a malformed or unknown profile id is 404 on every acting route, even for a manager with an ACTIVE grant', async () => {
    const failures: string[] = [];
    for (const bad of ['not-a-uuid', '', 'null', `${w.A.patientProfileId}x`, '00000000-0000-4000-8000-000000000000', w.B.patientProfileId]) {
      for (const [key, policy] of routesOf('acting')) {
        const [method, path] = key.split(' ');
        const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), users.full!.token, policy.body?.(a) ?? (method === 'POST' ? {} : undefined)).set(header(bad));
        if (res.status !== 404) failures.push(`"${bad}": ${key} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('a revoked grant is 404 on the very next request with the same access token', async () => {
    const tmp = await createPatient({ fullName: 'Temp Manager Test' });
    const grant = await addGrant({ pid: w.A.patientProfileId, grantee: tmp });
    expect((await call('GET', `${API}/courses/`, tmp.token, w.A.patientProfileId)).status).toBe(200);
    await sys(() => getPrismaClient().profileGrant.update({ where: { id: grant.id }, data: { status: 'REVOKED', revokedAt: new Date(), endReason: 'STOPPED_BY_MANAGER' } }));
    const after = await call('GET', `${API}/courses/`, tmp.token, w.A.patientProfileId);
    expect(after.status).toBe(404);
    expect(after.body).toEqual(NOT_FOUND);
  });

  it('an owner who is deactivated or waiting for deletion gives their managers 404; ACTIVE again brings access back', async () => {
    const url = `${API}/courses/`;
    expect((await call('GET', url, users.full!.token, w.A.patientProfileId)).status).toBe(200);
    for (const state of ['DEACTIVATED', 'PENDING_DELETION'] as const) {
      await sys(() => getPrismaClient().user.update({ where: { id: w.A.userId }, data: { accountState: state } }));
      const res = await call('GET', url, users.full!.token, w.A.patientProfileId);
      expect([state, res.status, JSON.stringify(res.body)]).toEqual([state, 404, JSON.stringify(NOT_FOUND)]);
    }
    await sys(() => getPrismaClient().user.update({ where: { id: w.A.userId }, data: { accountState: 'ACTIVE' } }));
    expect((await call('GET', url, users.full!.token, w.A.patientProfileId)).status).toBe(200);
  });

  // ------------------------------------------------------------------ View only

  it('View only: every acting write route answers 403 VIEW_ONLY and writes nothing, except the three allowlisted', async () => {
    const before = await snapshot(w.A.patientProfileId);
    const failures: string[] = [];
    const allowed = new Set(VIEW_WRITE_ALLOWLIST.map((r) => r.label.replace(' /', ` ${API}/`)));
    let writes = 0;
    for (const [key, policy] of routesOf('acting')) {
      const [method, path] = key.split(' ');
      if (method === 'GET') continue;
      writes += 1;
      const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), users.view!.token, policy.body?.(a) ?? {}).set(header(w.A.patientProfileId));
      if (allowed.has(key)) {
        if (res.status === 403 || res.status === 404) failures.push(`${key} should be open to View only -> ${res.status}`);
      } else if (key === `POST ${API}/account/exports`) {
        // Owner-only access answers before the level: an adult's manager gets 404.
        if (res.status !== 404) failures.push(`${key} -> ${res.status}`);
      } else if (res.status !== 403 || res.body?.error?.code !== 'VIEW_ONLY') {
        failures.push(`${key} -> ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
    expect(writes).toBeGreaterThan(80);
    expect(failures).toEqual([]);
    // The allowlisted three write only the viewer's own marks, never the owner's rows or any other profile row.
    const after = await snapshot(w.A.patientProfileId);
    delete before.audit_events;
    delete after.audit_events;
    expect(after).toEqual(before);
  });

  it('View only can read: GET answers 200 and echoes the profile id', async () => {
    const res = await call('GET', `${API}/patient/health-profile`, users.view!.token, w.A.patientProfileId.toUpperCase());
    expect(res.status).toBe(200);
    expect(res.headers['x-profile-id']).toBe(w.A.patientProfileId);
    for (const [key, policy] of routesOf('acting')) {
      const [method, path] = key.split(' ');
      // Exports are not offered to an adult manager (404), tested on their own below.
      if (method !== 'GET' || policy.kind !== 'collection' || path!.includes(':') || ACTING_UNDER_ACCOUNT.has(key)) continue;
      const r = await call('GET', fill(path!, policy, a, w.A.patientProfileId), users.view!.token, w.A.patientProfileId);
      const owner = await call('GET', fill(path!, policy, a, w.A.patientProfileId), w.A.token, w.A.patientProfileId);
      if (r.status !== owner.status) throw new Error(`${key}: viewer ${r.status}, owner ${owner.status}`);
    }
  });

  it('Full access acts on the profile: a dose recorded by the manager is the owner\'s, stamped with who recorded it', async () => {
    const res = await call('POST', `${API}/courses/${a.courseId}/intakes`, users.full!.token, w.A.patientProfileId, { status: 'taken' });
    expect(res.status).toBe(201);
    const row = await sys(() => getPrismaClient().intakeEntry.findUnique({ where: { id: res.body.data.entry.id } }));
    expect(row?.patientProfileId).toBe(w.A.patientProfileId);
    expect(row?.recordedByUserId).toBe(users.full!.userId);
    // Audit: the actor is the manager, the acting profile is Mom's, and nothing else is in the row.
    const audit = await sys(() => getPrismaClient().auditEvent.findFirst({ where: { action: 'INTAKE_RECORDED', resourceId: row!.id } }));
    expect(audit).toMatchObject({ userId: users.full!.userId, patientProfileId: w.A.patientProfileId, resourceType: 'INTAKE_ENTRY' });
  });

  it("the owner's own actions are audited with their own profile", async () => {
    const res = await call('POST', `${API}/courses/${a.courseId}/intakes`, w.A.token, undefined, { status: 'taken' });
    expect(res.status).toBe(201);
    const audit = await sys(() => getPrismaClient().auditEvent.findFirst({ where: { action: 'INTAKE_RECORDED', resourceId: res.body.data.entry.id } }));
    expect(audit).toMatchObject({ userId: w.A.userId, patientProfileId: w.A.patientProfileId });
  });

  // ------------------------------------------------------------------ owner-only routes

  it('owner-only routes: another profile in X-Profile-Id is 404, even with an ACTIVE grant, and nothing happens', async () => {
    const failures: string[] = [];
    for (const [key, policy] of routesOf('owner-only')) {
      const [method, path] = key.split(' ');
      for (const asked of [w.A.patientProfileId, w.B.patientProfileId, 'not-a-uuid']) {
        const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), users.full!.token, policy.body?.(a) ?? (method === 'POST' ? {} : undefined)).set(header(asked));
        if (res.status !== 404) failures.push(`${key} with ${asked} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
    // The manager's own account is untouched by the destructive routes above.
    const user = await sys(() => getPrismaClient().user.findUnique({ where: { id: users.full!.userId } }));
    expect(user?.accountState).toBe('ACTIVE');
  });

  it("owner-only routes still work with no header and with the caller's own profile id", async () => {
    for (const profile of [undefined, users.full!.patientProfileId, users.full!.patientProfileId.toUpperCase()]) {
      const res = await call('GET', `${API}/auth/me`, users.full!.token, profile);
      expect([profile, res.status]).toEqual([profile, 200]);
    }
  });

  // ------------------------------------------------------------------ the header rules

  it('a missing header acts on the caller\'s own profile (older app versions keep working) and the header is echoed', async () => {
    const res = await call('GET', `${API}/patient/health-profile`, w.A.token);
    expect(res.status).toBe(200);
    expect(res.headers['x-profile-id']).toBe(w.A.patientProfileId);
    const own = await call('GET', `${API}/courses/`, users.full!.token, users.full!.patientProfileId);
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).not.toContain(a.courseId);
  });

  it('from the family app version a missing header is 400 PROFILE_REQUIRED; older versions and no version still work', async () => {
    const app = createApp({ storageProvider: w.storage, familyProfilesEnabled: true, familyAppVersion: '2.0.0' });
    const get = (version?: string, profile?: string) => {
      let r = request(app).get(`${API}/courses/`).set('Authorization', w.A.token);
      if (version) r = r.set('X-App-Version', version);
      if (profile) r = r.set('X-Profile-Id', profile);
      return r;
    };
    const required = await get('2.0.0');
    expect(required.status).toBe(400);
    expect(required.body.error.code).toBe('PROFILE_REQUIRED');
    expect((await get('2.3.1')).status).toBe(400);
    expect((await get('1.9.9')).status).toBe(200);
    expect((await get()).status).toBe(200);
    expect((await get('2.0.0', w.A.patientProfileId)).status).toBe(200);
  });

  it('with the family switch off, grants are ignored: only the caller\'s own profile can be named', async () => {
    const off = createApp({ storageProvider: w.storage });
    const asFull = (profile?: string) => {
      let r = request(off).get(`${API}/courses/`).set('Authorization', users.full!.token);
      if (profile) r = r.set('X-Profile-Id', profile);
      return r;
    };
    expect((await asFull(w.A.patientProfileId)).status).toBe(404);
    expect((await asFull(users.full!.patientProfileId)).status).toBe(200);
    expect((await asFull()).status).toBe(200);
    // The same grant works when the switch is on.
    expect((await call('GET', `${API}/courses/`, users.full!.token, w.A.patientProfileId)).status).toBe(200);
  });

  // ------------------------------------------------------------------ identity of the acting profile

  it("the emergency card and health profile carry the ACTING profile's identity, never the manager's", async () => {
    const person = (res: any) => (res.body.data.card ?? res.body.data).person;
    const mom = await call('GET', `${API}/patient/emergency-card/`, asha.token, w.A.patientProfileId);
    expect(mom.status).toBe(200);
    expect(person(mom)).toMatchObject({ name: 'Mom Test', dateOfBirth: '1960-04-02' });
    // The same card, read by the owner, says the same about identity; Asha's own card is still hers.
    expect(person(await call('GET', `${API}/patient/emergency-card/`, w.A.token, w.A.patientProfileId))).toEqual(person(mom));
    const hers = await call('GET', `${API}/patient/emergency-card/`, asha.token, asha.patientProfileId);
    expect(person(hers)).toMatchObject({ name: 'Asha Test', dateOfBirth: '1990-01-01' });
    // The completeness count reads the acting profile's facts: Mom has a name, a birth date, a gender and a verified phone.
    const health = await call('GET', `${API}/patient/health-profile`, asha.token, w.A.patientProfileId);
    expect(health.body.data.completeness.missing).not.toEqual(expect.arrayContaining(['fullName', 'dateOfBirth', 'gender', 'phone']));
  });

  it('a dependent profile has a name, a date of birth and no phone, and its guardian sees that', async () => {
    const prisma = getPrismaClient();
    const dep = await sys(() =>
      prisma.patientProfile.create({
        data: { userId: null, kind: 'DEPENDENT', fullName: 'Riya Test', dateOfBirth: new Date('2015-05-05'), gender: 'female', profileCompletedAt: new Date(), createdByUserId: asha.userId },
      }),
    );
    await addGrant({ pid: dep.id, grantee: asha, role: 'GUARDIAN' });
    const card = await call('GET', `${API}/patient/emergency-card/`, asha.token, dep.id);
    expect(card.status).toBe(200);
    expect((card.body.data.card ?? card.body.data).person).toMatchObject({ name: 'Riya Test', dateOfBirth: '2015-05-05' });
    const profile = await call('GET', `${API}/patient/health-profile`, asha.token, dep.id);
    expect(profile.body.data.completeness.missing).toEqual(expect.arrayContaining(['phone']));
    expect(profile.body.data.completeness.missing).not.toEqual(expect.arrayContaining(['fullName', 'dateOfBirth', 'gender']));
    // An export of a dependent holds none of the guardian's account data.
    const data = await collectExport(prisma, { userId: asha.userId, patientProfileId: dep.id, includeGenetic: false, now: new Date() });
    expect(data.account).toMatchObject({ fullName: 'Riya Test', phone: null, accountState: null, supportReference: null });
    expect(data.consents).toEqual([]);
    expect(data.devices).toEqual([]);
    // Nothing about the guardian is anywhere in it.
    const ashaPhone = (await sys(() => prisma.user.findUnique({ where: { id: asha.userId } })))!.phoneE164!;
    expect(JSON.stringify(data)).not.toContain(ashaPhone);
  });

  it("collectExport reads the profile's own login, not the requester's", async () => {
    const aPhone = (await sys(() => getPrismaClient().user.findUnique({ where: { id: w.A.userId } })))!.phoneE164!;
    const ashaPhone = (await sys(() => getPrismaClient().user.findUnique({ where: { id: asha.userId } })))!.phoneE164!;
    const data = await collectExport(getPrismaClient(), { userId: asha.userId, patientProfileId: w.A.patientProfileId, includeGenetic: false, now: new Date() });
    expect(data.account).toMatchObject({ fullName: 'Mom Test', phone: aPhone });
    expect(JSON.stringify(data)).not.toContain(ashaPhone);
  });

  it('exports: the owner and a guardian may ask; an adult manager is not offered one (404), and a deletion file is never asked from a managed profile', async () => {
    expect((await call('GET', `${API}/account/export/estimate`, asha.token, w.A.patientProfileId)).status).toBe(404);
    expect((await call('POST', `${API}/account/exports`, asha.token, w.A.patientProfileId, { includeGenetic: false })).status).toBe(404);
    expect((await call('GET', `${API}/account/exports/latest`, asha.token, w.A.patientProfileId)).status).toBe(404);
    const dep = await sys(() => getPrismaClient().patientProfile.findFirst({ where: { kind: 'DEPENDENT' } }));
    const ok = await call('POST', `${API}/account/exports`, asha.token, dep!.id, { includeGenetic: false, forDeletion: true });
    expect(ok.status).toBe(202);
    const row = await sys(() => getPrismaClient().dataExport.findFirst({ where: { patientProfileId: dep!.id } }));
    expect(row).toMatchObject({ userId: asha.userId, forDeletion: false });
    expect((await call('POST', `${API}/account/exports`, w.A.token, w.A.patientProfileId, { includeGenetic: false })).status).toBe(202);
  });

  it('exports: a View-only manager of an adult gets 404 like a Full one, not 403 VIEW_ONLY, and nothing is written', async () => {
    await sys(() => getPrismaClient().profileGrant.updateMany({ where: { patientProfileId: w.A.patientProfileId, granteeUserId: asha.userId }, data: { accessLevel: 'VIEW' } }));
    const before = await sys(() => getPrismaClient().dataExport.count());
    for (const [method, url, body] of [
      ['GET', `${API}/account/export/estimate`, undefined],
      ['POST', `${API}/account/exports`, { includeGenetic: false }],
      ['GET', `${API}/account/exports/latest`, undefined],
    ] as const) {
      const r = await call(method, url, asha.token, w.A.patientProfileId, body);
      expect(r.status, `${method} ${url}`).toBe(404);
      expect(r.body.error.code, `${method} ${url}`).toBe('NOT_FOUND');
    }
    expect(await sys(() => getPrismaClient().dataExport.count())).toBe(before);
    await sys(() => getPrismaClient().profileGrant.updateMany({ where: { patientProfileId: w.A.patientProfileId, granteeUserId: asha.userId }, data: { accessLevel: 'FULL' } }));
  });

  // ------------------------------------------------------------------ the viewer's own bell marks

  it("a manager's read and dismiss are the manager's own: the owner's item is not hidden or marked", async () => {
    const id = a.notificationId;
    const prisma = getPrismaClient();
    const mine = await call('POST', `${API}/notifications/${id}/dismiss`, asha.token, w.A.patientProfileId, {});
    expect(mine.status).toBe(200);
    expect(mine.body.data).toMatchObject({ id, dismissed: true, read: true });
    const row = await sys(() => prisma.notification.findUnique({ where: { id } }));
    expect(row?.dismissedAt).toBeNull();
    expect(row?.readAt).toBeNull();
    const state = await sys(() => prisma.notificationUserState.findUnique({ where: { notificationId_userId: { notificationId: id, userId: asha.userId } } }));
    expect(state?.dismissedAt).not.toBeNull();
    // The manager's feed hides it; the owner's still shows it, unread and not dismissed.
    const ids = (r: any) => [...r.body.data.attention, ...r.body.data.updates].map((n: any) => n.id);
    expect(ids(await call('GET', `${API}/notifications/`, asha.token, w.A.patientProfileId))).not.toContain(id);
    const owner = await call('GET', `${API}/notifications/`, w.A.token, w.A.patientProfileId);
    expect(ids(owner)).toContain(id);
    expect([...owner.body.data.attention, ...owner.body.data.updates].find((n: any) => n.id === id)).toMatchObject({ read: false, dismissed: false });
    // Undo is the manager's own too, and read-all marks only the manager's states.
    expect((await call('POST', `${API}/notifications/${id}/undo-dismiss`, asha.token, w.A.patientProfileId, {})).body.data.dismissed).toBe(false);
    const all = await call('POST', `${API}/notifications/read-all`, asha.token, w.A.patientProfileId, {});
    expect(all.status).toBe(200);
    expect((await sys(() => prisma.notification.findMany({ where: { patientProfileId: w.A.patientProfileId, readAt: { not: null } } }))).length).toBe(0);
    // A View-only viewer may do the same with their own marks.
    const view = await call('POST', `${API}/notifications/${id}/read`, users.view!.token, w.A.patientProfileId, {});
    expect(view.status).toBe(200);
    expect(view.body.data.read).toBe(true);
    expect((await sys(() => prisma.notification.findUnique({ where: { id } })))?.readAt).toBeNull();
  });
});

describe('Phase 12 B1: configuration', () => {
  it('the family switches default off, accept only "true" or "false", and the required-from version is a plain x.y.z', async () => {
    const { envSchema } = await import('../src/config/env.js');
    const ok = envSchema.safeParse({});
    expect(ok.success && [ok.data.FAMILY_PROFILES_ENABLED, ok.data.FAMILY_CHILD_PROFILES_ENABLED, ok.data.FAMILY_APP_VERSION]).toEqual([false, false, undefined]);
    const on = envSchema.safeParse({ FAMILY_PROFILES_ENABLED: 'true', FAMILY_CHILD_PROFILES_ENABLED: 'true', FAMILY_APP_VERSION: '1.4.0' });
    expect(on.success && [on.data.FAMILY_PROFILES_ENABLED, on.data.FAMILY_CHILD_PROFILES_ENABLED, on.data.FAMILY_APP_VERSION]).toEqual([true, true, '1.4.0']);
    for (const bad of [{ FAMILY_PROFILES_ENABLED: 'yes' }, { FAMILY_CHILD_PROFILES_ENABLED: '1' }, { FAMILY_APP_VERSION: 'latest' }]) {
      expect(envSchema.safeParse(bad).success).toBe(false);
    }
  });
});
