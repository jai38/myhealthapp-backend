import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';

describe('Plan v2 Phase 7: GET /patient/allergies/match (information only, the shared matcher)', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test', emailAccount: true });
    b = await createPatient({ fullName: 'Ravi Test', emailAccount: true });
    app = createApp();
  });

  const get = (p: TestPatient, url: string) => request(app).get(`${API}/patient${url}`).set('Authorization', p.token);
  const post = (p: TestPatient, url: string, body: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body);
  const addAllergy = async (p: TestPatient, body: object) => {
    const res = await post(p, '/patient/allergies', body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const match = (p: TestPatient, name: string) => get(p, `/allergies/match?name=${encodeURIComponent(name)}`);

  it('returns a match with the existing field names, kind and certainty kept apart', async () => {
    const al = await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED', reactions: [{ whatHappened: 'Rash', severity: 'SEVERE' }] });
    const res = await match(a, '  Testmed A 500 mg ');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: { matches: [{ allergyId: al.id, allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED', howSureAnswered: true, mostSevere: 'SEVERE' }] },
    });
  });

  it('returns an empty list when nothing matches, and for a patient with no allergies', async () => {
    await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY' });
    expect((await match(a, 'Paracetamol')).body).toEqual({ data: { matches: [] } });
    expect((await match(b, 'Testmed A')).body).toEqual({ data: { matches: [] } });
  });

  it('ignores a removed entry', async () => {
    const al = await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY' });
    expect((await match(a, 'Testmed A')).body.data.matches).toHaveLength(1);
    expect((await request(app).delete(`${API}/patient/allergies/${al.id}`).set('Authorization', a.token).send({})).status).toBe(204);
    expect((await match(a, 'Testmed A')).body.data.matches).toEqual([]);
  });

  it('never returns another patient\'s allergies', async () => {
    const mine = await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY' });
    await addAllergy(b, { allergenAsTyped: 'Testmed A', kind: 'SIDE_EFFECT' });
    const res = await match(a, 'Testmed A');
    expect(res.body.data.matches.map((m: any) => m.allergyId)).toEqual([mine.id]);
    // A client-supplied patient id is an unknown key, never identity.
    expect((await get(a, `/allergies/match?name=Testmed&patientProfileId=${b.patientProfileId}`)).status).toBe(400);
  });

  it('is information only: it writes no row and no audit row', async () => {
    await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY' });
    const counts = () => sys(async () => ({ audit: await getPrismaClient().auditEvent.count(), allergies: await getPrismaClient().allergy.count() }));
    const before = await counts();
    expect((await match(a, 'Testmed A')).status).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it('400 VALIDATION_ERROR for a missing, blank or long name, a repeated name, or an extra key', async () => {
    for (const url of ['/allergies/match', '/allergies/match?name=', '/allergies/match?name=%20%20', `/allergies/match?name=${'x'.repeat(201)}`, '/allergies/match?name=a&name=b', '/allergies/match?name=Testmed&extra=1']) {
      const res = await get(a, url);
      expect(res.status, url).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await match(a, 'x'.repeat(200))).status).toBe(200);
  });

  it('needs a signed-in patient', async () => {
    expect((await request(app).get(`${API}/patient/allergies/match?name=Testmed`)).status).toBe(401);
  });

  it('parity: the same allergy ids as the course read (reactionDetails) and reconcile\'s matcher', async () => {
    await addAllergy(a, { allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED' });
    await addAllergy(a, { allergenAsTyped: 'Testmed', kind: 'SIDE_EFFECT', certainty: 'SUSPECTED' });
    await addAllergy(a, { allergenAsTyped: 'Penic', matchedName: 'Penicillin', kind: 'NOT_SURE' });
    await addAllergy(a, { allergenAsTyped: 'Dust', kind: 'ALLERGY' });
    const names = ['Testmed A 500 mg', 'Testmed B', 'TESTMED', 'Penicillin V', 'Dust mite', 'Paracetamol', 'Tes', 'Pen'];
    for (const name of names) {
      const created = await post(a, '/courses', { kind: 'medicine', nameAsWritten: name, schedule: { asNeeded: true } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const course = (await request(app).get(`${API}/courses/${created.body.data.id}`).set('Authorization', a.token)).body.data;
      const fromCourse = course.reactionDetails.map((r: any) => r.allergyId).sort();
      const fromRoute = (await match(a, name)).body.data.matches.map((m: any) => m.allergyId).sort();
      expect(fromRoute, name).toEqual(fromCourse);
      expect(fromRoute.length > 0, name).toBe(course.reactionOnRecord);
    }
  });
});
