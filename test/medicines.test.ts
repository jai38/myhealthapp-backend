import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createConfirmedPrescription } from './support/legacy-prescription.js';
import { createPatient, sys, useDb, asPatient, type TestPatient } from './support/db.js';

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);

/** Phase 6 T1: the medicine engine over HTTP, with a clock the test moves. Synthetic medicines only. */
describe('Plan v2 Phase 6 T1: medicine engine', () => {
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

  async function create(p: TestPatient, over: Record<string, unknown> = {}, schedule: Record<string, unknown> = { times: ['08:00', '20:00'] }) {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule, ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  }
  const today = async (p: TestPatient = a, zone = KOLKATA) => (await as(p).get(`/today?timeZone=${zone}`)).body.data;
  const doses = async (p: TestPatient = a) => (await today(p)).groups.flatMap((g: any) => g.doses) as any[];
  const statuses = async (p: TestPatient = a) => (await doses(p)).map((d) => `${d.scheduledTime} ${d.status}`);
  const prisma = () => getPrismaClient();
  const countEntries = () => sys(() => prisma().intakeEntry.count());

  describe('B1 and D5: nothing invents times or length', () => {
    it('stores exactly the times given, no end date, and no default amount', async () => {
      const c = await create(a, {}, { times: ['20:00', '08:00', '08:00'] });
      expect(c.schedule).toMatchObject({ version: 1, asNeeded: false, times: ['08:00', '20:00'], days: [], endDate: null, startDate: '2026-12-10', timeZone: KOLKATA });
      expect(c.amountPerDose).toBeNull();
      expect(c.strength).toBeNull();
      expect(c.source).toBe('ADDED_BY_YOU');
    });

    it('refuses a course with no times that is not marked as needed, and with no schedule at all', async () => {
      for (const schedule of [{}, { times: [] }, { asNeeded: false }, { days: [1, 2] }, undefined]) {
        const res = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...(schedule === undefined ? {} : { schedule }) });
        expect(res.status, JSON.stringify(schedule)).toBe(400);
      }
      expect(await sys(() => prisma().course.count())).toBe(0);
      expect(await sys(() => prisma().scheduleVersion.count())).toBe(0);
    });

    it('refuses an invented-looking schedule: bad times, an end before the start, as-needed with times', async () => {
      const bad = [{ times: ['25:00'] }, { times: ['8am'] }, { times: ['08:00'], startDate: '2026-12-10', endDate: '2026-12-09' }, { asNeeded: true, times: ['08:00'] }, { times: ['08:00'], timeZone: 'Mars/Base' }, { times: ['08:00'], days: [0] }];
      for (const schedule of bad) expect((await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule })).status, JSON.stringify(schedule)).toBe(400);
    });

    it('keeps the name as typed and never fills the normalized name (rule 12)', async () => {
      const c = await create(a, { nameAsWritten: '  Tab Testmed-A 500mg  ', strength: '500 mg', amountPerDose: '1 tablet' });
      expect(c.nameAsWritten).toBe('Tab Testmed-A 500mg');
      expect(c.normalizedMedicineName).toBeNull();
      expect(c.strength).toBe('500 mg');
      expect(c.amountPerDose).toBe('1 tablet');
      const edited = await as(a).patch(`/courses/${c.id}`, { nameAsWritten: 'Testmed Alpha', strength: '250 mg' });
      expect(edited.body.data.normalizedMedicineName).toBeNull();
    });

    it('a saved historical prescription creates no course, no schedule and no dose (rules 10, 11)', async () => {
      const doc = await sys(() =>
        prisma().document.create({
          data: { patientProfileId: a.patientProfileId, storageKey: `documents/${a.patientProfileId}/${crypto.randomUUID()}`, originalFilename: 'rx.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, sha256Checksum: 'x'.repeat(64), status: 'CONFIRMED' },
        }),
      );
      await asPatient(a, () =>
        createConfirmedPrescription({
          patientProfileId: a.patientProfileId,
          documentId: doc.id,
          prescription: { prescriptionDate: '2026-10-12', dateIsUncertain: false, doctorName: 'Dr Test', clinicHospitalName: 'Test Clinic', diagnosis: 'Test', confirmedByUserId: a.userId },
          items: [{ nameAsWritten: 'Testmed A 500 mg', strength: '500 mg', dosageForm: 'TABLET', frequencyText: 'twice a day', durationText: '7 days', route: 'ORAL', isActiveMedication: false }],
          timelineEvent: { eventDate: '2026-10-12', title: 'Prescription', summary: 'Testmed A' },
        }),
      );
      expect((await as(a).get('/courses?tab=scheduled')).body.data.counts).toEqual({ scheduled: 0, paused: 0, history: 0 });
      expect((await today()).hero).toMatchObject({ total: 0, taken: 0, needsConfirming: 0, nextDose: null, allDone: false });
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('INACTIVE exists in the model but nothing in this phase makes one', async () => {
      await create(a);
      await as(a).post(`/courses/${(await as(a).get('/courses')).body.data.courses[0].id}/pause`);
      expect(await sys(() => prisma().course.count({ where: { status: 'INACTIVE' } }))).toBe(0);
    });
  });

  describe('dose statuses on Today (D2, D11)', () => {
    it('Upcoming, then Due now for 2 hours from the time, then Not confirmed (rule 15)', async () => {
      await create(a);
      at('2026-12-10', '07:00');
      expect(await statuses()).toEqual(['08:00 UPCOMING', '20:00 UPCOMING']);
      at('2026-12-10', '08:00');
      expect(await statuses()).toEqual(['08:00 DUE_NOW', '20:00 UPCOMING']);
      at('2026-12-10', '09:59');
      expect(await statuses()).toEqual(['08:00 DUE_NOW', '20:00 UPCOMING']);
      at('2026-12-10', '10:00');
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '20:00 UPCOMING']);
      const hero = (await today()).hero;
      expect(hero).toMatchObject({ taken: 0, total: 2, needsConfirming: 1, dueNow: 0, allDone: false });
      expect(hero.nextDose).toMatchObject({ nameAsWritten: 'Testmed A 500 mg', displayTime: '20:00' });
    });

    it('Due now ends at the same medicine\'s next dose when that is sooner than 2 hours', async () => {
      await create(a, {}, { times: ['08:00', '09:00'] });
      at('2026-12-10', '08:59');
      expect(await statuses()).toEqual(['08:00 DUE_NOW', '09:00 UPCOMING']);
      at('2026-12-10', '09:00');
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '09:00 DUE_NOW']);
      at('2026-12-10', '10:59');
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '09:00 DUE_NOW']);
      at('2026-12-10', '11:00');
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '09:00 NOT_CONFIRMED']);
    });

    it('Due now is cut short by the same medicine\'s next dose even when that is on the next day', async () => {
      await create(a, {}, { times: ['00:30', '23:30'] });
      at('2026-12-10', '23:30');
      const late = (await doses()).find((d) => d.scheduledTime === '23:30');
      expect(late.status).toBe('DUE_NOW');
      // 00:30 the next morning is only one hour later, so the window is one hour, not two.
      expect(late.dueUntil).toBe(ist('2026-12-11', '00:30').toISOString());
      at('2026-12-11', '00:30');
      const day = await doses();
      expect(day.map((d) => `${d.scheduledDate} ${d.scheduledTime} ${d.status}`)).toEqual(['2026-12-11 00:30 DUE_NOW', '2026-12-11 23:30 UPCOMING']);
    });

    it('groups doses by the patient\'s morning, afternoon and evening and hides empty groups', async () => {
      await create(a, {}, { times: ['08:00', '13:00', '21:00'] });
      expect((await today()).groups.map((g: any) => g.group)).toEqual(['morning', 'afternoon', 'evening']);
      await create(a, { nameAsWritten: 'Testmed Night' }, { times: ['21:30'] });
      const second = await as(a).post('/courses', { kind: 'supplement', nameAsWritten: 'Testmed Vit', schedule: { times: ['07:30'] } });
      expect(second.status).toBe(201);
      const groups = (await today()).groups;
      expect(groups.map((g: any) => `${g.group}:${g.doses.length}`)).toEqual(['morning:2', 'afternoon:1', 'evening:2']);
      // Supplements are marked, so Today can tag them.
      expect(groups[0].doses.find((d: any) => d.nameAsWritten === 'Testmed Vit').kind).toBe('supplement');
    });

    it('All done for today only when no dose is pending, and a Not confirmed dose keeps it from being done', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      at('2026-12-10', '08:30');
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect((await today()).hero).toMatchObject({ taken: 1, total: 1, allDone: true });
      const d = await create(a, { nameAsWritten: 'Testmed B' }, { times: ['06:00'] });
      expect(d.id).toBeTruthy();
      expect((await today()).hero).toMatchObject({ taken: 1, total: 2, needsConfirming: 1, allDone: false });
    });

    it('paused, stopped, completed, as-needed and not-yet-started courses produce no doses', async () => {
      const paused = await create(a, { nameAsWritten: 'Testmed P' });
      const stopped = await create(a, { nameAsWritten: 'Testmed S' });
      const done = await create(a, { nameAsWritten: 'Testmed C' });
      await create(a, { nameAsWritten: 'Testmed N' }, { asNeeded: true });
      await create(a, { nameAsWritten: 'Testmed F' }, { times: ['09:00'], startDate: '2026-12-20' });
      expect((await doses()).length).toBe(6);
      await as(a).post(`/courses/${paused.id}/pause`);
      await as(a).post(`/courses/${stopped.id}/stop`, { reason: 'Test reason' });
      await as(a).post(`/courses/${done.id}/complete`);
      expect(await doses()).toEqual([]);
    });
  });

  describe('time zones: day boundaries (D3)', () => {
    it('Today is the Kolkata day, not the UTC day, across Kolkata midnight', async () => {
      await create(a, {}, { times: ['08:00', '20:00'], startDate: '2026-12-10' });
      // 18:29 UTC on 10 Dec is 23:59 in Kolkata: still the 10th.
      clock = new Date('2026-12-10T18:29:00Z');
      let t = await today();
      expect(t.date).toBe('2026-12-10');
      expect(t.groups.flatMap((g: any) => g.doses).map((d: any) => `${d.scheduledDate} ${d.scheduledTime} ${d.status}`)).toEqual(['2026-12-10 08:00 NOT_CONFIRMED', '2026-12-10 20:00 NOT_CONFIRMED']);
      // One minute later it is 00:00 on the 11th in Kolkata (UTC is still the 10th).
      clock = new Date('2026-12-10T18:30:00Z');
      t = await today();
      expect(t.date).toBe('2026-12-11');
      expect(t.groups.flatMap((g: any) => g.doses).map((d: any) => `${d.scheduledDate} ${d.scheduledTime} ${d.status}`)).toEqual(['2026-12-11 08:00 UPCOMING', '2026-12-11 20:00 UPCOMING']);
      // Asked in UTC at the same instant, the day is the 10th and holds the Kolkata doses that fall in it.
      const utc = await today(a, 'UTC');
      expect(utc.date).toBe('2026-12-10');
      expect(utc.groups.flatMap((g: any) => g.doses).map((d: any) => d.scheduledDate)).toEqual(['2026-12-10', '2026-12-10']);
    });

    it('a course scheduled in another zone keeps its wall-clock times', async () => {
      const c = await create(a, {}, { times: ['08:00'], timeZone: 'America/New_York', startDate: '2026-12-10' });
      expect(c.schedule.timeZone).toBe('America/New_York');
      clock = new Date('2026-12-10T13:00:00Z'); // 08:00 in New York
      const t = await as(a).get('/today?timeZone=America/New_York');
      expect(t.body.data.groups[0].doses[0]).toMatchObject({ scheduledTime: '08:00', displayTime: '08:00', status: 'DUE_NOW', scheduledAt: '2026-12-10T13:00:00.000Z' });
    });

    it('refuses an unknown zone and an unknown query key', async () => {
      expect((await as(a).get('/today?timeZone=Mars/Base')).status).toBe(400);
      expect((await as(a).get(`/today?patientProfileId=${b.patientProfileId}`)).status).toBe(400);
    });
  });

  describe('rule 14: only an explicit action marks a dose Taken', () => {
    it('nothing in the system, however much time passes, writes an entry', async () => {
      const c = await create(a);
      await as(a).post(`/courses/${c.id}/pause`);
      await as(a).post(`/courses/${c.id}/resume`);
      for (const t of ['08:00', '08:30', '10:00', '20:00', '23:59']) {
        at('2026-12-10', t);
        await today();
        await as(a).get('/courses?tab=scheduled');
        await as(a).get(`/courses/${c.id}`);
      }
      at('2026-12-15', '09:00');
      await today();
      expect(await countEntries()).toBe(0);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.history).toEqual([]);
      expect((await statuses()).some((s) => s.includes('TAKEN'))).toBe(false);
    });

    it('a dose becomes Taken only through an intake create, with the time of that action', async () => {
      const c = await create(a);
      at('2026-12-10', '08:20');
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect(res.status).toBe(201);
      expect(res.body.data.entry).toMatchObject({ status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00', actualAt: clock.toISOString(), skipReason: null });
      expect(res.body.data.dose).toMatchObject({ status: 'TAKEN', entry: { status: 'taken' } });
      expect(await statuses()).toEqual(['08:00 TAKEN', '20:00 UPCOMING']);
      expect((await today()).hero).toMatchObject({ taken: 1, total: 2 });
      expect(await countEntries()).toBe(1);
    });

    it('editing a different thing about a course never marks anything', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      await as(a).patch(`/courses/${c.id}`, { notes: 'with food' });
      await as(a).put(`/courses/${c.id}/schedule`, { times: ['08:00', '21:00'] });
      expect(await countEntries()).toBe(0);
    });
  });

  describe('Taken at a time, Skipped, Missed (S07)', () => {
    it('Taken at an earlier time the person chose; never in the future', async () => {
      const c = await create(a);
      at('2026-12-10', '09:30');
      const slot = { scheduledDate: '2026-12-10', scheduledTime: '08:00' };
      const future = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', ...slot, actualAt: new Date(clock.getTime() + 3600_000).toISOString() });
      expect(future.status).toBe(400);
      expect(future.body.error.fields[0].path).toBe('actualAt');
      expect(await countEntries()).toBe(0);
      const earlier = ist('2026-12-10', '08:15');
      const ok = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', ...slot, actualAt: earlier.toISOString() });
      expect(ok.status).toBe(201);
      expect(ok.body.data.entry.actualAt).toBe(earlier.toISOString());
    });

    it('a time a little ahead of the server clock (phone drift) counts as now', async () => {
      const c = await create(a);
      at('2026-12-10', '08:10');
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00', actualAt: new Date(clock.getTime() + 60_000).toISOString() });
      expect(res.status).toBe(201);
      expect(res.body.data.entry.actualAt).toBe(clock.toISOString());
    });

    it('Skipped with a reason, Missed only after it is due, and only by the person', async () => {
      const c = await create(a);
      at('2026-12-10', '10:30');
      const skipped = await as(a).post(`/courses/${c.id}/intakes`, { status: 'skipped', scheduledDate: '2026-12-10', scheduledTime: '08:00', skipReason: 'FELT_UNWELL' });
      expect(skipped.status).toBe(201);
      expect(skipped.body.data.entry).toMatchObject({ status: 'skipped', skipReason: 'FELT_UNWELL', actualAt: null });
      expect(skipped.body.data.dose.status).toBe('SKIPPED');
      // 20:00 is not due yet.
      const early = await as(a).post(`/courses/${c.id}/intakes`, { status: 'missed', scheduledDate: '2026-12-10', scheduledTime: '20:00' });
      expect(early.status).toBe(400);
      at('2026-12-10', '20:30');
      const missed = await as(a).post(`/courses/${c.id}/intakes`, { status: 'missed', scheduledDate: '2026-12-10', scheduledTime: '20:00' });
      expect(missed.status).toBe(201);
      expect(missed.body.data.dose.status).toBe('MISSED');
      expect(await statuses()).toEqual(['08:00 SKIPPED', '20:00 MISSED']);
    });

    it('refuses inconsistent entries', async () => {
      const c = await create(a);
      at('2026-12-10', '09:00');
      const post = (body: object) => as(a).post(`/courses/${c.id}/intakes`, body);
      const slot = { scheduledDate: '2026-12-10', scheduledTime: '08:00' };
      expect((await post({ status: 'taken', ...slot, skipReason: 'RAN_OUT' })).status).toBe(400); // reason only when skipped
      expect((await post({ status: 'skipped', ...slot, actualAt: clock.toISOString() })).status).toBe(400); // time only when taken
      expect((await post({ status: 'skipped' })).status).toBe(400); // skip needs a dose
      expect((await post({ status: 'missed' })).status).toBe(400);
      expect((await post({ status: 'taken', scheduledDate: '2026-12-10' })).status).toBe(400); // half a slot
      expect((await post({ status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:05' })).status).toBe(400); // not a real dose
      expect((await post({ status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00' })).status).toBe(400); // tomorrow
      expect((await post({ status: 'skipped', ...slot, skipReason: 'BORED' })).status).toBe(400);
      expect((await post({ status: 'taken', ...slot, patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await post({ status: 'taken', ...slot, actualAt: 'yesterday' })).status).toBe(400);
      expect(await countEntries()).toBe(0);
    });

    it('a dose has at most one record: a double tap gives one 201 and one 409', async () => {
      const c = await create(a);
      at('2026-12-10', '08:10');
      const body = { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' };
      const results = await Promise.all([as(a).post(`/courses/${c.id}/intakes`, body), as(a).post(`/courses/${c.id}/intakes`, body)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.status === 409)!.body.error.code).toBe('INTAKE_EXISTS');
      expect(await countEntries()).toBe(1);
    });

    it('a dose of a course that has no such time cannot be recorded, including after the schedule changed', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      at('2026-12-10', '12:00');
      await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'] });
      // Today's 09:00 belongs to the new version, which starts now (12:00): it is not a dose today.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '09:00' })).status).toBe(400);
      // Today's 08:00 is the old version's dose and still can be.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' })).status).toBe(201);
    });

    it('edits an entry (Taken to Skipped and back) and keeps the rules', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      const made = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      const id = made.body.data.entry.id;
      const skipped = await as(a).patch(`/intakes/${id}`, { status: 'skipped', skipReason: 'RAN_OUT' });
      expect(skipped.body.data.entry).toMatchObject({ status: 'skipped', skipReason: 'RAN_OUT', actualAt: null });
      expect(skipped.body.data.dose.status).toBe('SKIPPED');
      expect((await as(a).patch(`/intakes/${id}`, { actualAt: clock.toISOString() })).status).toBe(400); // a time needs Taken
      const back = await as(a).patch(`/intakes/${id}`, { status: 'taken', actualAt: ist('2026-12-10', '08:05').toISOString() });
      expect(back.body.data.entry).toMatchObject({ status: 'taken', skipReason: null, actualAt: ist('2026-12-10', '08:05').toISOString() });
      expect((await as(a).patch(`/intakes/${id}`, { actualAt: new Date(clock.getTime() + 3600_000).toISOString() })).status).toBe(400);
      expect((await as(a).patch(`/intakes/${id}`, {})).status).toBe(400);
      expect((await as(a).patch(`/intakes/${id}`, { status: 'missed', patientProfileId: b.patientProfileId })).status).toBe(400);
      const missedEarly = await as(a).patch(`/intakes/${id}`, { status: 'missed' });
      expect(missedEarly.status).toBe(200); // 08:00 is already due
      // A dose with no scheduled time can only be Taken.
      const loose = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken' });
      expect((await as(a).patch(`/intakes/${loose.body.data.entry.id}`, { status: 'skipped' })).status).toBe(400);
    });

    it('Undo deletes the entry and the dose goes back to its time-based word with no trace of Taken (D9)', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      const made = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect(await statuses()).toEqual(['08:00 TAKEN', '20:00 UPCOMING']);
      const undone = await as(a).del(`/intakes/${made.body.data.entry.id}`);
      expect(undone.status).toBe(200);
      expect(undone.body.data.dose).toMatchObject({ status: 'DUE_NOW', entry: null });
      expect(await countEntries()).toBe(0);
      expect(await statuses()).toEqual(['08:00 DUE_NOW', '20:00 UPCOMING']);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.history).toEqual([]);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.takenCount).toBe(0);
      // Later, the same dose is Not confirmed, never Taken.
      at('2026-12-10', '11:00');
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '20:00 UPCOMING']);
      // The slot is free again.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00', actualAt: ist('2026-12-10', '08:40').toISOString() })).status).toBe(201);
      expect((await as(a).del(`/intakes/${crypto.randomUUID()}`)).status).toBe(404);
    });

    it('an unscheduled dose (log a dose of a when-needed medicine) is Taken and has no slot', async () => {
      const c = await create(a, { nameAsWritten: 'Testmed Paracetamol' }, { asNeeded: true });
      expect(c.whenNeeded).toBe(true);
      expect(c.nextDose).toBeNull();
      at('2026-12-10', '14:00');
      expect(await doses()).toEqual([]);
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ dose: null, entry: { status: 'taken', scheduledDate: null, scheduledTime: null, actualAt: clock.toISOString() } });
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', actualAt: new Date(clock.getTime() + 3600_000).toISOString() })).status).toBe(400);
      const detail = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(detail.takenCount).toBe(1);
      expect(detail.todaysDoses).toEqual([]);
      // Never Missed or Not confirmed.
      at('2026-12-20', '14:00');
      expect(await doses()).toEqual([]);
    });
  });

  describe('rule 15: unrecorded past doses are Not confirmed', () => {
    it('a course that is never touched shows Not confirmed for every past dose of today, and no adherence is synthesized', async () => {
      const c = await create(a, {}, { times: ['06:00', '08:00', '10:00', '12:00'] });
      at('2026-12-10', '23:00');
      expect(await statuses()).toEqual(['06:00 NOT_CONFIRMED', '08:00 NOT_CONFIRMED', '10:00 NOT_CONFIRMED', '12:00 NOT_CONFIRMED']);
      const hero = (await today()).hero;
      expect(hero).toMatchObject({ taken: 0, total: 4, needsConfirming: 4, allDone: false });
      const detail = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(detail.takenCount).toBe(0);
      expect(JSON.stringify(detail)).not.toMatch(/MISSED|missed|"TAKEN"/);
      expect(await countEntries()).toBe(0);
    });
  });

  describe('D4: pause, resume, stop, complete, extend', () => {
    it('pause never resumes by itself, however long it lasts', async () => {
      const c = await create(a);
      at('2026-12-10', '09:00');
      const paused = await as(a).post(`/courses/${c.id}/pause`, { reason: 'Hold until review' });
      expect(paused.body.data).toMatchObject({ status: 'PAUSED', pausedSince: '2026-12-10', pauseReason: 'Hold until review', nextDose: null });
      expect(await doses()).toEqual([]);
      for (const when of [['2026-12-11', '08:00'], ['2026-12-25', '08:00'], ['2027-03-01', '08:00'], ['2028-01-01', '08:00']] as const) {
        at(...when);
        expect(await doses()).toEqual([]);
        const got = (await as(a).get(`/courses/${c.id}`)).body.data;
        expect(got.status).toBe('PAUSED');
        expect(got.todaysDoses).toEqual([]);
        expect((await as(a).get('/courses?tab=paused')).body.data.courses.map((x: any) => x.id)).toEqual([c.id]);
      }
      expect(await countEntries()).toBe(0);
      expect(await sys(() => prisma().course.findUnique({ where: { id: c.id } }))).toMatchObject({ status: 'PAUSED' });
    });

    it('a paused course stays paused even when its end date passes', async () => {
      const c = await create(a, {}, { times: ['08:00'], endDate: '2026-12-12' });
      await as(a).post(`/courses/${c.id}/pause`);
      at('2026-12-20', '08:00');
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('PAUSED');
    });

    it('only an explicit resume brings doses back, from then on: the paused days make no doses', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      at('2026-12-10', '09:00');
      await as(a).post(`/courses/${c.id}/pause`);
      at('2026-12-13', '12:00');
      const resumed = await as(a).post(`/courses/${c.id}/resume`);
      expect(resumed.body.data).toMatchObject({ status: 'ACTIVE', pausedSince: null });
      expect(resumed.body.data.schedule.version).toBe(2);
      // The days in between were never doses: they cannot be recorded, so they can never read as unconfirmed.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00' })).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-13', scheduledTime: '08:00' })).status).toBe(400); // before the resume moment
      at('2026-12-14', '08:30');
      expect(await statuses()).toEqual(['08:00 DUE_NOW']);
      // The dose before the pause is still there.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' })).status).toBe(201);
    });

    it('resume and pause only work from the right status', async () => {
      const c = await create(a);
      expect((await as(a).post(`/courses/${c.id}/resume`)).status).toBe(409);
      await as(a).post(`/courses/${c.id}/pause`);
      expect((await as(a).post(`/courses/${c.id}/pause`)).status).toBe(409);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'] })).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/extend`, { endDate: '2027-01-01' })).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/resume`, { when: 'tomorrow' })).status).toBe(400);
    });

    it('stop keeps earlier doses and history, removes later ones, and records the date and reason', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect((await as(a).post(`/courses/${c.id}/stop`, { stoppedOn: '2026-12-11' })).status).toBe(400); // not in the future
      const stopped = await as(a).post(`/courses/${c.id}/stop`, { reason: 'As advised' });
      expect(stopped.body.data).toMatchObject({ status: 'DISCONTINUED', stoppedOn: '2026-12-10', stopReason: 'As advised', nextDose: null });
      expect(stopped.body.data.history).toHaveLength(1);
      expect(await doses()).toEqual([]);
      expect((await as(a).post(`/courses/${c.id}/stop`)).status).toBe(409);
      expect((await as(a).post(`/courses/${c.id}/complete`)).status).toBe(409);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'] })).status).toBe(409);
      const list = (await as(a).get('/courses?tab=history')).body.data;
      expect(list.courses.map((x: any) => `${x.nameAsWritten}:${x.status}`)).toEqual(['Testmed A 500 mg:DISCONTINUED']);
    });

    it('a stop dated earlier keeps only the doses before that date', async () => {
      const c = await create(a, {}, { times: ['08:00'], startDate: '2026-12-05' });
      at('2026-12-10', '12:00');
      await as(a).post(`/courses/${c.id}/stop`, { stoppedOn: '2026-12-08' });
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-07', scheduledTime: '08:00' })).status).toBe(201);
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-08', scheduledTime: '08:00' })).status).toBe(400);
    });

    it('complete is the person\'s mark; a course with an end date becomes Completed the day after it, on read', async () => {
      const manual = await create(a, { nameAsWritten: 'Testmed M' }, { times: ['08:00'] });
      expect((await as(a).post(`/courses/${manual.id}/complete`)).body.data).toMatchObject({ status: 'COMPLETED', completedOn: '2026-12-10', endedAsPlanned: false });

      const c = await create(a, { nameAsWritten: 'Testmed E' }, { times: ['08:00', '20:00'], endDate: '2026-12-10' });
      at('2026-12-10', '21:00');
      let got = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(got.status).toBe('ACTIVE'); // the end date itself is still a day of doses
      expect(got.todaysDoses.map((d: any) => d.scheduledTime)).toEqual(['08:00', '20:00']);
      expect(got.nextDose).toBeNull();
      // Kolkata midnight: the day after the end date.
      clock = new Date('2026-12-10T18:30:00Z');
      got = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(got).toMatchObject({ status: 'COMPLETED', endedAsPlanned: true, todaysDoses: [] });
      expect((await doses()).map((d) => d.nameAsWritten)).not.toContain('Testmed E');
      // Nothing was stored or sent: the row is still ACTIVE, and the list puts it in History.
      expect(await sys(() => prisma().course.findUnique({ where: { id: c.id } }))).toMatchObject({ status: 'ACTIVE', completedOn: null });
      const history = (await as(a).get('/courses?tab=history')).body.data;
      expect(history.courses.map((x: any) => x.id)).toContain(c.id);
      expect((await as(a).get('/courses?tab=scheduled')).body.data.courses.map((x: any) => x.id)).not.toContain(c.id);
    });

    it('extend gives a Completed course a new end date and brings it back, with the old doses untouched', async () => {
      const c = await create(a, {}, { times: ['08:00'], endDate: '2026-12-10', startDate: '2026-12-08' });
      at('2026-12-12', '07:00');
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('COMPLETED');
      expect((await as(a).post(`/courses/${c.id}/extend`, { endDate: '2026-12-11' })).status).toBe(400); // in the past
      const ext = await as(a).post(`/courses/${c.id}/extend`, { endDate: '2026-12-15' });
      expect(ext.status).toBe(200);
      expect(ext.body.data).toMatchObject({ status: 'ACTIVE', endedAsPlanned: false });
      expect(ext.body.data.schedule).toMatchObject({ version: 2, endDate: '2026-12-15', times: ['08:00'] });
      expect(ext.body.data.scheduleVersions[0]).toMatchObject({ version: 1, endDate: '2026-12-10' });
      expect(await statuses()).toEqual(['08:00 UPCOMING']);
      // The days between the old end and now stay empty.
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00' })).status).toBe(400);
      at('2026-12-16', '07:00');
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('COMPLETED');
      expect((await as(a).post(`/courses/${c.id}/extend`, { endDate: '2026-12-10' })).status).toBe(400);
    });

    it('start a new course from a stopped one: a separate course, the old one and its history stay', async () => {
      const c = await create(a, { strength: '500 mg' });
      expect((await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] } })).status).toBe(409);
      at('2026-12-10', '08:30');
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      await as(a).post(`/courses/${c.id}/stop`);
      expect((await as(a).post(`/courses/${c.id}/new-course`, {})).status).toBe(400); // times are never defaulted
      const next = await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] } });
      expect(next.status).toBe(201);
      expect(next.body.data).toMatchObject({ status: 'ACTIVE', nameAsWritten: 'Testmed A 500 mg', strength: '500 mg', previousCourseId: c.id, takenCount: 0 });
      expect(next.body.data.id).not.toBe(c.id);
      const old = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(old).toMatchObject({ status: 'DISCONTINUED', takenCount: 1 });
      expect(old.history).toHaveLength(1);
    });

    it('delete removes the course, its schedule and its entries, and nothing else', async () => {
      const c = await create(a);
      const other = await create(a, { nameAsWritten: 'Testmed Other' });
      at('2026-12-10', '08:30');
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      expect((await as(a).del(`/courses/${c.id}`)).status).toBe(204);
      expect((await as(a).get(`/courses/${c.id}`)).status).toBe(404);
      expect(await countEntries()).toBe(0);
      expect(await sys(() => prisma().scheduleVersion.count({ where: { courseId: c.id } }))).toBe(0);
      expect((await as(a).get(`/courses/${other.id}`)).status).toBe(200);
      expect((await as(a).del(`/courses/${c.id}`)).status).toBe(404);
    });
  });

  describe('schedule versions (D1): a change never rewrites the past', () => {
    it('a schedule edit adds a version from now; earlier doses keep their old times', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      at('2026-12-10', '12:00');
      const edited = await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00', '21:00'], days: [1, 2, 3, 4, 5, 6, 7] });
      expect(edited.status).toBe(200);
      expect(edited.body.data.schedule).toMatchObject({ version: 2, times: ['09:00', '21:00'] });
      const [v1, v2] = edited.body.data.scheduleVersions;
      expect(v1).toMatchObject({ version: 1, times: ['08:00'], effectiveFrom: null });
      expect(v2).toMatchObject({ version: 2, effectiveFrom: clock.toISOString() });
      // Today at noon: 08:00 (old version, already past), and 21:00 (new); 09:00 had passed before the edit, so it is no dose.
      expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED', '21:00 UPCOMING']);
      at('2026-12-11', '09:30');
      expect(await statuses()).toEqual(['09:00 DUE_NOW', '21:00 UPCOMING']);
      // The stored first version is untouched in the database.
      const rows = await sys(() => prisma().scheduleVersion.findMany({ where: { courseId: c.id }, orderBy: { version: 'asc' } }));
      expect(rows.map((r) => [r.version, r.timesOfDay])).toEqual([[1, ['08:00']], [2, ['09:00', '21:00']]]);
    });

    it('a dose recorded under the old version stays recorded after the change', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      at('2026-12-10', '08:30');
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      at('2026-12-10', '12:00');
      await as(a).put(`/courses/${c.id}/schedule`, { times: ['10:00'] });
      expect(await statuses()).toEqual(['08:00 TAKEN']);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.history).toHaveLength(1);
    });

    it('requires times (or as-needed) on every edit and refuses past dates', async () => {
      const c = await create(a);
      expect((await as(a).put(`/courses/${c.id}/schedule`, {})).status).toBe(400);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: [] })).status).toBe(400);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'], startDate: '2026-12-01' })).status).toBe(400);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'], endDate: '2026-12-01' })).status).toBe(400);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.schedule.version).toBe(1);
      const asNeeded = await as(a).put(`/courses/${c.id}/schedule`, { asNeeded: true });
      expect(asNeeded.body.data).toMatchObject({ whenNeeded: true, nextDose: null });
      expect(await doses()).toEqual([]);
    });
  });

  describe('details and history (D7)', () => {
    it('edits keep the earlier values in history, and unknown keys are refused', async () => {
      const c = await create(a, { strength: '500 mg', notes: 'first' });
      const edited = await as(a).patch(`/courses/${c.id}`, { kind: 'supplement', strength: '250 mg', notes: null });
      expect(edited.body.data).toMatchObject({ kind: 'supplement', strength: '250 mg', notes: null, nameAsWritten: 'Testmed A 500 mg' });
      expect(edited.body.data.earlierDetails).toHaveLength(1);
      expect(edited.body.data.earlierDetails[0]).toMatchObject({ kind: 'medicine', strength: '500 mg', notes: 'first', nameAsWritten: 'Testmed A 500 mg' });
      expect((await as(a).patch(`/courses/${c.id}`, { times: ['09:00'] })).status).toBe(400); // times are Edit Schedule
      expect((await as(a).patch(`/courses/${c.id}`, { status: 'COMPLETED' })).status).toBe(400);
      expect((await as(a).patch(`/courses/${c.id}`, {})).status).toBe(400);
      expect((await as(a).patch(`/courses/${c.id}`, { patientProfileId: b.patientProfileId, notes: 'x' })).status).toBe(400);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.earlierDetails).toHaveLength(1);
    });
  });

  describe('lists: Scheduled, Paused, History and the kind filter (M01)', () => {
    it('puts each course in its tab, in the right order, with counts', async () => {
      const early = await create(a, { nameAsWritten: 'Testmed Early' }, { times: ['09:00'] });
      const late = await create(a, { nameAsWritten: 'Testmed Late' }, { times: ['21:00'] });
      const vit = await as(a).post('/courses', { kind: 'supplement', nameAsWritten: 'Testmed Vit', schedule: { times: ['07:30'] } });
      const pausedA = await create(a, { nameAsWritten: 'Testmed PausedA' });
      const pausedB = await create(a, { nameAsWritten: 'Testmed PausedB' });
      await as(a).post(`/courses/${pausedA.id}/pause`);
      at('2026-12-10', '07:10');
      await as(a).post(`/courses/${pausedB.id}/pause`, { reason: 'Hold' });
      const whenNeeded = await create(a, { nameAsWritten: 'Testmed Sos' }, { asNeeded: true });
      const stopped = await create(a, { nameAsWritten: 'Testmed Stopped' });
      await as(a).post(`/courses/${stopped.id}/stop`);

      const scheduled = (await as(a).get('/courses?tab=scheduled')).body.data;
      expect(scheduled.counts).toEqual({ scheduled: 3, paused: 2, history: 2 });
      expect(scheduled.courses.map((x: any) => x.nameAsWritten)).toEqual(['Testmed Vit', 'Testmed Early', 'Testmed Late']);
      expect(scheduled.courses[0].nextDose).toMatchObject({ scheduledDate: '2026-12-10', scheduledTime: '07:30' });
      expect(vit.body.data.kind).toBe('supplement');

      const pausedTab = (await as(a).get('/courses?tab=paused')).body.data;
      expect(pausedTab.courses.map((x: any) => x.nameAsWritten)).toEqual(['Testmed PausedB', 'Testmed PausedA']);
      expect(pausedTab.courses[0]).toMatchObject({ status: 'PAUSED', pauseReason: 'Hold', pausedSince: '2026-12-10' });

      const history = (await as(a).get('/courses?tab=history')).body.data;
      expect(history.courses.map((x: any) => x.id).sort()).toEqual([whenNeeded.id, stopped.id].sort());
      expect(history.courses.every((x: any) => x.historySection === 'taken')).toBe(true);

      const supplements = (await as(a).get('/courses?tab=scheduled&kind=supplement')).body.data;
      expect(supplements.courses.map((x: any) => x.nameAsWritten)).toEqual(['Testmed Vit']);
      expect(supplements.counts).toEqual({ scheduled: 1, paused: 0, history: 0 });
      expect((await as(a).get('/courses?tab=scheduled&kind=medicine')).body.data.courses).toHaveLength(2);
      expect(early.id && late.id).toBeTruthy();
      expect((await as(a).get('/courses?tab=nope')).status).toBe(400);
      expect((await as(a).get('/courses?kind=herb')).status).toBe(400);
    });

    it('detail carries today\'s doses and the newest history first, with a paging cursor', async () => {
      const c = await create(a, {}, { times: ['08:00'] });
      for (let i = 0; i < 3; i++) {
        at(`2026-12-${String(10 + i).padStart(2, '0')}`, '08:30');
        // Each day the dose is recorded on its own date.
        await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: `2026-12-${String(10 + i).padStart(2, '0')}`, scheduledTime: '08:00' });
      }
      const detail = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(detail.history.map((h: any) => h.scheduledDate)).toEqual(['2026-12-12', '2026-12-11', '2026-12-10']);
      expect(detail.historyCount).toBe(3);
      expect(detail.todaysDoses).toHaveLength(1);
      const page1 = (await as(a).get(`/courses/${c.id}/intakes?limit=2`)).body.data;
      expect(page1.entries.map((h: any) => h.scheduledDate)).toEqual(['2026-12-12', '2026-12-11']);
      const page2 = (await as(a).get(`/courses/${c.id}/intakes?limit=2&before=${encodeURIComponent(page1.nextBefore)}`)).body.data;
      expect(page2.entries.map((h: any) => h.scheduledDate)).toEqual(['2026-12-10']);
      expect(page2.nextBefore).toBeNull();
    });
  });

  describe('D10: Reaction on record is information only', () => {
    it('flags a course whose name matches a recorded allergy by plain text, and blocks nothing', async () => {
      await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed A', severity: 'SEVERE', reaction: 'Rash' });
      const flagged = await create(a, { nameAsWritten: 'Testmed A 500 mg' });
      const other = await create(a, { nameAsWritten: 'Testmed B 250 mg' });
      expect(flagged.reactionOnRecord).toBe(true);
      expect(other.reactionOnRecord).toBe(false);
      const list = (await as(a).get('/courses?tab=scheduled')).body.data.courses;
      expect(Object.fromEntries(list.map((x: any) => [x.nameAsWritten, x.reactionOnRecord]))).toEqual({ 'Testmed A 500 mg': true, 'Testmed B 250 mg': false });
      // Still scheduled, still has doses, no warning text anywhere.
      expect((await doses()).length).toBe(4);
      expect(JSON.stringify(flagged)).not.toMatch(/warn|interaction|unsafe/i);
      // Another patient's allergy never flags mine.
      await as(b).post('/patient/allergies', { allergenAsTyped: 'Testmed Z' });
      expect((await create(a, { nameAsWritten: 'Testmed Z' })).reactionOnRecord).toBe(false);
    });
  });

  describe('audit (rule 8) and identity (rules 3, 4)', () => {
    it('audit rows hold only codes and ids: never a name, a reason, a note or a time', async () => {
      const c = await create(a, { nameAsWritten: 'Testmed Secret 500 mg', notes: 'private-note', instructions: 'private-instruction' });
      at('2026-12-10', '08:30');
      const made = await as(a).post(`/courses/${c.id}/intakes`, { status: 'skipped', scheduledDate: '2026-12-10', scheduledTime: '08:00', skipReason: 'FELT_UNWELL' });
      await as(a).patch(`/intakes/${made.body.data.entry.id}`, { status: 'taken' });
      await as(a).del(`/intakes/${made.body.data.entry.id}`);
      await as(a).patch(`/courses/${c.id}`, { notes: 'private-note-2' });
      await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'] });
      await as(a).post(`/courses/${c.id}/pause`, { reason: 'private-reason' });
      await as(a).post(`/courses/${c.id}/resume`);
      await as(a).post(`/courses/${c.id}/stop`, { reason: 'private-stop' });
      await as(a).del(`/courses/${c.id}`);
      const rows = await sys(() => prisma().auditEvent.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'asc' } }));
      const medicine = rows.filter((r) => r.resourceType === 'COURSE' || r.resourceType === 'INTAKE_ENTRY');
      expect(medicine.map((r) => r.action)).toEqual([
        'COURSE_CREATED', 'INTAKE_RECORDED', 'INTAKE_EDITED', 'INTAKE_DELETED', 'COURSE_DETAILS_EDITED',
        'COURSE_SCHEDULE_CHANGED', 'COURSE_PAUSED', 'COURSE_RESUMED', 'COURSE_STOPPED', 'COURSE_DELETED',
      ]);
      expect(medicine.every((r) => /^[0-9a-f-]{36}$/.test(r.resourceId ?? ''))).toBe(true);
      // The row's own timestamp is when it was written; leave it out so the clock's hour can't match the dose times.
      const withoutRowTime = medicine.map(({ createdAt: _rowTime, ...rest }) => rest);
      expect(JSON.stringify(withoutRowTime)).not.toMatch(/Testmed|Secret|private|FELT_UNWELL|08:|09:/);
    });

    it('a body that names a patient is refused on every write route, and creates or changes nothing', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      const spoof = { patientProfileId: b.patientProfileId };
      const body = { kind: 'medicine', nameAsWritten: 'Testmed Spoof', schedule: { times: ['08:00'] } };
      expect((await as(a).post('/courses', { ...body, ...spoof })).status).toBe(400);
      expect((await as(a).post('/courses', { ...body, schedule: { ...body.schedule, ...spoof } })).status).toBe(400);
      expect((await as(a).patch(`/courses/${c.id}`, { notes: 'x', ...spoof })).status).toBe(400);
      expect((await as(a).put(`/courses/${c.id}/schedule`, { times: ['09:00'], ...spoof })).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/pause`, spoof)).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/stop`, spoof)).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/extend`, { endDate: '2027-01-01', ...spoof })).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] }, ...spoof })).status).toBe(400);
      expect((await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', ...spoof })).status).toBe(400);
      expect(await sys(() => prisma().course.count())).toBe(1);
      expect(await countEntries()).toBe(0);
    });

    it('another patient gets 404 on every course and entry route, and nothing changes', async () => {
      const c = await create(a);
      at('2026-12-10', '08:30');
      const made = await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', scheduledDate: '2026-12-10', scheduledTime: '08:00' });
      const entryId = made.body.data.entry.id;
      const attempts: Array<[string, string, object?]> = [
        ['get', `/courses/${c.id}`], ['patch', `/courses/${c.id}`, { notes: 'x' }], ['del', `/courses/${c.id}`],
        ['put', `/courses/${c.id}/schedule`, { times: ['09:00'] }], ['post', `/courses/${c.id}/pause`, {}], ['post', `/courses/${c.id}/resume`, {}],
        ['post', `/courses/${c.id}/stop`, {}], ['post', `/courses/${c.id}/complete`, {}], ['post', `/courses/${c.id}/extend`, { endDate: '2027-01-01' }],
        ['post', `/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] } }], ['get', `/courses/${c.id}/intakes`],
        ['post', `/courses/${c.id}/intakes`, { status: 'taken' }], ['patch', `/intakes/${entryId}`, { status: 'skipped' }], ['del', `/intakes/${entryId}`],
      ];
      for (const [method, url, body] of attempts) {
        const res = await (as(b) as any)[method](url, body);
        expect(res.status, `${method} ${url}`).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
      }
      // Malformed ids are the same 404.
      expect((await as(b).get('/courses/not-a-uuid')).status).toBe(404);
      expect((await as(b).del('/intakes/not-a-uuid')).status).toBe(404);
      const after = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(after).toMatchObject({ status: 'ACTIVE', notes: null });
      expect(after.history).toHaveLength(1);
      expect(await sys(() => prisma().course.count({ where: { patientProfileId: b.patientProfileId } }))).toBe(0);
      expect((await today(b)).hero.total).toBe(0);
    });

    it('the database holds the same line: a course names one patient and cascades with them', async () => {
      const c = await create(a);
      await sys(() => prisma().patientProfile.delete({ where: { id: a.patientProfileId } }));
      expect(await sys(() => prisma().course.count({ where: { id: c.id } }))).toBe(0);
      expect(await sys(() => prisma().scheduleVersion.count())).toBe(0);
    });
  });

  describe('database constraints back the rules', () => {
    it('refuses a schedule with no times that is not as-needed, an entry that is Taken with no time, and a skip reason on Missed', async () => {
      const c = await create(a);
      const bad = (fn: () => Promise<unknown>) => expect(sys(fn)).rejects.toThrow();
      await bad(() => prisma().scheduleVersion.create({ data: { courseId: c.id, patientProfileId: a.patientProfileId, version: 9, timesOfDay: [], daysOfWeek: [], startDate: new Date('2026-12-10'), asNeeded: false } }));
      await bad(() => prisma().intakeEntry.create({ data: { courseId: c.id, patientProfileId: a.patientProfileId, status: 'taken', occurredAt: new Date() } }));
      await bad(() => prisma().intakeEntry.create({ data: { courseId: c.id, patientProfileId: a.patientProfileId, status: 'missed', scheduledDate: new Date('2026-12-10'), scheduledTime: '08:00', occurredAt: new Date(), skipReason: 'RAN_OUT' } }));
      await bad(() => prisma().intakeEntry.create({ data: { courseId: c.id, patientProfileId: a.patientProfileId, status: 'skipped', occurredAt: new Date() } }));
      await bad(() => prisma().course.create({ data: { patientProfileId: a.patientProfileId, kind: 'herb', nameAsWritten: 'x' } }));
    });
  });
});
