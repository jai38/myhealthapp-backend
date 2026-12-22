/** T5-18, T5-19, T5-24, T5-20/21 and the matching class entries: regression tests for the Medium and Low fixes. */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import crypto from 'node:crypto';
import { createApp } from '../../src/app.js';
import { ageInYears } from '../../src/modules/phone-auth/phone-auth-service.js';
import { nameMatchesAllergen } from '../../src/modules/health-profile/allergy-matcher.js';
import { createPatient, useDb, type TestPatient } from '../support/db.js';

const API = '/api/v1';

describe('T5 Medium and Low fixes', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    app = createApp({});
  });
  const post = (url: string, body: object) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const get = (url: string) => request(app).get(`${API}${url}`).set('Authorization', a.token);

  it('T5-18 the same clientCourseId makes one course, however many times it is sent', async () => {
    const clientCourseId = crypto.randomUUID();
    const body = { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', clientCourseId, schedule: { times: ['08:00', '20:00'] } };
    const first = await post('/courses', body);
    const second = await post('/courses', body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.id).toBe(first.body.data.id);
    const list = await get('/courses?tab=scheduled');
    expect(JSON.stringify(list.body)).not.toContain('"counts":{"scheduled":2');
    const today = await get('/today');
    expect(today.body.data.hero.total).toBe(2);
    const rec = { nameAsWritten: 'Testmed B', kind: 'medicine', clientCourseId: crypto.randomUUID(), when: { type: 'once', approximate: { label: 'yesterday' } } };
    const r1 = await post('/medicine-records', rec);
    const r2 = await post('/medicine-records', rec);
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r2.body.data.id).toBe(r1.body.data.id);
  });

  it('T5-19 a stop before the course started, and a dose before the person was born, are refused', async () => {
    const c = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
    expect(c.status).toBe(201);
    const stop = await post(`/courses/${c.body.data.id}/stop`, { stoppedOn: '1999-01-01' });
    expect(stop.status).toBe(400);
    const old = await post('/medicine-records', { nameAsWritten: 'Testmed B', kind: 'medicine', when: { type: 'period', fromMonth: '1700-01', toMonth: '1700-03' } });
    expect(old.status).toBe(400);
    const taken = await post(`/courses/${c.body.data.id}/intakes`, { status: 'taken', actualAt: '1801-01-01T00:00:00.000Z' });
    expect(taken.status).toBe(400);
  });

  it('T5-24 a person born on this India date is 18 from midnight IST, not from 05:30', () => {
    // 18 Dec 2026, 00:30 IST = 17 Dec 19:00 UTC.
    expect(ageInYears('2008-12-18', new Date('2026-12-17T19:00:00.000Z'))).toBe(18);
    expect(ageInYears('2008-12-18', new Date('2026-12-17T18:00:00.000Z'))).toBe(17);
    expect(ageInYears('2026-12-19', new Date('2026-12-17T19:00:00.000Z'))).toBeNull();
  });

  it('T5-13 class entries match their member ingredients, and a class never matches an unrelated name', () => {
    expect(nameMatchesAllergen('Cefixime 200', 'Cephalosporins')).toBe(true);
    expect(nameMatchesAllergen('Amoxicillin 500', 'Penicillin')).toBe(true);
    expect(nameMatchesAllergen('Lignocaine jelly', 'Local anaesthetics')).toBe(true);
    expect(nameMatchesAllergen('Iohexol', 'Iodine contrast')).toBe(true);
    expect(nameMatchesAllergen('Testmed A 500', 'Sulfa drugs')).toBe(false);
    expect(nameMatchesAllergen('500', '500 mg')).toBe(false);
  });
});
