/**
 * Side track D, B1: POST /courses/:id/start. A "Prescribed, not started" (INACTIVE) course becomes ACTIVE with the schedule
 * the person chose. Same course, STARTED event on the first start date, no intake, no dose before the start date.
 * Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const ZONE = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, ZONE);

describe('POST /courses/:id/start', () => {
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
  });
  const inactive = async (p = a, status = 'INACTIVE', withSchedule = false) => {
    const id = crypto.randomUUID();
    await sys(() =>
      getPrismaClient().course.create({
        data: {
          id,
          patientProfileId: p.patientProfileId,
          kind: 'medicine',
          nameAsWritten: 'Testmed A 500 mg',
          status,
          source: 'PRESCRIBED',
          ...(withSchedule
            ? { schedules: { create: [{ patientProfileId: p.patientProfileId, version: 1, timesOfDay: ['08:00'], daysOfWeek: [], startDate: new Date('2026-12-01T00:00:00Z'), asNeeded: false, timeZone: ZONE }] } }
            : {}),
        },
      }),
    );
    return id;
  };
  const counts = () =>
    sys(async () => {
      const p = getPrismaClient();
      return { versions: await p.scheduleVersion.count(), intakes: await p.intakeEntry.count(), events: await p.courseEvent.count() };
    });
  const todayDoses = async () => (await as(a).get(`/today?timeZone=${ZONE}`)).body.data.groups.flatMap((g: any) => g.doses) as any[];

  it('starts the same course: ACTIVE, first version, STARTED event on the start date, doses on Today, reminders on by default', async () => {
    const id = await inactive();
    const res = await as(a).post(`/courses/${id}/start`, { schedule: { times: ['08:00', '20:00'], startDate: '2026-12-11', timeZone: ZONE } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.id).toBe(id);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(res.body.data.schedule.times).toEqual(['08:00', '20:00']);
    expect(res.body.data.schedule.remindersOn).toBe(true);
    expect(res.body.data.scheduleVersions).toHaveLength(1);
    const events = await sys(() => getPrismaClient().courseEvent.findMany({ where: { courseId: id } }));
    expect(events.map((e) => e.type)).toEqual(['STARTED']);
    expect(events[0]!.occurredOn.toISOString().slice(0, 10)).toBe('2026-12-11');
    expect(await sys(() => getPrismaClient().course.count({ where: { patientProfileId: a.patientProfileId } }))).toBe(1);
    const doses = await todayDoses();
    expect(doses.map((d) => d.scheduledTime).sort()).toEqual(['08:00', '20:00']);
    const audit = await sys(() => getPrismaClient().auditEvent.findMany({ where: { resourceId: id } }));
    expect(audit.map((r) => r.action)).toContain('COURSE_STARTED');
  });

  it('writes no intake entry, and no dose exists before the start date', async () => {
    const id = await inactive();
    const before = await counts();
    const res = await as(a).post(`/courses/${id}/start`, { schedule: { times: ['08:00'], startDate: '2026-12-14', timeZone: ZONE } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await counts();
    expect(after.intakes).toBe(before.intakes);
    expect(after.versions).toBe(before.versions + 1);
    expect(await todayDoses()).toHaveLength(0);
    const event = await sys(() => getPrismaClient().courseEvent.findFirst({ where: { courseId: id } }));
    expect(event!.occurredOn.toISOString().slice(0, 10)).toBe('2026-12-14');
  });

  it('turns reminders on only when asked; accepts amounts and the setup-sheet detail fields', async () => {
    const id = await inactive();
    const res = await as(a).post(`/courses/${id}/start`, {
      schedule: { times: ['08:00'], amounts: { '08:00': '1 tablet' }, remindersOn: true, timeZone: ZONE },
      foodTiming: 'AFTER_FOOD',
      instructions: 'With water',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.schedule.remindersOn).toBe(true);
    expect(res.body.data.schedule.amounts).toEqual({ '08:00': '1 tablet' });
    expect(res.body.data.foodTiming).toBe('AFTER_FOOD');
    expect(res.body.data.instructions).toBe('With water');
  });

  it('starts an as-needed schedule with no times', async () => {
    const id = await inactive();
    const res = await as(a).post(`/courses/${id}/start`, { schedule: { asNeeded: true, timeZone: ZONE } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(await todayDoses()).toHaveLength(0);
  });

  it.each(['ACTIVE', 'PAUSED', 'DISCONTINUED', 'COMPLETED'])('a %s course is a 409 COURSE_NOT_INACTIVE and nothing changes', async (status) => {
    const id = await inactive(a, status, true);
    const before = await counts();
    const res = await as(a).post(`/courses/${id}/start`, { schedule: { times: ['09:00'], timeZone: ZONE } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COURSE_NOT_INACTIVE');
    expect(await counts()).toEqual(before);
  });

  it('a second start is a 409', async () => {
    const id = await inactive();
    expect((await as(a).post(`/courses/${id}/start`, { schedule: { times: ['08:00'], timeZone: ZONE } })).status).toBe(200);
    const again = await as(a).post(`/courses/${id}/start`, { schedule: { times: ['09:00'], timeZone: ZONE } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('COURSE_NOT_INACTIVE');
  });

  it('another patient\'s course, an unknown course and a malformed id are all 404', async () => {
    const id = await inactive(b);
    const body = { schedule: { times: ['08:00'], timeZone: ZONE } };
    expect((await as(a).post(`/courses/${id}/start`, body)).status).toBe(404);
    expect((await as(a).post(`/courses/${crypto.randomUUID()}/start`, body)).status).toBe(404);
    expect((await as(a).post('/courses/not-an-id/start', body)).status).toBe(404);
    expect(await sys(() => getPrismaClient().course.findUnique({ where: { id } }))).toMatchObject({ status: 'INACTIVE' });
  });

  it('400 with no times and not as-needed, as-needed with reminders, an unknown key, a patient id, or no schedule', async () => {
    const id = await inactive();
    const bad = async (body: object) => {
      const r = await as(a).post(`/courses/${id}/start`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      return r;
    };
    await bad({ schedule: { timeZone: ZONE } });
    await bad({ schedule: { times: [], timeZone: ZONE } });
    await bad({ schedule: { asNeeded: true, remindersOn: true } });
    await bad({ schedule: { times: ['08:00'] }, surprise: 1 });
    await bad({ schedule: { times: ['08:00'], surprise: 1 } });
    await bad({ schedule: { times: ['08:00'] }, patientProfileId: b.patientProfileId });
    await bad({ schedule: { times: ['08:00'] }, nameAsWritten: 'Renamed' });
    await bad({});
    expect(await sys(() => getPrismaClient().course.findUnique({ where: { id } }))).toMatchObject({ status: 'INACTIVE' });
  });

  it('If-Match: a stale value is 409 CHANGED_ELSEWHERE and nothing starts', async () => {
    const id = await inactive();
    const res = await request(app).post(`${API}/courses/${id}/start`).set('Authorization', a.token).set('If-Match', '"2020-01-01T00:00:00.000Z"').send({ schedule: { times: ['08:00'], timeZone: ZONE } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CHANGED_ELSEWHERE');
    expect(await sys(() => getPrismaClient().course.findUnique({ where: { id } }))).toMatchObject({ status: 'INACTIVE' });
  });

  it('rule 11: an INACTIVE course makes no dose, no reminder and no event until it is started', async () => {
    const id = await inactive();
    expect(await todayDoses()).toHaveLength(0);
    const detail = (await as(a).get(`/courses/${id}?timeZone=${ZONE}`)).body.data;
    expect(detail.status).toBe('INACTIVE');
    expect(detail.scheduleVersions ?? []).toHaveLength(0);
    expect((await counts()).events).toBe(0);
    clock = ist('2026-12-20', '09:00');
    expect(await todayDoses()).toHaveLength(0);
  });
});
