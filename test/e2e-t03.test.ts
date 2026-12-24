/**
 * End-to-end findings, lane T03 (doses and schedules): T03-02, -05, -13 and -14. Rules 14 and 15: adherence is never
 * made up. Synthetic medicines only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const ist = (date: string, time: string) => zonedToInstant(date, time, 'Asia/Kolkata');

describe('T03: recording a dose', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let clock: Date;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    clock = ist('2026-12-11', '07:00');
    app = createApp({ now: () => clock });
  });
  const post = (url: string, body: object) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const patch = (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', a.token).send(body);
  async function course(schedule: object): Promise<string> {
    const c = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    return c.body.data.id;
  }
  const dose = (date: string, time: string) => ({ scheduledDate: date, scheduledTime: time });
  const entries = () => sys(() => getPrismaClient().intakeEntry.findMany());

  it('T03-02: stores the instant of the dose, sent or not, and refuses one that names no dose', async () => {
    const id = await course({ times: ['08:00'] });
    clock = ist('2026-12-11', '08:05');
    const scheduledAt = ist('2026-12-11', '08:00').toISOString();
    const other = zonedToInstant('2026-12-11', '08:00', 'Europe/London').toISOString();
    expect((await post(`/courses/${id}/intakes`, { status: 'taken', ...dose('2026-12-11', '08:00'), scheduledAt: other })).status).toBe(400);
    const sent = await post(`/courses/${id}/intakes`, { status: 'taken', ...dose('2026-12-11', '08:00'), scheduledAt });
    expect(sent.status).toBe(201);
    expect(sent.body.data.entry.scheduledAt).toBe(scheduledAt);
    clock = ist('2026-12-12', '08:05');
    const old = await post(`/courses/${id}/intakes`, { status: 'taken', ...dose('2026-12-12', '08:00') });
    expect(old.body.data.entry.scheduledAt).toBe(ist('2026-12-12', '08:00').toISOString());
    expect((await entries()).map((e) => e.scheduledAt?.toISOString()).sort()).toEqual([scheduledAt, ist('2026-12-12', '08:00').toISOString()]);
  });

  it('T03-13: Taken or Skipped for a dose ahead only within 2 hours, and never back-dated before that', async () => {
    const id = await course({ times: ['12:00'] });
    const at = dose('2026-12-11', '12:00');
    const record = (body: object) => post(`/courses/${id}/intakes`, { ...at, ...body });
    clock = ist('2026-12-11', '07:00');
    expect((await record({ status: 'taken' })).status).toBe(400);
    expect((await record({ status: 'skipped' })).status).toBe(400);
    expect((await record({ status: 'taken', actualAt: ist('2026-12-11', '06:50').toISOString() })).status).toBe(400);
    expect(await entries()).toHaveLength(0);
    clock = ist('2026-12-11', '10:00');
    expect((await record({ status: 'taken', actualAt: ist('2026-12-11', '09:00').toISOString() })).status).toBe(400);
    expect((await record({ status: 'taken', actualAt: ist('2026-12-11', '11:00').toISOString() })).status).toBe(400); // the future
    const ok = await record({ status: 'taken' });
    expect(ok.status).toBe(201);
    // An edit cannot move it before the window either.
    expect((await patch(`/intakes/${ok.body.data.entry.id}`, { actualAt: ist('2026-12-11', '08:00').toISOString() })).status).toBe(400);
  });

  it('T03-13: the window crosses midnight', async () => {
    const id = await course({ times: ['00:30'] });
    clock = ist('2026-12-11', '23:00');
    expect((await post(`/courses/${id}/intakes`, { status: 'skipped', ...dose('2026-12-12', '00:30') })).status).toBe(201);
  });

  it('T03-14: a dose with no scheduled time is not taken before the medicine started', async () => {
    const id = await course({ asNeeded: true });
    expect((await post(`/courses/${id}/intakes`, { status: 'taken', actualAt: ist('2026-12-09', '09:00').toISOString() })).status).toBe(400);
    const ok = await post(`/courses/${id}/intakes`, { status: 'taken' });
    expect(ok.status).toBe(201);
    expect((await patch(`/intakes/${ok.body.data.entry.id}`, { actualAt: ist('2026-12-10', '23:00').toISOString() })).status).toBe(400);
  });

  it.each(['0', '0 tablet', '0.0', '-1'])('T03-05: an amount of %s is refused', async (amount) => {
    const base = { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg' };
    const a1 = await post('/courses', { ...base, amountPerDose: amount, schedule: { times: ['08:00'] } });
    expect(a1.status).toBe(400);
    expect(a1.body.error.fields[0].path).toBe('amountPerDose');
    expect((await post('/courses', { ...base, schedule: { times: ['08:00'], amounts: { '08:00': amount } } })).status).toBe(400);
  });

  it.each(['0.5 tablet', '½', '0 1/2', '10 mL'])('T03-05: an amount of %s is kept as typed', async (amount) => {
    const c = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', amountPerDose: amount, schedule: { times: ['08:00'] } });
    expect(c.status).toBe(201);
    expect(c.body.data.amountPerDose).toBe(amount);
  });
});
