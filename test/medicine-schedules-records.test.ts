import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);

/** Phase 6 follow-up: M03 every few days and every few hours, and M04 Record a Medicine Taken. Synthetic data only. */
describe('Plan v2 Phase 6: interval schedules (M03) and recorded medicines (M04)', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    clock = ist('2026-12-10', '07:00');
    app = createApp({ now: () => clock });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    put: (url: string, body: object) => request(app).put(`${API}${url}`).set('Authorization', p.token).send(body),
    patch: (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', p.token).send(body),
    del: (url: string) => request(app).delete(`${API}${url}`).set('Authorization', p.token),
  });
  const at = (date: string, time: string) => {
    clock = ist(date, time);
  };
  const prisma = () => getPrismaClient();

  async function create(schedule: Record<string, unknown>, p: TestPatient = a) {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  }
  const today = async (p: TestPatient = a) => (await as(p).get(`/today?timeZone=${KOLKATA}`)).body.data;
  const allDoses = async () => {
    const t = await today();
    return [...t.groups.flatMap((g: any) => g.doses), ...t.compact.flatMap((c: any) => c.doses)] as any[];
  };

  describe('Every few hours (AT-M03-03)', () => {
    const six = { everyHours: { hours: 6, from: '06:00', to: '24:00' } };

    it('every 6 hours, 6 AM to 12 AM, makes the 4 times and 4 doses a day; no time is defaulted', async () => {
      const c = await create(six);
      expect(c.schedule.times).toEqual(['06:00', '12:00', '18:00', '24:00']);
      expect(c.schedule.everyHours).toEqual({ hours: 6, from: '06:00', to: '24:00' });
      expect(c.schedule.intervalDays).toBeNull();
      for (const day of ['2026-12-10', '2026-12-11', '2026-12-12']) {
        at(day, '05:00');
        expect(await allDoses()).toHaveLength(4);
      }
    });

    it('the 12 AM dose ends the day it is scheduled on: midnight at the end of the date', async () => {
      await create(six);
      at('2026-12-11', '05:00');
      const doses = await allDoses();
      const last = doses[3];
      expect(last).toMatchObject({ scheduledDate: '2026-12-11', scheduledTime: '24:00', group: 'evening', displayTime: '00:00' });
      expect(last.scheduledAt).toBe(ist('2026-12-12', '00:00').toISOString());
    });

    it('Today shows one compact row: every N hours, X of Y taken, Next', async () => {
      const c = await create({ everyHours: { hours: 4, from: '08:00', to: '20:00' } });
      at('2026-12-10', '08:30');
      const t = await today();
      expect(t.groups).toEqual([]);
      expect(t.compact).toHaveLength(1);
      expect(t.compact[0]).toMatchObject({ courseId: c.id, intervalHours: 4, taken: 0, total: 4, dueNow: 1, nextDose: { displayTime: '08:00', status: 'DUE_NOW' } });
      expect(t.hero).toMatchObject({ total: 4, taken: 0, dueNow: 1 });
      const first = t.compact[0].doses[0];
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect(res.status).toBe(201);
      const after = await today();
      expect(after.compact[0]).toMatchObject({ taken: 1, total: 4, dueNow: 0, nextDose: { displayTime: '12:00', status: 'UPCOMING' } });
      expect(after.hero).toMatchObject({ total: 4, taken: 1 });
      expect(first.status).toBe('DUE_NOW');
    });

    it('Due now lasts 2 hours, or until the next dose of the same medicine if sooner', async () => {
      await create({ everyHours: { hours: 1, from: '08:00', to: '12:00' } });
      at('2026-12-10', '08:59');
      let d = await allDoses();
      expect(d.map((x) => x.status).slice(0, 2)).toEqual(['DUE_NOW', 'UPCOMING']);
      at('2026-12-10', '09:00');
      d = await allDoses();
      expect(d.map((x) => x.status).slice(0, 2)).toEqual(['NOT_CONFIRMED', 'DUE_NOW']);
    });

    it('a 12 AM dose can be recorded after midnight, and an unrecorded one is Not confirmed (rule 15)', async () => {
      const c = await create(six);
      at('2026-12-11', '00:30');
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '24:00' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.dose).toMatchObject({ status: 'TAKEN', scheduledTime: '24:00' });
      at('2026-12-10', '23:30');
      const t = await today();
      expect(t.compact[0].taken).toBe(1);
      at('2026-12-11', '09:00');
      const next = (await today()).compact[0];
      expect(next).toMatchObject({ taken: 0, total: 4, needsConfirming: 1 });
    });

    it('refuses bad combinations and creates nothing', async () => {
      const bad: Array<Record<string, unknown>> = [
        { everyHours: { hours: 6, from: '06:00', to: '24:00' }, times: ['08:00'] },
        { everyHours: { hours: 6, from: '06:00', to: '24:00' }, intervalDays: 2 },
        { everyHours: { hours: 0, from: '06:00', to: '12:00' } },
        { everyHours: { hours: 13, from: '06:00', to: '12:00' } },
        { everyHours: { hours: 6, from: '12:00', to: '06:00' } },
        { everyHours: { hours: 6, from: '12:00', to: '12:00' } },
        { everyHours: { hours: 1, from: '00:00', to: '24:00' } },
        { everyHours: { hours: 6, from: '24:00', to: '24:00' } },
        { everyHours: { hours: 6, from: '06:00' } },
        { everyHours: { hours: 6, from: '06:00', to: '24:00', extra: 1 } },
        { asNeeded: true, everyHours: { hours: 6, from: '06:00', to: '24:00' } },
      ];
      for (const schedule of bad) {
        const res = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule });
        expect(res.status, JSON.stringify(schedule)).toBe(400);
      }
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('a schedule edit and a pause keep the interval, and the next version is a new row', async () => {
      const c = await create(six);
      const edited = await as(a).put(`/courses/${c.id}/schedule`, { everyHours: { hours: 8, from: '08:00', to: '24:00' } });
      expect(edited.status).toBe(200);
      expect(edited.body.data.schedule).toMatchObject({ version: 2, times: ['08:00', '16:00', '24:00'], everyHours: { hours: 8, from: '08:00', to: '24:00' } });
      await as(a).post(`/courses/${c.id}/pause`);
      const resumed = await as(a).post(`/courses/${c.id}/resume`);
      expect(resumed.body.data.schedule).toMatchObject({ version: 3, everyHours: { hours: 8, from: '08:00', to: '24:00' } });
    });
  });

  describe('Every few days', () => {
    const three = { intervalDays: 3, times: ['08:00', '20:00'] };

    it('doses fall on the start date and every 3rd day after it, at the given times', async () => {
      const c = await create(three);
      expect(c.schedule).toMatchObject({ intervalDays: 3, times: ['08:00', '20:00'], days: [], everyHours: null, startDate: '2026-12-10' });
      const counts: Record<string, number> = {};
      for (const day of ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']) {
        at(day, '06:00');
        counts[day] = (await allDoses()).length;
      }
      expect(counts).toEqual({ '2026-12-10': 2, '2026-12-11': 0, '2026-12-12': 0, '2026-12-13': 2, '2026-12-14': 0, '2026-12-15': 0, '2026-12-16': 2 });
    });

    it('day boundaries are in Asia/Kolkata: 23:59 on the 12th has none, 00:00 on the 13th has the dose', async () => {
      await create({ intervalDays: 3, times: ['00:00', '08:00'] });
      clock = ist('2026-12-12', '23:59');
      expect(await allDoses()).toHaveLength(0);
      clock = ist('2026-12-13', '00:00');
      const d = await allDoses();
      expect(d.map((x) => `${x.scheduledDate} ${x.scheduledTime} ${x.status}`)).toEqual(['2026-12-13 00:00 DUE_NOW', '2026-12-13 08:00 UPCOMING']);
      // The same instant is still the 12th in a zone behind India, and those two doses fall on that day there.
      const west = await as(a).get('/today?timeZone=America/New_York');
      expect(west.body.data.date).toBe('2026-12-12');
      expect(west.body.data.hero.total).toBe(2);
    });

    it('the next dose skips the quiet days', async () => {
      const c = await create(three);
      at('2026-12-10', '21:00');
      const got = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(got.nextDose).toMatchObject({ scheduledDate: '2026-12-13', scheduledTime: '08:00' });
    });

    it('an edit with the same N keeps the cadence; a different N counts from today', async () => {
      const c = await create({ intervalDays: 3, times: ['08:00'] });
      at('2026-12-11', '09:00');
      const same = await as(a).put(`/courses/${c.id}/schedule`, { intervalDays: 3, times: ['09:00'] });
      expect(same.body.data.schedule).toMatchObject({ version: 2, startDate: '2026-12-10', intervalDays: 3 });
      expect(same.body.data.nextDose).toMatchObject({ scheduledDate: '2026-12-13', scheduledTime: '09:00' });
      const other = await as(a).put(`/courses/${c.id}/schedule`, { intervalDays: 2, times: ['09:00'] });
      expect(other.body.data.schedule).toMatchObject({ version: 3, startDate: '2026-12-11', intervalDays: 2 });
      expect(other.body.data.nextDose).toMatchObject({ scheduledDate: '2026-12-13' });
    });

    it('respects the end date, and pause and resume keep the cadence', async () => {
      const c = await create({ intervalDays: 3, times: ['08:00'], endDate: '2026-12-13' });
      at('2026-12-16', '06:00');
      expect(await allDoses()).toHaveLength(0);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('COMPLETED');
      at('2026-12-10', '07:00');
      const d = await create({ intervalDays: 3, times: ['08:00'] });
      await as(a).post(`/courses/${d.id}/pause`);
      const back = await as(a).post(`/courses/${d.id}/resume`);
      expect(back.body.data.schedule).toMatchObject({ intervalDays: 3, startDate: '2026-12-10', version: 2 });
    });

    it('needs times, has no weekdays, is 2 to 30, and cannot be as-needed', async () => {
      const bad: Array<Record<string, unknown>> = [
        { intervalDays: 3 },
        { intervalDays: 3, times: [] },
        { intervalDays: 3, times: ['08:00'], days: [1] },
        { intervalDays: 1, times: ['08:00'] },
        { intervalDays: 31, times: ['08:00'] },
        { intervalDays: 2.5, times: ['08:00'] },
        { asNeeded: true, intervalDays: 3 },
      ];
      for (const schedule of bad) {
        const res = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule });
        expect(res.status, JSON.stringify(schedule)).toBe(400);
      }
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('the database holds the same line on interval columns', async () => {
      const c = await create(three);
      const bad = (data: Record<string, unknown>) =>
        expect(sys(() => prisma().scheduleVersion.create({ data: { courseId: c.id, patientProfileId: a.patientProfileId, version: 9, timesOfDay: ['08:00'], daysOfWeek: [], startDate: new Date('2026-12-10'), ...data } as never }))).rejects.toThrow();
      await bad({ intervalDays: 1 });
      await bad({ intervalDays: 3, asNeeded: true, timesOfDay: [] });
      await bad({ intervalHours: 6 });
    });
  });

  describe('M03 additional details and M01 recorded range (ui-needs, Phase 6 T2)', () => {
    const extras = { takenFor: 'Allergy', route: 'Oral', systemOfMedicine: 'Ayurveda', suggestedBy: 'PHARMACIST' };
    const sched = { times: ['08:00'] };
    const rec = (when: Record<string, unknown>) => as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', when });

    it('POST /courses accepts and returns purpose, route, system of medicine and suggested by; missing stay null', async () => {
      const res = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...extras, schedule: sched });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data).toMatchObject({ ...extras, normalizedMedicineName: null, recordedRange: null });
      const got = (await as(a).get(`/courses/${res.body.data.id}`)).body.data;
      expect(got).toMatchObject(extras);
      const bare = (await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed B', schedule: sched })).body.data;
      expect(bare).toMatchObject({ takenFor: null, route: null, systemOfMedicine: null, suggestedBy: null });
      const list = (await as(a).get('/courses?tab=scheduled')).body.data.courses;
      expect(list.find((c: { id: string }) => c.id === res.body.data.id)).toMatchObject(extras);
      // A blank value is "not given"; a bad suggestedBy or an unknown key is refused.
      const blank = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed C', takenFor: '  ', schedule: sched });
      expect(blank.body.data.takenFor).toBeNull();
      expect((await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed D', suggestedBy: 'NEIGHBOUR', schedule: sched })).status).toBe(400);
      expect((await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed D', takenFor: 'x'.repeat(201), schedule: sched })).status).toBe(400);
    });

    it('creating a course makes no reminder and no audit row carries the typed words', async () => {
      await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...extras, schedule: sched });
      const rows = await sys(() => prisma().auditEvent.findMany());
      expect(JSON.stringify(rows)).not.toContain('Ayurveda');
      expect(JSON.stringify(rows)).not.toContain('Allergy');
    });

    it('POST /courses/:id/new-course accepts the extras, and carries the earlier ones over unless changed or cleared', async () => {
      const first = (await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...extras, schedule: sched })).body.data;
      await as(a).post(`/courses/${first.id}/stop`, {});
      const carried = await as(a).post(`/courses/${first.id}/new-course`, { schedule: sched });
      expect(carried.status, JSON.stringify(carried.body)).toBe(201);
      expect(carried.body.data).toMatchObject(extras);
      await as(a).post(`/courses/${carried.body.data.id}/stop`, {});
      const changed = await as(a).post(`/courses/${carried.body.data.id}/new-course`, { schedule: sched, takenFor: 'Cold', route: null, suggestedBy: 'DOCTOR' });
      expect(changed.body.data).toMatchObject({ takenFor: 'Cold', route: null, suggestedBy: 'DOCTOR', systemOfMedicine: 'Ayurveda' });
    });

    it("another patient's course is still 404 on new-course with extras", async () => {
      const first = (await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: sched })).body.data;
      const r = await as(b).post(`/courses/${first.id}/new-course`, { schedule: sched, takenFor: 'x' });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
    });

    it('a recorded medicine carries recordedRange: months for a period, days otherwise, approximate kept', async () => {
      const period = (await rec({ type: 'period', fromMonth: '2025-01', toMonth: '2025-03', approximate: true })).body.data;
      expect(period.recordedRange).toEqual({ from: '2025-01', to: '2025-03', approximate: true });
      const exactPeriod = (await rec({ type: 'period', fromMonth: '2025-01', toMonth: '2025-03' })).body.data;
      expect(exactPeriod.recordedRange).toEqual({ from: '2025-01', to: '2025-03', approximate: false });
      const days = (await rec({ type: 'few_days', from: '2026-12-01', to: '2026-12-03', timesPerDay: 2 })).body.data;
      expect(days.recordedRange).toEqual({ from: '2026-12-01', to: '2026-12-03', approximate: false });
      const once = (await rec({ type: 'once', date: '2026-12-09', time: '22:30' })).body.data;
      expect(once.recordedRange).toEqual({ from: '2026-12-09', to: '2026-12-09', approximate: false });
      const approx = (await rec({ type: 'once', approximate: { label: 'yesterday' } })).body.data;
      expect(approx.recordedRange).toEqual({ from: '2026-12-09', to: '2026-12-09', approximate: true });
      const list = (await as(a).get('/courses?tab=history')).body.data.courses;
      expect(list.find((c: { id: string }) => c.id === period.id).recordedRange).toEqual({ from: '2025-01', to: '2025-03', approximate: true });
      const scheduled = (await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed Z', schedule: sched })).body.data;
      expect(scheduled.recordedRange).toBeNull();
    });
  });

  describe('M04 Record a Medicine Taken', () => {
    const rec = (over: Record<string, unknown> = {}, p: TestPatient = a) => as(p).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...over });
    const history = async (id: string) => (await as(a).get(`/courses/${id}`)).body.data;

    async function expectNothingScheduled() {
      expect(await sys(() => prisma().scheduleVersion.count())).toBe(0);
      const t = await today();
      expect(t.hero).toMatchObject({ total: 0, taken: 0, needsConfirming: 0, dueNow: 0, nextDose: null });
      expect(t.groups).toEqual([]);
      expect(t.compact).toEqual([]);
    }

    it('Once, with a date and time: one exact entry, no schedule, nothing on Today (AT-M04-01)', async () => {
      const res = await rec({ strength: '10 mg', takenFor: 'Sneezing', suggestedBy: 'MYSELF', when: { type: 'once', date: '2026-12-09', time: '22:30' } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const c = res.body.data;
      expect(c).toMatchObject({ source: 'RECORDED', status: 'COMPLETED', schedule: null, nextDose: null, whenNeeded: false, strength: '10 mg', takenFor: 'Sneezing', suggestedBy: 'MYSELF', normalizedMedicineName: null, takenCount: 1, scheduleVersions: [] });
      expect(c.history).toHaveLength(1);
      expect(c.history[0]).toMatchObject({ status: 'taken', precision: 'exact', approximate: false, scheduledDate: null, actualAt: ist('2026-12-09', '22:30').toISOString() });
      await expectNothingScheduled();
      const list = (await as(a).get('/courses?tab=history')).body.data;
      expect(list.counts).toEqual({ scheduled: 0, paused: 0, history: 1 });
      expect(list.courses[0]).toMatchObject({ id: c.id, historySection: 'taken', source: 'RECORDED' });
      expect((await as(a).get('/courses?tab=scheduled')).body.data.counts.scheduled).toBe(0);
    });

    it('refuses a date or time in the future (AT-M04-02), in every form', async () => {
      const future: Array<Record<string, unknown>> = [
        { type: 'once', date: '2026-12-11', time: '08:00' },
        { type: 'once', date: '2026-12-10', time: '07:30' },
        { type: 'few_days', from: '2026-12-09', to: '2026-12-11', timesPerDay: 1 },
        { type: 'period', fromMonth: '2026-11', toMonth: '2027-01' },
        { type: 'period', fromMonth: '2027-01', toMonth: '2027-02' },
        { type: 'once', approximate: { label: 'earlier', month: '2027-01' } },
      ];
      for (const when of future) expect((await rec({ when })).status, JSON.stringify(when)).toBe(400);
      expect(await sys(() => prisma().course.count())).toBe(0);
      expect(await sys(() => prisma().intakeEntry.count())).toBe(0);
    });

    it('approximate dates stay approximate: labelled, a range, never an exact time (AT-M04-03)', async () => {
      const cases: Array<[Record<string, unknown>, string, string]> = [
        [{ label: 'today' }, '2026-12-10', '2026-12-10'],
        [{ label: 'yesterday' }, '2026-12-09', '2026-12-09'],
        [{ label: 'this_week' }, '2026-12-04', '2026-12-10'],
        [{ label: 'about_2_weeks_ago' }, '2026-11-23', '2026-11-29'],
        [{ label: 'this_month' }, '2026-12-01', '2026-12-10'],
        [{ label: 'earlier', month: '2026-03' }, '2026-03-01', '2026-03-31'],
        [{ label: 'earlier', month: '2026-12' }, '2026-12-01', '2026-12-10'],
      ];
      for (const [approximate, from, to] of cases) {
        const res = await rec({ when: { type: 'once', approximate } });
        expect(res.status, JSON.stringify(approximate)).toBe(201);
        expect(res.body.data.history).toHaveLength(1);
        expect(res.body.data.history[0], JSON.stringify(approximate)).toMatchObject({ precision: 'approximate', approximate: true, approxLabel: approximate.label, actualAt: null, scheduledDate: null, rangeFrom: from, rangeTo: to });
      }
      const rows = await sys(() => prisma().intakeEntry.findMany());
      expect(rows).toHaveLength(cases.length);
      expect(rows.every((r) => r.actualAt === null && r.approximate && r.precision === 'approximate')).toBe(true);
      await expectNothingScheduled();
    });

    it('A few days, 9 to 11 Dec, 1 a day: 3 taken entries; 2 a day: 6; each day, no times invented (AT-M04-04)', async () => {
      const one = await rec({ when: { type: 'few_days', from: '2026-12-08', to: '2026-12-10', timesPerDay: 1 } });
      expect(one.status, JSON.stringify(one.body)).toBe(201);
      expect(one.body.data.history).toHaveLength(3);
      expect(one.body.data.takenCount).toBe(3);
      expect(one.body.data.history.map((h: any) => h.rangeFrom).sort()).toEqual(['2026-12-08', '2026-12-09', '2026-12-10']);
      expect(one.body.data.history.every((h: any) => h.precision === 'day' && h.actualAt === null && h.status === 'taken' && h.rangeFrom === h.rangeTo)).toBe(true);
      const two = await rec({ when: { type: 'few_days', from: '2026-12-08', to: '2026-12-10', timesPerDay: 2 } });
      expect(two.body.data.history).toHaveLength(6);
      expect((await as(a).get(`/courses/${two.body.data.id}/intakes`)).body.data.entries).toHaveLength(6);
      await expectNothingScheduled();
    });

    it('A few days is capped, and from after to, 0 or 5 a day are refused', async () => {
      const bad = [
        { type: 'few_days', from: '2026-12-10', to: '2026-12-08', timesPerDay: 1 },
        { type: 'few_days', from: '2026-12-08', to: '2026-12-09', timesPerDay: 0 },
        { type: 'few_days', from: '2026-12-08', to: '2026-12-09', timesPerDay: 5 },
        { type: 'few_days', from: '2026-10-01', to: '2026-12-09', timesPerDay: 1 },
      ];
      for (const when of bad) expect((await rec({ when })).status, JSON.stringify(when)).toBe(400);
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('A longer period, Jan to Jun 2025: one period entry, not doses (AT-M04-05)', async () => {
      const res = await rec({ when: { type: 'period', fromMonth: '2025-01', toMonth: '2025-06', approximate: true } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.history).toHaveLength(1);
      expect(res.body.data.history[0]).toMatchObject({ precision: 'period', approximate: true, rangeFrom: '2025-01-01', rangeTo: '2025-06-30', actualAt: null, status: 'taken' });
      const exact = await rec({ when: { type: 'period', fromMonth: '2025-01', toMonth: '2026-12' } });
      expect(exact.body.data.history[0]).toMatchObject({ approximate: false, rangeTo: '2026-12-10' });
      await expectNothingScheduled();
    });

    it('the same medicine recorded twice is two separate entries and two records, never merged', async () => {
      const first = await rec({ when: { type: 'once', date: '2026-12-08', time: '09:00' } });
      const second = await rec({ when: { type: 'once', date: '2026-12-09', time: '21:00' } });
      expect(first.body.data.id).not.toBe(second.body.data.id);
      expect(await sys(() => prisma().course.count())).toBe(2);
      expect(await sys(() => prisma().intakeEntry.count())).toBe(2);
    });

    it('stores what the person wrote: strength as written, supplement kind, optional fields', async () => {
      const res = await rec({ kind: 'supplement', nameAsWritten: '  Testsupp B  ', strength: '1000 IU / 0.5 mL', form: 'Drops', amountPerDose: '5 mL', route: 'By mouth', systemOfMedicine: 'Ayurveda', notes: 'Private note', when: { type: 'once', approximate: { label: 'yesterday' } } });
      expect(res.body.data).toMatchObject({ kind: 'supplement', nameAsWritten: 'Testsupp B', strength: '1000 IU / 0.5 mL', form: 'Drops', amountPerDose: '5 mL', route: 'By mouth', systemOfMedicine: 'Ayurveda', notes: 'Private note', normalizedMedicineName: null, suggestedBy: null, takenFor: null });
    });

    it('a recorded medicine has no schedule to change, pause, stop or extend', async () => {
      const c = (await rec({ when: { type: 'once', date: '2026-12-09', time: '22:30' } })).body.data;
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['08:00'] })).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/pause`)).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/resume`)).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/stop`)).status).toBe(409);
      const ext = await as(a).post(`/courses/${c.id}/extend`, { endDate: '2026-12-31' });
      expect(ext.status).toBe(409);
      expect(ext.body.error.code).toBe('COURSE_NOT_SCHEDULED');
      expect(await sys(() => prisma().scheduleVersion.count())).toBe(0);
    });

    it('can still schedule it later as a new course; the record stays', async () => {
      const c = (await rec({ when: { type: 'period', fromMonth: '2026-01', toMonth: '2026-06' } })).body.data;
      const next = await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['08:00'] } });
      expect(next.status).toBe(201);
      expect(next.body.data).toMatchObject({ status: 'ACTIVE', previousCourseId: c.id, source: 'ADDED_BY_YOU' });
      expect((await as(a).get(`/courses/${c.id}`)).status).toBe(200);
    });

    it('Record Another Dose: an exact dose can be added to a recorded medicine; an approximate entry becomes exact only with an explicit time', async () => {
      const c = (await rec({ when: { type: 'once', approximate: { label: 'this_week' } } })).body.data;
      const added = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', actualAt: ist('2026-12-10', '06:00').toISOString() });
      expect(added.status).toBe(201);
      const entry = c.history[0];
      expect((await as(a).patch(`/intakes/${entry.id}`, { skipReason: 'OTHER' })).status).toBe(400);
      expect((await as(a).patch(`/intakes/${entry.id}`, { status: 'skipped' })).status).toBe(400);
      expect((await as(a).patch(`/intakes/${entry.id}`, { status: 'taken' })).status).toBe(400);
      expect((await as(a).patch(`/intakes/${entry.id}`, { actualAt: ist('2026-12-11', '06:00').toISOString() })).status).toBe(400);
      const fixed = await as(a).patch(`/intakes/${entry.id}`, { actualAt: ist('2026-12-07', '21:15').toISOString() });
      expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
      expect(fixed.body.data.entry).toMatchObject({ precision: 'exact', approximate: false, approxLabel: null, rangeFrom: null, rangeTo: null, actualAt: ist('2026-12-07', '21:15').toISOString() });
    });

    it('deleting every dose removes the medicine from History; deleting one dose keeps the rest (M04 section 6)', async () => {
      const c = (await rec({ when: { type: 'few_days', from: '2026-12-08', to: '2026-12-09', timesPerDay: 1 } })).body.data;
      const [e1, e2] = c.history;
      expect((await as(a).del(`/intakes/${e1.id}`)).status).toBe(200);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.history).toHaveLength(1);
      expect((await as(a).del(`/intakes/${e2.id}`)).status).toBe(200);
      expect((await as(a).get(`/courses/${c.id}`)).status).toBe(404);
      expect(await sys(() => prisma().course.count())).toBe(0);
      const kinds = (await sys(() => prisma().auditEvent.findMany({ where: { userId: a.userId } }))).map((e) => e.action);
      expect(kinds).toEqual(expect.arrayContaining(['MEDICINE_RECORDED', 'INTAKE_DELETED', 'COURSE_DELETED']));
    });

    it('rules 3, 4 and 8: unknown keys are 400, another patient gets 404, and the audit row holds only ids', async () => {
      for (const extra of [{ patientProfileId: b.patientProfileId }, { source: 'PRESCRIBED' }, { status: 'ACTIVE' }, { schedule: { times: ['08:00'] } }]) {
        expect((await rec({ when: { type: 'once', approximate: { label: 'today' } }, ...extra })).status, JSON.stringify(extra)).toBe(400);
      }
      expect((await rec({ when: { type: 'once', approximate: { label: 'today' }, extra: 1 } })).status).toBe(400);
      const c = (await rec({ nameAsWritten: 'Testmed Secret', takenFor: 'Private reason', when: { type: 'once', approximate: { label: 'today' } } })).body.data;
      expect((await as(b).get(`/courses/${c.id}`)).status).toBe(404);
      expect((await as(b).patch(`/intakes/${c.history[0].id}`, { actualAt: ist('2026-12-10', '06:00').toISOString() })).status).toBe(404);
      expect((await as(b).del(`/intakes/${c.history[0].id}`)).status).toBe(404);
      expect((await as(b).get('/courses?tab=history')).body.data.courses).toEqual([]);
      const rows = await sys(() => prisma().auditEvent.findMany({ where: { userId: a.userId } }));
      expect(JSON.stringify(rows)).not.toMatch(/Secret|Private reason/);
      expect(rows.map((r) => `${r.action}:${r.resourceType}`)).toContain('MEDICINE_RECORDED:COURSE');
    });

    it('refuses bad input: no kind or name, no when, mixed when forms, bad month and date', async () => {
      const when = { type: 'once', approximate: { label: 'today' } };
      const bad: Array<Record<string, unknown>> = [
        { kind: undefined, when },
        { nameAsWritten: '  ', when },
        { when: undefined },
        { when: { type: 'once' } },
        { when: { type: 'once', date: '2026-12-09' } },
        { when: { type: 'once', time: '08:00' } },
        { when: { type: 'once', date: '2026-12-09', time: '08:00', approximate: { label: 'today' } } },
        { when: { type: 'once', approximate: { label: 'earlier' } } },
        { when: { type: 'once', approximate: { label: 'today', month: '2026-03' } } },
        { when: { type: 'once', approximate: { label: 'someday' } } },
        { when: { type: 'once', date: '2026-02-30', time: '08:00' } },
        { when: { type: 'period', fromMonth: '2026-06', toMonth: '2026-01' } },
        { when: { type: 'period', fromMonth: '2026-13', toMonth: '2026-14' } },
        { when: { type: 'forever' } },
        { when, suggestedBy: 'STRANGER' },
        { when, timeZone: 'Mars/Base' },
      ];
      for (const over of bad) expect((await rec(over)).status, JSON.stringify(over)).toBe(400);
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('uses the time zone given: yesterday in New York is a different date from yesterday in India', async () => {
      at('2026-12-10', '01:00');
      const res = await rec({ timeZone: 'America/New_York', when: { type: 'once', approximate: { label: 'yesterday' } } });
      expect(res.body.data.history[0]).toMatchObject({ rangeFrom: '2026-12-08', rangeTo: '2026-12-08' });
      const india = await rec({ when: { type: 'once', approximate: { label: 'yesterday' } } });
      expect(india.body.data.history[0]).toMatchObject({ rangeFrom: '2026-12-09' });
    });

    it('the database holds the line: a taken entry without an exact time has a range, an exact one has a time', async () => {
      const c = (await rec({ when: { type: 'once', approximate: { label: 'today' } } })).body.data;
      const base = { courseId: c.id, patientProfileId: a.patientProfileId, status: 'taken', occurredAt: new Date() };
      const bad = (data: Record<string, unknown>) => expect(sys(() => prisma().intakeEntry.create({ data: { ...base, ...data } as never }))).rejects.toThrow();
      await bad({ precision: 'approximate', approximate: true });
      await bad({ precision: 'approximate', approximate: false, rangeFrom: new Date('2026-12-09'), rangeTo: new Date('2026-12-10') });
      await bad({ precision: 'day', rangeFrom: new Date('2026-12-09'), rangeTo: new Date('2026-12-09'), actualAt: new Date() });
      await bad({ precision: 'exact', actualAt: new Date(), rangeFrom: new Date('2026-12-09'), rangeTo: new Date('2026-12-09') });
      await bad({ precision: 'period', rangeFrom: new Date('2026-12-10'), rangeTo: new Date('2026-12-09') });
      await bad({ precision: 'guess' });
      await bad({ status: 'missed', precision: 'day', rangeFrom: new Date('2026-12-09'), rangeTo: new Date('2026-12-09') });
    });
  });
});
