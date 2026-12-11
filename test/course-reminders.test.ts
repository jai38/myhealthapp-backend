/**
 * Plan v2 Phase 8: PATCH /courses/:id/reminders. The reminder switch changes the schedule version now in force,
 * in place: no new version, no change to times or amounts, no intake. Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getBasePrismaClient, getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const ist = (date: string, time: string) => zonedToInstant(date, time, 'Asia/Kolkata');

describe('PATCH /courses/:id/reminders', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Bela Test' });
    clock = ist('2026-12-11', '07:00');
    app = createApp({ now: () => clock });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body: object = {}) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body),
    patch: (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', p.token).send(body),
  });
  const create = async (schedule: Record<string, unknown>, p = a) => {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', amountPerDose: '1 tablet', schedule });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const rows = () => sys(async () => {
    const p = getBasePrismaClient();
    return { versions: await p.scheduleVersion.count(), intakes: await p.intakeEntry.count() };
  });

  it('toggles in place: same version count, same amounts, same times, reflected on reads', async () => {
    const amounts = { '08:00': '1 tablet', '21:00': '½ tablet' };
    const c = await create({ times: ['08:00', '21:00'], amounts, remindersOn: false });
    const before = await rows();
    const res = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.schedule.remindersOn).toBe(true);
    expect(res.body.data.schedule.amounts).toEqual(amounts);
    expect(res.body.data.schedule.times).toEqual(c.schedule.times);
    expect(res.body.data.scheduleVersions).toHaveLength(1);
    expect(res.body.data.scheduleVersions[0].remindersOn).toBe(true);
    expect(res.body.data.scheduleVersions[0].amounts).toEqual(amounts);
    const read = (await as(a).get(`/courses/${c.id}`)).body.data;
    expect(read.schedule.remindersOn).toBe(true);
    expect(read.scheduleVersions[0].remindersOn).toBe(true);
    expect(await rows()).toEqual(before);
    const off = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: false });
    expect(off.body.data.schedule.remindersOn).toBe(false);
    expect(off.body.data.scheduleVersions).toHaveLength(1);
  });

  it('keeps the latest of several versions as the one changed, and leaves older versions alone', async () => {
    const c = await create({ times: ['08:00'], remindersOn: false });
    clock = ist('2026-12-11', '09:00');
    expect((await as(a).patch(`/courses/${c.id}`, { notes: 'x' })).status).toBe(200);
    const edit = await request(app).put(`${API}/courses/${c.id}/schedule`).set('Authorization', a.token).send({ times: ['08:00', '20:00'] });
    expect(edit.status).toBe(200);
    const res = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: true });
    expect(res.body.data.scheduleVersions).toHaveLength(2);
    expect(res.body.data.scheduleVersions.map((v: any) => v.remindersOn)).toEqual([false, true]);
  });

  it('sets every-hours first_dose, and writes no intake', async () => {
    const c = await create({ everyHours: { hours: 6, from: '06:00', to: '24:00' } });
    const before = await rows();
    const res = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: true, everyHoursReminder: 'first_dose' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.schedule.everyHoursReminder).toBe('first_dose');
    expect(res.body.data.schedule.remindersOn).toBe(true);
    expect(res.body.data.schedule.times).toEqual(c.schedule.times);
    expect(await rows()).toEqual(before);
    expect(before.intakes).toBe(0);
    const back = await as(a).patch(`/courses/${c.id}/reminders`, { everyHoursReminder: 'every_dose' });
    expect(back.body.data.schedule.everyHoursReminder).toBe('every_dose');
    expect(back.body.data.schedule.remindersOn).toBe(true);
  });

  describe('errors', () => {
    it('an empty body, an unknown key and a wrong type are 400', async () => {
      const c = await create({ times: ['08:00'] });
      for (const body of [{}, { foo: 1 }, { remindersOn: true, patientProfileId: b.patientProfileId }, { remindersOn: 'yes' }, { everyHoursReminder: 'sometimes' }]) {
        const res = await as(a).patch(`/courses/${c.id}/reminders`, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('first_dose without every-few-hours is 400', async () => {
      const c = await create({ times: ['08:00'] });
      const res = await as(a).patch(`/courses/${c.id}/reminders`, { everyHoursReminder: 'first_dose' });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body.error.fields)).toContain('everyHoursReminder');
    });

    it('turning reminders on for a when-needed medicine is 400; turning them off is fine', async () => {
      const c = await create({ asNeeded: true });
      const on = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: true });
      expect(on.status).toBe(400);
      expect(JSON.stringify(on.body.error.fields)).toContain('remindersOn');
      const off = await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: false });
      expect(off.status).toBe(200);
      expect(off.body.data.schedule.remindersOn).toBe(false);
    });

    it('a when-needed schedule with reminders on is 400 at remindersOn on every route; remindersOn false still works', async () => {
      const body = { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', amountPerDose: '1 tablet' };
      const bad = await as(a).post('/courses', { ...body, schedule: { asNeeded: true, remindersOn: true } });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(bad.body.error.fields)).toContain('schedule.remindersOn');
      const ok = await as(a).post('/courses', { ...body, schedule: { asNeeded: true, remindersOn: false } });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.data.schedule.remindersOn).toBe(false);

      const put = await request(app).put(`${API}/courses/${ok.body.data.id}/schedule`).set('Authorization', a.token).send({ asNeeded: true, remindersOn: true });
      expect(put.status).toBe(400);
      expect(JSON.stringify(put.body.error.fields)).toContain('remindersOn');
      const putOk = await request(app).put(`${API}/courses/${ok.body.data.id}/schedule`).set('Authorization', a.token).send({ asNeeded: true, remindersOn: false });
      expect(putOk.status, JSON.stringify(putOk.body)).toBe(200);

      const fresh = await create({ times: ['08:00'] });
      const nc = await as(a).post(`/courses/${fresh.id}/new-course`, { schedule: { asNeeded: true, remindersOn: true } });
      expect(nc.status).toBe(400);
      expect(JSON.stringify(nc.body.error.fields)).toContain('schedule.remindersOn');
    });

    it('a recorded course with no schedule is 409 COURSE_NOT_SCHEDULED', async () => {
      const rec = await as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed R', when: { type: 'once', approximate: { label: 'yesterday' } } });
      expect(rec.status, JSON.stringify(rec.body)).toBe(201);
      const res = await as(a).patch(`/courses/${rec.body.data.id}/reminders`, { remindersOn: true });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('COURSE_NOT_SCHEDULED');
    });

    it('paused is 409 COURSE_PAUSED; stopped and completed are 409 COURSE_NOT_ACTIVE', async () => {
      const paused = await create({ times: ['08:00'] });
      await as(a).post(`/courses/${paused.id}/pause`);
      const p = await as(a).patch(`/courses/${paused.id}/reminders`, { remindersOn: true });
      expect([p.status, p.body.error.code]).toEqual([409, 'COURSE_PAUSED']);

      const stopped = await create({ times: ['08:00'] });
      await as(a).post(`/courses/${stopped.id}/stop`, {});
      const s = await as(a).patch(`/courses/${stopped.id}/reminders`, { remindersOn: true });
      expect([s.status, s.body.error.code]).toEqual([409, 'COURSE_NOT_ACTIVE']);

      const done = await create({ times: ['08:00'], endDate: '2026-12-12' });
      clock = ist('2026-12-14', '09:00');
      const d = await as(a).patch(`/courses/${done.id}/reminders`, { remindersOn: true });
      expect([d.status, d.body.error.code]).toEqual([409, 'COURSE_NOT_ACTIVE']);
    });

    it("another patient's course and a malformed id are 404, and nothing changes", async () => {
      const c = await create({ times: ['08:00'], remindersOn: false });
      const res = await as(b).patch(`/courses/${c.id}/reminders`, { remindersOn: true });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      const bad = await as(a).patch('/courses/not-a-uuid/reminders', { remindersOn: true });
      expect(bad.status).toBe(404);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.schedule.remindersOn).toBe(false);
    });
  });

  it('audit: one COURSE_REMINDERS_CHANGED row per change, ids and a code only', async () => {
    const c = await create({ times: ['08:00'], remindersOn: false });
    const before = await sys(() => getBasePrismaClient().auditEvent.count({ where: { action: 'COURSE_REMINDERS_CHANGED' } }));
    await as(a).patch(`/courses/${c.id}/reminders`, { remindersOn: true });
    await as(b).patch(`/courses/${c.id}/reminders`, { remindersOn: false });
    const rowsNow = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { action: 'COURSE_REMINDERS_CHANGED' } }));
    expect(rowsNow.length - before).toBe(1);
    const row = rowsNow[0]!;
    expect(row.userId).toBe(a.userId);
    expect(row.resourceType).toBe('COURSE');
    expect(row.resourceId).toBe(c.id);
    const text = JSON.stringify(row);
    expect(text).not.toContain('Testmed');
    expect(text).not.toContain('08:00');
    expect(text).not.toContain('true');
  });
});
