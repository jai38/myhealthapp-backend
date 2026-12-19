/**
 * Invariants 1 and 2 (CLAUDE.md section 6): identity comes from the token, and cross-patient
 * access returns 404, for EVERY registered route.
 *
 * The test walks the live Express router stack. Each route must be classified in ROUTE_POLICY
 * below. A route that is not listed fails the suite, so a new endpoint cannot ship without a
 * decision about how it is isolated. Add the new route to the policy and, if it takes a
 * patient-owned identifier, mark it `owned` so User B is aimed at User A's real resource.
 *
 *   public     no authentication required by design
 *   self       authenticated, scoped only by the token, takes no resource identifier
 *   collection authenticated list/aggregate: User B must never see User A's data in the reply
 *   owned      takes a patient-owned identifier: User B must get 404 for User A's resource
 *   keyed      takes a storage key rather than an id; see the note on confirm-upload
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { useDb } from '../support/db.js';
import {
  API,
  PLANTED,
  buildWorld,
  seedPatientA,
  type PatientAResources,
  type World,
} from './helpers.js';
import { ROUTE_POLICY, defaultCollectionBody, entries, fill, listRoutes, send } from './route-policy.js';

describe('Invariant: every registered route is isolated per patient', () => {
  let w: World;
  let a: PatientAResources;

  useDb('file');

  beforeAll(async () => {
    w = await buildWorld();
    a = await seedPatientA(w);
  });

  it('classifies every registered route, with no stale entries', () => {
    const registered = listRoutes(w.app);
    const known = Object.keys(ROUTE_POLICY);
    const unclassified = registered.filter((r) => !known.includes(r));
    const stale = known.filter((k) => !registered.includes(k));
    expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });
  });

  it('returns 401 for every non-public route with no token, and for a forged token', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind === 'public') continue;
      const [method, path] = key.split(' ');
      const url = fill(path, policy, a, w.A.patientProfileId);
      const body = policy.body ? policy.body(a) : {};
      for (const token of [null, 'Bearer forged.token.value', 'Basic abc']) {
        const res = await send(w.app, method, url, token, body);
        if (res.status !== 401) failures.push(`${key} with ${token ?? 'no token'} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('proves the fixture is real: Patient A can read every GET resource that B is aimed at', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      const [method, path] = key.split(' ');
      if (policy.kind !== 'owned' || method !== 'GET') continue;
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.A.token);
      // document-url routes may report 404 when no source document exists; every other GET must succeed.
      // Compare needs a real line and course of A's saved record; the 404 for B is what this suite checks.
      if (res.status >= 400 && !path.endsWith('/document-url') && !path.endsWith('/reconcile/compare')) failures.push(`${key} -> ${res.status}`);
    }
    expect(failures).toEqual([]);
  });

  it('returns 404 to User B for User A resources on every owned route', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind !== 'owned') continue;
      const [method, path] = key.split(' ');
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.B.token, policy.body?.(a));
      if (res.status !== 404) failures.push(`${key} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
    expect(failures).toEqual([]);
  });

  it('never shows User A data in any collection reply to User B', async () => {
    const aValues = [
      ...Object.values(a),
      PLANTED.drug,
      PLANTED.doctor,
      PLANTED.diagnosis,
      PLANTED.clinic,
      PLANTED.filename,
      PLANTED.allergen,
      PLANTED.reaction,
      PLANTED.measurement,
      'planted-value-8675309',
      'Manual-A-Med',
    ];
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind !== 'collection' && policy.kind !== 'self') continue;
      const [method, path] = key.split(' ');
      if (method === 'DELETE' || policy.destructive) continue; // would delete or deactivate User B; covered in account-deletion.test.ts and account-lifecycle.test.ts
      const body = policy.body ? policy.body(a) : method === 'POST' ? defaultCollectionBody(path) : undefined;
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.B.token, body);
      if (res.status >= 500) failures.push(`${key} -> ${res.status}`);
      const text = JSON.stringify(res.body ?? {}) + (Buffer.isBuffer(res.body) ? res.body.toString('latin1') : '');
      for (const v of aValues) if (text.includes(v)) failures.push(`${key} leaked ${v}`);
    }
    expect(failures).toEqual([]);
  });

  /**
   * Phase 6 task 2/4: the single access guard. With User A's access to their own patient revoked,
   * every patient-data route answers 404 to User A's valid token, so no route skips the guard.
   */
  it('every patient-data route goes through the access guard (revoked access is 404 everywhere)', async () => {
    const DATA = /^\/api\/v1\/(documents|records|prescriptions|timeline|courses|intakes|today|medicine-records|tasks|notifications|conditions|measurements|medical-timeline|patient)\b/;
    const dataRoutes = entries().filter(([key]) => DATA.test(key.split(' ')[1]!));
    expect(dataRoutes.length).toBeGreaterThan(25);
    await w.revokeAccess(w.A);
    const failures: string[] = [];
    try {
      for (const [key, policy] of dataRoutes) {
        const [method, path] = key.split(' ');
        const body = policy.body ? policy.body(a) : method === 'POST' ? defaultCollectionBody(path!) : undefined;
        const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), w.A.token, body);
        if (res.status !== 404) failures.push(`${key} -> ${res.status}`);
      }
    } finally {
      await w.grantAccess(w.A);
    }
    expect(failures).toEqual([]);
    // Access back: A reads their own medicine again.
    expect((await request(w.app).get(`${API}/courses/${a.courseId}`).set('Authorization', w.A.token)).status).toBe(200);
  });

  it("User B's failed attempts leave User A's resources untouched", async () => {
    const med = await request(w.app).get(`${API}/courses/${a.courseId}`).set('Authorization', w.A.token);
    expect(med.status).toBe(200);
    expect(med.body.data.status).toBe('ACTIVE');
    expect(med.body.data.schedule.version).toBe(1);
    expect(med.body.data.nameAsWritten).toBe('Manual-A-Med');
    expect(med.body.data.history.map((e: any) => e.id)).toEqual([a.intakeId]);
    const reading = await request(w.app).get(`${API}/records/${a.readRecordId}/reading`).set('Authorization', w.A.token);
    expect(reading.status).toBe(200);
    expect(reading.body.data.items.find((i: any) => i.id === a.readItemId).state).toBe('needs_check');
  });

  /**
   * Rule 4 regression: confirm-upload with another patient's storage key answers 404, never 403,
   * with one fixed body whether or not the key exists, so nothing can be enumerated. A malformed
   * key gets the same reply.
   */
  it('confirm-upload: another patient key gets the same 404 whether or not it exists', async () => {
    const real = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, { storageKey: a.storageKey });
    const ghost = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, {
      storageKey: `documents/${w.A.patientProfileId}/00000000-0000-4000-8000-000000000000`,
    });
    const malformed = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, {
      storageKey: '../../etc/passwd',
    });
    expect(real.status).toBe(404);
    expect(real.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Upload not found' } });
    expect(ghost.status).toBe(404);
    expect(ghost.body).toEqual(real.body);
    expect(malformed.status).toBe(404);
    expect(malformed.body).toEqual(real.body);
    expect(JSON.stringify(real.body)).not.toContain(w.A.patientProfileId);
  });
});
