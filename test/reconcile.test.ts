/**
 * Plan v2 Phase 7 T1: reconcile a saved record with the person's courses (S-RX-04), tasks, and the allergy matcher.
 * Synthetic data only ("Asha Test", "Testmed A 500 mg"); no model is called. Records are seeded straight into the
 * database as a person would leave them after checking and saving.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { MedicineService } from '../src/modules/medicines/service.js';
import { ReconcileService } from '../src/modules/reconcile/service.js';
import { allowedDecisions, compareRegimen, dosesPerDay, looksLikeInjection, looksLikeTaper, matchKey, parseChange, sortLabels } from '../src/modules/reconcile/rules.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);

type FieldSpec = string | { value?: string | null; source?: 'read' | 'edited' | 'unable' | 'not_on_document'; unclear?: boolean };
interface ItemSpec {
  group: string;
  kind: string;
  state?: string;
  fields: Record<string, FieldSpec>;
  page?: number;
}
const med = (name: string, f: Record<string, FieldSpec> = {}, extra: Partial<ItemSpec> = {}): ItemSpec => ({
  group: 'medicines',
  kind: 'medicine',
  fields: { medicineName: name, strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral', ...f },
  ...extra,
});
const test_ = (title: string, timing?: string): ItemSpec => ({ group: 'tests_followups', kind: 'test', fields: { text: title, ...(timing ? { timing } : {}) } });

describe('Plan v2 Phase 7 T1: reconcile, tasks and allergy detail', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;
  let reconcile: ReconcileService | undefined;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    clock = ist('2026-12-11', '10:00');
    reconcile = undefined;
    build();
  });

  function build(service?: ReconcileService) {
    app = createApp({ now: () => clock, ...(service ? { reconcileService: service } : {}) });
  }
  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    patch: (url: string, body: object) => request(app).patch(`${API}${url}`).set('Authorization', p.token).send(body),
    del: (url: string, body?: object) => request(app).delete(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
  });
  const prisma = () => getPrismaClient();

  /** A record as the person leaves it after checking and saving: reading read, items confirmed, savedAt and the date set. */
  async function seed(p: TestPatient, type: string, items: ItemSpec[], opts: { saved?: boolean; documentDate?: string | null } = {}): Promise<{ recordId: string; itemIds: string[] }> {
    const recordId = crypto.randomUUID();
    const readingId = crypto.randomUUID();
    const itemIds: string[] = [];
    await sys(async () => {
      await prisma().healthRecord.create({
        data: {
          id: recordId, patientProfileId: p.patientProfileId, documentType: type, typeConfirmedAt: new Date(),
          savedAt: opts.saved === false ? null : new Date(), documentDate: opts.documentDate === null ? null : new Date(`${opts.documentDate ?? '2026-12-01'}T00:00:00Z`),
        },
      });
      await prisma().recordReading.create({
        data: { id: readingId, recordId, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: type, contentRead: true, completedAt: new Date() },
      });
      let position = 0;
      for (const it of items) {
        const id = crypto.randomUUID();
        itemIds.push(id);
        await prisma().recordReadingItem.create({
          data: {
            id, readingId, recordId, patientProfileId: p.patientProfileId, groupKey: it.group, kind: it.kind, position: position++,
            sourcePage: it.page ?? 1, state: it.state ?? 'confirmed',
            fields: {
              create: Object.entries(it.fields).map(([key, spec], i) => {
                const o = typeof spec === 'string' ? { value: spec } : spec;
                const source = o.source ?? 'read';
                return {
                  recordId, patientProfileId: p.patientProfileId, key, position: i,
                  asWritten: o.value ?? null, readValue: source === 'read' ? o.value ?? null : null, userValue: source === 'edited' ? o.value ?? null : null,
                  source, unclear: o.unclear === true,
                };
              }),
            },
          },
        });
      }
    });
    return { recordId, itemIds };
  }

  const reconcileOf = async (p: TestPatient, recordId: string) => {
    const res = await as(p).get(`/records/${recordId}/reconcile`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };
  const lineByName = (data: any, name: string, group: 'medicines' | 'notReady' = 'medicines') => {
    const l = data[group].find((m: any) => m.name === name);
    expect(l, `${name} in ${group}`).toBeTruthy();
    return l;
  };
  const confirm = (p: TestPatient, recordId: string, decisions: object[], key: string = crypto.randomUUID()) => as(p).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: key, decisions });
  const counts = async () =>
    sys(async () => ({
      courses: await prisma().course.count(),
      versions: await prisma().scheduleVersion.count(),
      intakes: await prisma().intakeEntry.count(),
      tasks: await prisma().recordTask.count(),
      decisions: await prisma().reconcileDecision.count(),
    }));
  const makeCourse = async (p: TestPatient, over: Record<string, unknown> = {}, schedule: Record<string, unknown> = { times: ['08:00', '20:00'] }) => {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', strength: '500 mg', form: 'tablet', amountPerDose: '1 tablet', schedule, ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const track = (line: any, schedule: object = { times: ['09:00'] }, extra: object = {}) => ({ lineId: line.lineId, decision: 'track', basis: line.basis, currentUse: 'yes', schedule, ...extra });

  describe('the read: lines, labels and the comparison', () => {
    it('lists one entry per confirmed medicine, the not-ready ones with reasons, tests, and nothing is preselected or changed', async () => {
      const { recordId } = await seed(a, 'prescription', [
        med('Testmed A'),
        med('Testmed B', { strength: { value: '5 mg', source: 'unable' } }),
        med('Testmed C', {}, { state: 'needs_check' }),
        med('Testmed D', {}, { state: 'removed' }),
        test_('HbA1c test', 'after 3 months'),
      ]);
      const before = await counts();
      const data = await reconcileOf(a, recordId);
      expect(data).toMatchObject({ ready: true, documentType: 'prescription', matching: { state: 'ok' } });
      expect(data.medicines.map((m: any) => m.name)).toEqual(['Testmed A']);
      expect(data.notReady.map((m: any) => [m.name, m.reasons.map((r: any) => r.code)])).toEqual([
        ['Testmed B', ['strength_not_verified']],
        ['Testmed C', ['not_confirmed']],
      ]);
      expect(data.notReady[0].allowedDecisions).toEqual(['record_only', 'decide_later']);
      const line = data.medicines[0];
      expect(line.labels.map((l: any) => l.code)).toEqual(['new']);
      // Nothing is selected: no decision, and nothing was written by reading.
      expect(line.decision).toBeNull();
      expect(line.allowedDecisions).toEqual(['track', 'record_only', 'decide_later']);
      expect(data.tests).toHaveLength(1);
      expect(data.tests[0]).toMatchObject({ kind: 'test', title: 'HbA1c test', timing: 'after 3 months', task: null, alreadyPlanned: false, decision: null });
      expect(data.progress).toEqual({ total: 4, decided: 0 });
      expect(await counts()).toEqual(before);
    });

    it('keeps "not on the prescription" as it is: no value, no default, no conversion', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { strength: { value: null, source: 'not_on_document' }, amount: '0.5 g' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      expect(line.fields.strength).toMatchObject({ value: null, state: 'not_on_prescription' });
      expect(line.fields.amount.value).toBe('0.5 g');
      expect(line.fields.timing).toMatchObject({ value: null, state: 'not_on_prescription' });
    });

    it('shows the matching course (Now vs This prescription), safety labels first, and never calls an unknown comparison "same"', async () => {
      await makeCourse(a, { nameAsWritten: 'Testmed A' }, { times: ['08:00', '20:00'] });
      const { recordId } = await seed(a, 'prescription', [
        med('Testmed A', { strength: '250 mg' }),
        med('Testmed B', { frequency: 'once a day' }),
      ]);
      await makeCourse(a, { nameAsWritten: 'Testmed B', strength: '500 mg' }, { times: ['09:00'] });
      const data = await reconcileOf(a, recordId);
      const lineA = lineByName(data, 'Testmed A');
      expect(lineA.labels.map((l: any) => l.code)).toEqual(['dose_different']);
      expect(lineA.comparison.now).toMatchObject({ nameAsWritten: 'Testmed A', strength: '500 mg', status: 'ACTIVE', schedule: { times: ['08:00', '20:00'], remindersOn: false } });
      expect(lineA.comparison.thisPrescription).toMatchObject({ strength: '250 mg', frequency: 'twice a day' });
      expect(lineA.comparison.differences).toEqual(['strength']);
      expect(lineA.allowedDecisions).toEqual(['keep_existing', 'change', 'record_only', 'decide_later']);
      const lineB = lineByName(data, 'Testmed B');
      // Same strength, amount and times: already tracked, link offered.
      expect(lineB.labels.map((l: any) => l.code)).toEqual(['already_tracked']);
      expect(lineB.allowedDecisions).toEqual(['link', 'keep_existing', 'record_only', 'decide_later']);
      // Currently tracked: Sheet U is not asked.
      expect(lineB.currentUse.needed).toBe(false);
    });

    it('labels timing different, paused earlier, stopped earlier, older prescription, when needed, changing dose, several instructions and injections', async () => {
      const c1 = await makeCourse(a, { nameAsWritten: 'Testmed T' }, { times: ['08:00'] });
      const c2 = await makeCourse(a, { nameAsWritten: 'Testmed P' });
      await as(a).post(`/courses/${c2.id}/pause`, { reason: 'x' });
      const c3 = await makeCourse(a, { nameAsWritten: 'Testmed S' });
      await as(a).post(`/courses/${c3.id}/stop`, { reason: 'x' });
      const newer = await seed(a, 'prescription', [med('Testmed O')], { documentDate: '2026-12-09' });
      void newer;
      const { recordId } = await seed(a, 'prescription', [
        med('Testmed T', { frequency: 'twice a day' }),
        med('Testmed P'),
        med('Testmed S'),
        med('Testmed O'),
        med('Testmed N', { frequency: 'as needed' }),
        med('Testmed X', { instructions: 'take 2 tablets for a week then 1 tablet' }),
        med('Testmed M', { amount: '1 tablet', frequency: 'once a day' }),
        med('Testmed M', { amount: '2 tablets', frequency: 'at night' }),
        med('Testmed Pen', { form: 'injection', frequency: 'once a week' }),
      ], { documentDate: '2026-11-01' });
      void c1;
      const data = await reconcileOf(a, recordId);
      const codes = (name: string) => data.medicines.filter((m: any) => m.name === name)[0].labels.map((l: any) => l.code);
      expect(codes('Testmed T')).toEqual(['timing_different']);
      expect(codes('Testmed P')).toEqual(['paused_earlier']);
      expect(codes('Testmed S')).toEqual(['stopped_or_completed_earlier']);
      expect(codes('Testmed O')).toEqual(['older_prescription', 'new']);
      expect(codes('Testmed N')).toEqual(['as_needed', 'new']);
      expect(codes('Testmed X')).toEqual(['changing_dose', 'new']);
      expect(data.medicines.filter((m: any) => m.name === 'Testmed M').map((m: any) => m.labels.map((l: any) => l.code))).toEqual([['several_instructions', 'new'], ['several_instructions', 'new']]);
      expect(codes('Testmed Pen')).toEqual(['prescribed_not_given_yet']);
      const byName = (n: string) => data.medicines.find((m: any) => m.name === n);
      expect(byName('Testmed P').allowedDecisions).toEqual(['restart', 'keep_existing', 'record_only', 'decide_later']);
      expect(byName('Testmed S').allowedDecisions).toEqual(['new_course', 'record_only', 'decide_later']);
      // A taper can only be kept in the record or decided later (D9).
      expect(byName('Testmed X').allowedDecisions).toEqual(['record_only', 'decide_later']);
      expect(byName('Testmed Pen').allowedDecisions).toEqual(['add_to_plan', 'record_only', 'decide_later']);
      expect(byName('Testmed O').currentUse.needed).toBe(true);
    });

    it('shows "different instructions from another doctor" when another saved prescription made the course and the regimen differs', async () => {
      const first = await seed(a, 'prescription', [med('Testmed A', { frequency: 'twice a day' })], { documentDate: '2026-11-01' });
      const l1 = lineByName(await reconcileOf(a, first.recordId), 'Testmed A');
      expect((await confirm(a, first.recordId, [track(l1, { times: ['08:00', '20:00'] })])).body.data.summary.applied).toBe(1);
      const second = await seed(a, 'prescription', [med('Testmed A', { frequency: 'once a day' })], { documentDate: '2026-12-01' });
      const l2 = lineByName(await reconcileOf(a, second.recordId), 'Testmed A');
      expect(l2.labels.map((l: any) => l.code)).toEqual(['different_instructions_other_doctor', 'timing_different']);
      expect(l2.requires.checkedWithDoctor).toBe(true);
      // A change waits for "I've checked with my doctor".
      const change = { lineId: l2.lineId, decision: 'change', basis: l2.basis, courseId: l2.comparison.courseId, schedule: { times: ['09:00'] } };
      const refused = await confirm(a, second.recordId, [change]);
      expect(refused.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'DOCTOR_CHECK_REQUIRED' });
      const done = await confirm(a, second.recordId, [{ ...change, checkedWithDoctor: true }]);
      expect(done.body.data.results[0].status).toBe('applied');
    });

    it('a record that is not saved, or not a medicine record, says so and lists nothing; another type has nothing to reconcile', async () => {
      const unsaved = await seed(a, 'prescription', [med('Testmed A')], { saved: false });
      expect(await reconcileOf(a, unsaved.recordId)).toMatchObject({ ready: false, reason: 'record_not_saved', medicines: [] });
      const lab = await seed(a, 'laboratory_report', [{ group: 'results', kind: 'result', fields: { testName: 'Testmed lab', result: '5' } }]);
      expect(await reconcileOf(a, lab.recordId)).toMatchObject({ ready: false, reason: 'nothing_to_reconcile' });
      expect((await confirm(a, unsaved.recordId, [{ lineId: crypto.randomUUID(), decision: 'decide_later' }])).status).toBe(409);
    });
  });

  describe('matching unavailable is an explicit state, never a false "no match"', () => {
    it('reports it, offers only Record Only and Decide Later, and tracks nothing', async () => {
      class Broken extends ReconcileService {
        protected override async loadContext(): Promise<never> {
          throw new Error('database unavailable');
        }
      }
      const s = new Broken(getPrismaClient(), new MedicineService(getPrismaClient(), () => clock), () => clock);
      build(s);
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const data = await reconcileOf(a, recordId);
      expect(data.matching).toMatchObject({ state: 'unavailable', retryable: true });
      const line = data.medicines[0];
      expect(line.labels.map((l: any) => l.code)).toEqual(['matching_unavailable']);
      expect(line.labels.map((l: any) => l.code)).not.toContain('new');
      expect(line.allowedDecisions).toEqual(['record_only', 'decide_later']);
      const res = await confirm(a, recordId, [track(line)]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'rejected' });
      expect((await counts()).courses).toBe(0);
      // Record Only still works: nothing is guessed about other medicines.
      expect((await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }])).body.data.results[0].status).toBe('applied');
    });
  });

  describe('confirm: tracking, times and reminders (D3, D4, D6)', () => {
    it('track makes one ACTIVE course with the times the person chose, reminders off, no intake entries', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { timing: 'after breakfast', duration: '8 weeks' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const res = await confirm(a, recordId, [track(line, { times: ['09:30', '21:00'] })]);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const r = res.body.data.results[0];
      expect(r).toMatchObject({ status: 'applied', decision: 'track' });
      const course = (await as(a).get(`/courses/${r.courseId}`)).body.data;
      expect(course).toMatchObject({ nameAsWritten: 'Testmed A', normalizedMedicineName: null, strength: '500 mg', amountPerDose: '1 tablet', status: 'ACTIVE', source: 'PRESCRIBED', suggestedBy: 'DOCTOR' });
      // Times are exactly the person's: the prescribed timing is a hint and the duration never becomes an end date.
      expect(course.schedule).toMatchObject({ times: ['09:30', '21:00'], endDate: null, remindersOn: false, startDate: '2026-12-11' });
      expect((await counts()).intakes).toBe(0);
      // It is on Today and nowhere else yet; no dose is Taken.
      const today = (await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data;
      expect(today.groups.flatMap((g: any) => g.doses).map((d: any) => [d.scheduledTime, d.status])).toEqual([['09:30', 'DUE_NOW'], ['21:00', 'UPCOMING']]);
      // The decision is stored with the answer and its time.
      const again = (await reconcileOf(a, recordId)).medicines[0];
      expect(again.decision).toMatchObject({ decision: 'track', courseId: r.courseId, currentUse: 'yes' });
      expect(again.currentUse.answeredAt).toBe(clock.toISOString());
    });

    it('stores the reminder switch only when the person turns it on', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A'), med('Testmed B')]);
      const data = await reconcileOf(a, recordId);
      const res = await confirm(a, recordId, [track(lineByName(data, 'Testmed A'), { times: ['09:00'] }), track(lineByName(data, 'Testmed B'), { times: ['10:00'], remindersOn: true })]);
      const [ra, rb] = res.body.data.results;
      expect((await as(a).get(`/courses/${ra.courseId}`)).body.data.schedule.remindersOn).toBe(false);
      expect((await as(a).get(`/courses/${rb.courseId}`)).body.data.schedule.remindersOn).toBe(true);
    });

    it('never invents times: a track with no schedule, no times, or a prescribed timing in place of times is refused and creates nothing', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { timing: 'after breakfast', frequency: 'twice a day' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      for (const schedule of [undefined, {}, { times: [] }, { asNeeded: false }, { days: [1] }]) {
        const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'track', basis: line.basis, currentUse: 'yes', ...(schedule === undefined ? {} : { schedule }) }]);
        expect(res.status, JSON.stringify(schedule)).toBe(400);
      }
      expect(await counts()).toMatchObject({ courses: 0, versions: 0, decisions: 0 });
    });

    it('a when-needed schedule with reminders on is refused 400 and creates nothing; reminders off is fine', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed N', { frequency: 'as needed' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const bad = await confirm(a, recordId, [track(line, { asNeeded: true, remindersOn: true })]);
      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body.error.fields)).toContain('remindersOn');
      expect(await counts()).toMatchObject({ courses: 0, versions: 0, decisions: 0 });
      const ok = await confirm(a, recordId, [track(line, { asNeeded: true, remindersOn: false })]);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    });

    it('a when-needed line is tracked as needed only: no times, no doses, never Missed', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed N', { frequency: 'as needed' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const withTimes = await confirm(a, recordId, [track(line, { times: ['09:00'] })]);
      expect(withTimes.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'AS_NEEDED_SCHEDULE' });
      const ok = await confirm(a, recordId, [track(line, { asNeeded: true })]);
      const course = (await as(a).get(`/courses/${ok.body.data.results[0].courseId}`)).body.data;
      expect(course.whenNeeded).toBe(true);
      expect((await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data.groups.flatMap((g: any) => g.doses).length).toBe(0);
      expect((await counts()).intakes).toBe(0);
    });
  });

  describe('Sheet U: historical prescriptions are never active without a Yes (rule 11)', () => {
    it('refuses tracking without a Yes, keeps No and Not sure as stored answers that change nothing, then tracks on Yes', async () => {
      await seed(a, 'prescription', [med('Testmed A')], { documentDate: '2026-12-09' });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')], { documentDate: '2026-11-01' });
      const line = (await reconcileOf(a, recordId)).medicines[0];
      expect(line.labels.map((l: any) => l.code)).toEqual(['older_prescription', 'new']);
      expect(line.currentUse).toMatchObject({ needed: true, answer: null });
      const base = { lineId: line.lineId, decision: 'track', basis: line.basis, schedule: { times: ['09:00'] } };
      for (const currentUse of [undefined, 'no', 'not_sure']) {
        const res = await confirm(a, recordId, [{ ...base, ...(currentUse ? { currentUse } : {}) }]);
        expect(res.body.data.results[0].status, String(currentUse)).toBe('rejected');
      }
      expect((await counts()).courses).toBe(0);
      // "No" is stored with its time and keeps the line in the record only: an INACTIVE course, nothing on Today.
      const no = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only', currentUse: 'no' }]);
      expect(no.body.data.results[0].status).toBe('applied');
      const stored = await sys(() => prisma().reconcileDecision.findFirstOrThrow({ where: { recordId } }));
      expect(stored).toMatchObject({ decision: 'record_only', currentUse: 'no' });
      expect(stored.currentUseAt).toEqual(clock);
      const course = (await as(a).get(`/courses/${no.body.data.results[0].courseId}`)).body.data;
      expect(course).toMatchObject({ status: 'INACTIVE', schedule: null, nextDose: null });
      expect((await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data.groups.flatMap((g: any) => g.doses).length).toBe(0);
    });

    it('a Yes (and only a Yes) lets an older prescription be tracked', async () => {
      await seed(a, 'prescription', [med('Testmed A')], { documentDate: '2026-12-09' });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')], { documentDate: '2026-11-01' });
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const res = await confirm(a, recordId, [track(line)]);
      expect(res.body.data.results[0].status).toBe('applied');
      expect((await counts()).courses).toBe(1);
    });

    it('Not sure saves Decide Later and the answer, and changes no tracking', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'decide_later', currentUse: 'not_sure' }]);
      expect(res.body.data.results[0].status).toBe('applied');
      expect((await counts()).courses).toBe(0);
      expect((await reconcileOf(a, recordId)).medicines[0].decision).toMatchObject({ decision: 'decide_later', currentUse: 'not_sure' });
    });
  });

  describe('D5: Record Only and Decide Later are stored decisions', () => {
    it('Record Only makes an INACTIVE "Prescribed, not started" course that shows in History and can later be started from the same line', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const rec = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }]);
      const courseId = rec.body.data.results[0].courseId;
      const hist = (await as(a).get('/courses?tab=history')).body.data.courses;
      expect(hist.map((c: any) => [c.id, c.historySection, c.status])).toEqual([[courseId, 'prescribed_not_started', 'INACTIVE']]);
      expect(await counts()).toMatchObject({ courses: 1, versions: 0, intakes: 0 });
      // Same line, same choice: nothing more. A different choice that would duplicate or undo is refused.
      expect((await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }])).body.data.results[0].status).toBe('unchanged');
      expect((await confirm(a, recordId, [{ lineId: line.lineId, decision: 'decide_later' }])).body.data.results[0]).toMatchObject({ status: 'conflict', code: 'ALREADY_APPLIED' });
      // Review Medicines later: the same course starts, no second course is made.
      const fresh = (await reconcileOf(a, recordId)).medicines[0];
      const go = await confirm(a, recordId, [track(fresh, { times: ['08:00'] })]);
      expect(go.body.data.results[0]).toMatchObject({ status: 'applied', courseId });
      expect(await counts()).toMatchObject({ courses: 1, versions: 1 });
      expect((await as(a).get(`/courses/${courseId}`)).body.data.status).toBe('ACTIVE');
    });

    it('Decide Later is stored and can be replaced', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      await confirm(a, recordId, [{ lineId: line.lineId, decision: 'decide_later' }]);
      expect((await reconcileOf(a, recordId)).progress).toEqual({ total: 1, decided: 0 });
      const fresh = (await reconcileOf(a, recordId)).medicines[0];
      expect(fresh.decision.decision).toBe('decide_later');
      expect((await confirm(a, recordId, [track(fresh)])).body.data.results[0].status).toBe('applied');
    });
  });

  describe('idempotent confirm (D3)', () => {
    it('the same key and request is the same answer and never a second course, schedule or task', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A'), test_('HbA1c test')]);
      const data = await reconcileOf(a, recordId);
      const decisions = [track(data.medicines[0]), { lineId: data.tests[0].lineId, decision: 'add_to_plan', aroundDate: '2027-03-01' }];
      const first = await confirm(a, recordId, decisions, 'retry-key-0001');
      const second = await confirm(a, recordId, decisions, 'retry-key-0001');
      expect(first.body.data.replayed).toBe(false);
      expect(second.body.data).toEqual({ ...first.body.data, replayed: true });
      expect(await counts()).toMatchObject({ courses: 1, versions: 1, tasks: 1, intakes: 0 });
      // A new key for the same decisions finds them already in place.
      const third = await confirm(a, recordId, decisions, 'retry-key-0002');
      expect(third.body.data.results.map((r: any) => r.status)).toEqual(['unchanged', 'unchanged']);
      expect(await counts()).toMatchObject({ courses: 1, versions: 1, tasks: 1 });
    });

    it('a key reused for a different request is refused', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      expect((await confirm(a, recordId, [{ lineId: line.lineId, decision: 'decide_later' }], 'same-key-0001')).status).toBe(200);
      const other = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }], 'same-key-0001');
      expect(other.status).toBe(409);
      expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('two taps at once make one course', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const body = { idempotencyKey: 'double-tap-001', decisions: [track(line)] };
      const [x, y] = await Promise.all([as(a).post(`/records/${recordId}/reconcile/confirm`, body), as(a).post(`/records/${recordId}/reconcile/confirm`, body)]);
      expect([x.status, y.status].sort()).toEqual(expect.arrayContaining([200]));
      expect((await counts()).courses).toBe(1);
    });

    it('requires a key and refuses unknown keys, including a patientProfileId (rule 3)', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const d = [{ lineId: line.lineId, decision: 'decide_later' }];
      expect((await as(a).post(`/records/${recordId}/reconcile/confirm`, { decisions: d })).status).toBe(400);
      expect((await as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: 'short', decisions: d })).status).toBe(400);
      expect((await as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: 'key-ok-00001', decisions: d, patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: 'key-ok-00002', decisions: [{ ...d[0], patientProfileId: b.patientProfileId }] })).status).toBe(400);
      expect((await as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: 'key-ok-00003', decisions: [{ lineId: line.lineId, decision: 'track', schedule: { times: ['09:00'], extra: 1 }, basis: line.basis }] })).status).toBe(400);
      expect((await counts()).decisions).toBe(0);
    });
  });

  describe('recheck: what changed meanwhile reopens, nothing is overwritten', () => {
    it('a course added on another device makes the line a conflict; the other lines still apply', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A'), med('Testmed B')]);
      const data = await reconcileOf(a, recordId);
      // Meanwhile, elsewhere: Testmed A is started by hand.
      const mine = await makeCourse(a, { nameAsWritten: 'Testmed A' }, { times: ['07:00'] });
      const res = await confirm(a, recordId, [track(lineByName(data, 'Testmed A')), track(lineByName(data, 'Testmed B'))]);
      expect(res.body.data.results.map((r: any) => [r.status, r.code])).toEqual([['conflict', 'MEDICINES_CHANGED'], ['applied', undefined]]);
      expect(res.body.data).toMatchObject({ allApplied: false, needsReview: [lineByName(data, 'Testmed A').lineId] });
      expect(res.body.data.summary).toMatchObject({ applied: 1, conflicts: 1 });
      // Nothing was overwritten or added for the conflicted line; the course made elsewhere is as it was.
      const names = (await sys(() => prisma().course.findMany({ orderBy: { createdAt: 'asc' } }))).map((c) => c.nameAsWritten);
      expect(names).toEqual(['Testmed A', 'Testmed B']);
      expect((await as(a).get(`/courses/${mine.id}`)).body.data.schedule.times).toEqual(['07:00']);
      // Reopened: the same line now shows the course it conflicted with.
      const again = lineByName(await reconcileOf(a, recordId), 'Testmed A');
      expect(again.labels.map((l: any) => l.code)).toContain('timing_different');
      expect(again.decision).toBeNull();
    });

    it('a course paused or changed meanwhile is a conflict for a change or a restart', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Testmed A' }, { times: ['08:00'] });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { frequency: 'twice a day' })]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed A');
      await as(a).post(`/courses/${c.id}/pause`, { reason: 'x' });
      const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'change', basis: line.basis, courseId: c.id, schedule: { times: ['08:00', '20:00'] } }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'conflict', code: 'MEDICINES_CHANGED' });
      expect((await sys(() => prisma().scheduleVersion.count()))).toBe(1);
    });

    it('a reaction recorded meanwhile cannot be tracked over', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED' });
      const res = await confirm(a, recordId, [track(line)]);
      expect(res.body.data.results[0].status).toBe('conflict');
      expect((await counts()).courses).toBe(0);
    });
  });

  describe('partial failure', () => {
    it('lists each line: the ones that worked stay, the rest are named with a reason, and "all done" is never claimed', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A'), med('Testmed B'), med('Testmed C')]);
      const data = await reconcileOf(a, recordId);
      const [la, lb, lc] = ['Testmed A', 'Testmed B', 'Testmed C'].map((n) => lineByName(data, n));
      const res = await confirm(a, recordId, [
        track(la),
        { lineId: crypto.randomUUID(), decision: 'decide_later' },
        { lineId: lb.lineId, decision: 'link', basis: lb.basis, courseId: crypto.randomUUID() },
        { lineId: lc.lineId, decision: 'record_only' },
      ]);
      expect(res.status).toBe(200);
      expect(res.body.data.results.map((r: any) => [r.status, r.code])).toEqual([['applied', undefined], ['rejected', 'LINE_NOT_FOUND'], ['rejected', 'DECISION_NOT_ALLOWED'], ['applied', undefined]]);
      expect(res.body.data.allApplied).toBe(false);
      expect(res.body.data.summary).toEqual({ applied: 2, unchanged: 0, conflicts: 0, rejected: 2, failed: 0 });
      expect(await counts()).toMatchObject({ courses: 2, decisions: 2 });
    });
  });

  describe('change, restart and new course keep history', () => {
    it('a change adds a schedule version from the chosen date, updates the dose and keeps the earlier details and doses', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Testmed A', strength: '250 mg' }, { times: ['08:00'] });
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken', actualAt: ist('2026-12-11', '08:05').toISOString(), scheduledDate: '2026-12-11', scheduledTime: '08:00' }).catch(() => undefined);
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { strength: '500 mg', frequency: 'twice a day' })]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed A');
      expect(line.labels.map((l: any) => l.code)).toEqual(['dose_different', 'timing_different']);
      // A start in the past is refused.
      
      const past = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'change', basis: line.basis, courseId: c.id, schedule: { times: ['09:00'], startDate: '2026-12-01' } }]);
      expect(past.body.data.results[0].status).toBe('rejected');
      const intakesBefore = (await counts()).intakes;
      const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'change', basis: line.basis, courseId: c.id, schedule: { times: ['08:00', '20:00'], startDate: '2026-12-15' } }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'applied', courseId: c.id });
      const after = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(after.strength).toBe('500 mg');
      expect(after.scheduleVersions.map((v: any) => [v.version, v.times])).toEqual([[1, ['08:00']], [2, ['08:00', '20:00']]]);
      expect(after.scheduleVersions[1]).toMatchObject({ startDate: '2026-12-15' });
      expect(new Date(after.scheduleVersions[1].effectiveFrom)).toEqual(ist('2026-12-15', '00:00'));
      expect(after.earlierDetails.map((d: any) => d.strength)).toEqual(['250 mg']);
      expect((await counts()).intakes).toBe(intakesBefore);
    });

    it('restart resumes a paused course with the times the person chose; it never restarts by itself', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Testmed P' });
      await as(a).post(`/courses/${c.id}/pause`, { reason: 'x' });
      const { recordId } = await seed(a, 'prescription', [med('Testmed P')]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed P');
      // Looking at it and doing nothing leaves it paused.
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('PAUSED');
      await confirm(a, recordId, [{ lineId: line.lineId, decision: 'keep_existing' }]);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('PAUSED');
      const fresh = lineByName(await reconcileOf(a, recordId), 'Testmed P');
      const res = await confirm(a, recordId, [{ lineId: fresh.lineId, decision: 'restart', basis: fresh.basis, courseId: c.id, schedule: { times: ['10:00'] } }]);
      expect(res.body.data.results[0].status).toBe('applied');
      const after = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(after).toMatchObject({ status: 'ACTIVE', pausedSince: null });
      expect(after.scheduleVersions.map((v: any) => v.times)).toEqual([['08:00', '20:00'], ['10:00']]);
    });

    it('a new course after a stopped one is separate and linked back; the old one is unchanged', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Testmed S' });
      await as(a).post(`/courses/${c.id}/stop`, { reason: 'finished' });
      const { recordId } = await seed(a, 'prescription', [med('Testmed S')]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed S');
      expect(line.currentUse.needed).toBe(true);
      const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'new_course', basis: line.basis, courseId: c.id, currentUse: 'yes', schedule: { times: ['09:00'] } }]);
      const made = (await as(a).get(`/courses/${res.body.data.results[0].courseId}`)).body.data;
      expect(made).toMatchObject({ status: 'ACTIVE', previousCourseId: c.id });
      expect((await as(a).get(`/courses/${c.id}`)).body.data).toMatchObject({ status: 'DISCONTINUED', stopReason: 'finished' });
    });

    it('link and keep existing change nothing on the course and add no reminder', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Testmed A' }, { times: ['08:00', '20:00'] });
      const before = (await as(a).get(`/courses/${c.id}`)).body.data;
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed A');
      expect(line.labels.map((l: any) => l.code)).toEqual(['already_tracked']);
      const res = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'link', basis: line.basis, courseId: c.id }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'applied', courseId: c.id });
      expect((await as(a).get(`/courses/${c.id}`)).body.data).toEqual(before);
      expect(await counts()).toMatchObject({ courses: 1, versions: 1, intakes: 0 });
    });

    it('"This is the same as..." compares with a medicine the person chose, and it is information only', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Brand Testmed', strength: '500 mg' }, { times: ['08:00'] });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      const line = lineByName(await reconcileOf(a, recordId), 'Testmed A');
      expect(line.matches).toEqual([]);
      const cmp = await as(a).get(`/records/${recordId}/reconcile/compare?lineId=${line.lineId}&courseId=${c.id}`);
      expect(cmp.status).toBe(200);
      expect(cmp.body.data).toMatchObject({ courseId: c.id, differences: ['frequency'], now: { nameAsWritten: 'Brand Testmed' } });
      expect((await counts()).decisions).toBe(0);
    });
  });

  describe('allergy match blocks tracking (D8), and uses the one shared matcher', () => {
    it('labels the line first, offers only Record Only and Decide Later, refuses a track, and keeps Suspected and Confirmed apart', async () => {
      await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED', reactions: [{ whatHappened: 'Rash', severity: 'SEVERE', when: { year: 2020, month: 4 }, whatWasDone: 'STOPPED_IT' }] });
      await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed', kind: 'SIDE_EFFECT', certainty: 'SUSPECTED', reactions: [{ whatHappened: 'Nausea' }] });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A 500 mg')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      expect(line.labels[0].code).toBe('reaction_on_record');
      expect(line.labels.map((l: any) => l.code)).toEqual(['reaction_on_record', 'new']);
      expect(line.allowedDecisions).toEqual(['record_only', 'decide_later']);
      expect(line.reaction.trackAvailable).toBe(false);
      const certainties = line.reaction.entries.map((e: any) => [e.allergenAsTyped, e.kind, e.certainty]).sort();
      // Two entries, each with its own kind and how sure: never one merged label.
      expect(certainties).toEqual([['Testmed A', 'ALLERGY', 'CONFIRMED'], ['Testmed', 'SIDE_EFFECT', 'SUSPECTED']]);
      expect(line.reaction.entries.find((e: any) => e.allergenAsTyped === 'Testmed A')).toMatchObject({ mostSevere: 'SEVERE', reactions: [{ whatHappened: 'Rash', whenYear: 2020, whenMonth: 4, whatWasDone: 'STOPPED_IT' }] });
      const res = await confirm(a, recordId, [track(line)]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'REACTION_ON_RECORD' });
      expect((await counts()).courses).toBe(0);
      // Record Only is still allowed, and the Phase 6 flag on the course comes from the same matcher.
      const rec = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }]);
      expect(rec.body.data.results[0].status).toBe('applied');
      const course = (await as(a).get(`/courses/${rec.body.data.results[0].courseId}`)).body.data;
      expect(course.reactionOnRecord).toBe(true);
      expect(course.reactionDetails.map((r: any) => [r.kind, r.certainty]).sort()).toEqual([['ALLERGY', 'CONFIRMED'], ['SIDE_EFFECT', 'SUSPECTED']]);
    });

    it("another patient's allergy never labels my line, and a removed allergy stops the label", async () => {
      await as(b).post('/patient/allergies', { allergenAsTyped: 'Testmed A' });
      const mine = await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed A' });
      const { recordId } = await seed(a, 'prescription', [med('Testmed A')]);
      expect((await reconcileOf(a, recordId)).medicines[0].labels[0].code).toBe('reaction_on_record');
      await as(a).del(`/patient/allergies/${mine.body.data.id}`);
      expect((await reconcileOf(a, recordId)).medicines[0].labels.map((l: any) => l.code)).toEqual(['new']);
      await as(a).post(`/patient/allergies/${mine.body.data.id}/restore`);
      expect((await reconcileOf(a, recordId)).medicines[0].labels[0].code).toBe('reaction_on_record');
    });
  });

  describe('stop and hold instructions (S-RX-04 v1.1)', () => {
    const hospital = (changes: string[], meds: ItemSpec[] = []) =>
      seed(a, 'hospitalization', [...meds, ...changes.map((t) => ({ group: 'medicine_changes', kind: 'medicine_change', fields: { text: t } }))], { documentDate: '2026-11-07' });

    it('a stop is a card, changes nothing until confirmed, then discontinues from the date with the source as the reason; history stays', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Aspirin', strength: '75 mg' }, { times: ['21:00'] });
      const { recordId } = await hospital(['Stop Aspirin']);
      const data = await reconcileOf(a, recordId);
      const card = data.changes[0];
      expect(card).toMatchObject({ instruction: 'Stop Aspirin', action: 'stop', matchState: 'matched', course: { courseId: c.id }, defaultFromDate: '2026-12-11' });
      expect(card.labels.map((l: any) => l.code)).toEqual(['summary_says_stop']);
      expect(card.allowedDecisions).toEqual(['stop', 'keep_existing', 'record_only', 'decide_later']);
      expect(card.suggestedReason).toBe('As per discharge summary, 7 Nov 2026');
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('ACTIVE');
      const res = await confirm(a, recordId, [{ lineId: card.lineId, decision: 'stop', basis: card.basis, courseId: c.id, fromDate: '2026-12-11' }]);
      expect(res.body.data.results[0].status).toBe('applied');
      const after = (await as(a).get(`/courses/${c.id}`)).body.data;
      expect(after).toMatchObject({ status: 'DISCONTINUED', stoppedOn: '2026-12-11', stopReason: 'As per discharge summary, 7 Nov 2026' });
      // The stop is idempotent per line: a second tap is a no-op.
      expect((await confirm(a, recordId, [{ lineId: card.lineId, decision: 'stop', basis: card.basis, courseId: c.id }])).body.data.results[0].status).toBe('unchanged');
    });

    it('a hold pauses with no resume date and never restarts by itself', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Metformin' });
      const { recordId } = await hospital(['Hold Metformin until review']);
      const card = (await reconcileOf(a, recordId)).changes[0];
      expect(card).toMatchObject({ action: 'hold', medicineAsWritten: 'Metformin', instruction: 'Hold Metformin until review' });
      expect(card.allowedDecisions).toEqual(['pause', 'keep_existing', 'record_only', 'decide_later']);
      await confirm(a, recordId, [{ lineId: card.lineId, decision: 'pause', basis: card.basis, courseId: c.id }]);
      clock = ist('2027-02-01', '10:00');
      expect((await as(a).get(`/courses/${c.id}`)).body.data).toMatchObject({ status: 'PAUSED', pausedSince: '2026-12-11' });
    });

    it('keep as is saves the instruction in the record and changes nothing', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Aspirin' });
      const { recordId } = await hospital(['Stop Aspirin']);
      const card = (await reconcileOf(a, recordId)).changes[0];
      await confirm(a, recordId, [{ lineId: card.lineId, decision: 'keep_existing' }]);
      expect((await as(a).get(`/courses/${c.id}`)).body.data.status).toBe('ACTIVE');
      expect((await reconcileOf(a, recordId)).changes[0].decision.decision).toBe('keep_existing');
    });

    it('an uncertain name asks which medicine; an untracked name with nothing tracked is an info row; already stopped is an info row', async () => {
      const aspirin = await makeCourse(a, { nameAsWritten: 'Aspirin' });
      const done = await makeCourse(a, { nameAsWritten: 'Testmed S' });
      await as(a).post(`/courses/${done.id}/stop`, { reason: 'x' });
      const { recordId } = await hospital(['Stop Ecosprin', 'Stop Testmed S']);
      const cards = (await reconcileOf(a, recordId)).changes;
      expect(cards[0]).toMatchObject({ matchState: 'ask', course: null });
      expect(cards[0].candidates.map((c: any) => c.courseId)).toEqual([aspirin.id]);
      expect(cards[1]).toMatchObject({ matchState: 'already_stopped' });
      // Never matched on its own: a stop without choosing which medicine is refused.
      const res = await confirm(a, recordId, [{ lineId: cards[0].lineId, decision: 'stop', basis: cards[0].basis }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'COURSE_NOT_FOUND' });
      expect((await as(a).get(`/courses/${aspirin.id}`)).body.data.status).toBe('ACTIVE');
      // The person chooses: now it applies.
      const chosen = await confirm(a, recordId, [{ lineId: cards[0].lineId, decision: 'stop', basis: cards[0].basis, courseId: aspirin.id }]);
      expect(chosen.body.data.results[0].status).toBe('applied');
    });

    it('with nothing tracked an instruction for an untracked medicine is "not tracked" and nothing changes', async () => {
      const { recordId } = await hospital(['Stop Pantoprazole']);
      const card = (await reconcileOf(a, recordId)).changes[0];
      expect(card.matchState).toBe('not_tracked');
      expect(card.allowedDecisions).toEqual(['keep_existing', 'record_only', 'decide_later']);
    });

    it('instructions that disagree (also a discharge medicine) need "I have checked with my doctor"', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Aspirin' });
      const { recordId } = await hospital(['Stop Aspirin'], [med('Aspirin')]);
      const data = await reconcileOf(a, recordId);
      const card = data.changes[0];
      expect(card.labels.map((l: any) => l.code)).toEqual(['instructions_disagree', 'summary_says_stop']);
      expect(card.requires.checkedWithDoctor).toBe(true);
      const refused = await confirm(a, recordId, [{ lineId: card.lineId, decision: 'stop', basis: card.basis, courseId: c.id }]);
      expect(refused.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'DOCTOR_CHECK_REQUIRED' });
      const ok = await confirm(a, recordId, [{ lineId: card.lineId, decision: 'stop', basis: card.basis, courseId: c.id, checkedWithDoctor: true }]);
      expect(ok.body.data.results[0].status).toBe('applied');
    });

    it('a stop that another device already made reopens the card and is not applied twice', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Aspirin' });
      const { recordId } = await hospital(['Stop Aspirin']);
      const card = (await reconcileOf(a, recordId)).changes[0];
      await as(a).post(`/courses/${c.id}/stop`, { reason: 'elsewhere' });
      const res = await confirm(a, recordId, [{ lineId: card.lineId, decision: 'stop', basis: card.basis, courseId: c.id }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'conflict' });
      expect((await as(a).get(`/courses/${c.id}`)).body.data.stopReason).toBe('elsewhere');
    });

    it('explicit stop or hold wording in a consultation note counts; "continue" and a mention do not', async () => {
      await makeCourse(a, { nameAsWritten: 'Aspirin' });
      const { recordId } = await seed(a, 'consultation', [
        { group: 'notes', kind: 'advice', fields: { text: 'Stop Aspirin' } },
        { group: 'notes', kind: 'advice', fields: { text: 'Continue other medicines' } },
        { group: 'notes', kind: 'advice', fields: { text: 'Aspirin may upset the stomach' } },
        { group: 'notes', kind: 'advice', state: 'needs_check', fields: { text: 'Stop Metformin' } },
      ]);
      const data = await reconcileOf(a, recordId);
      expect(data.changes.map((c: any) => c.instruction)).toEqual(['Stop Aspirin']);
    });
  });

  describe('tests and follow-ups become tasks (D7)', () => {
    it('add to plan makes one planned task, the same recommendation on another record links instead of duplicating, and nothing is booked or done', async () => {
      const r1 = await seed(a, 'prescription', [test_('HbA1c test', 'after 3 months')]);
      const r2 = await seed(a, 'prescription', [test_('HbA1c  test')]);
      const d1 = await reconcileOf(a, r1.recordId);
      const res = await confirm(a, r1.recordId, [{ lineId: d1.tests[0].lineId, decision: 'add_to_plan', aroundDate: '2027-03-01', reminder: true }]);
      expect(res.body.data.results[0]).toMatchObject({ status: 'applied', alreadyPlanned: false });
      const taskId = res.body.data.results[0].taskId;
      const listed = (await as(a).get(`/records/${r1.recordId}/tasks`)).body.data;
      expect(listed).toEqual([expect.objectContaining({ id: taskId, title: 'HbA1c test', kind: 'test', aroundDate: '2027-03-01', reminderRequested: true, status: 'planned', recordId: r1.recordId })]);
      expect(JSON.stringify(listed)).not.toMatch(/done|booked|completed/i);
      // The second record already shows it as planned and links to the same task.
      const d2 = await reconcileOf(a, r2.recordId);
      expect(d2.tests[0]).toMatchObject({ alreadyPlanned: true, task: { id: taskId, status: 'planned' } });
      const res2 = await confirm(a, r2.recordId, [{ lineId: d2.tests[0].lineId, decision: 'add_to_plan' }]);
      expect(res2.body.data.results[0]).toMatchObject({ status: 'applied', taskId, alreadyPlanned: true });
      expect((await counts()).tasks).toBe(1);
      expect((await as(a).get('/tasks')).body.data.map((t: any) => t.id)).toEqual([taskId]);
      // Record Only and Decide Later make no task.
      const r3 = await seed(a, 'prescription', [test_('Testmed lipid test')]);
      const d3 = await reconcileOf(a, r3.recordId);
      await confirm(a, r3.recordId, [{ lineId: d3.tests[0].lineId, decision: 'record_only' }]);
      expect((await counts()).tasks).toBe(1);
    });

    it('an injection or vaccine is "Prescribed, not given yet": a task at most, never a course, never given', async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed Vaccine', { form: 'injection', frequency: 'once' })]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      expect(line.labels.map((l: any) => l.code)).toEqual(['prescribed_not_given_yet']);
      expect((await confirm(a, recordId, [track(line)])).body.data.results[0].status).toBe('rejected');
      const rec = await confirm(a, recordId, [{ lineId: line.lineId, decision: 'record_only' }]);
      expect(rec.body.data.results[0].status).toBe('applied');
      expect(await counts()).toMatchObject({ courses: 0, intakes: 0 });
    });

    it('a task can be taken off the plan; another patient cannot see or cancel it', async () => {
      const { recordId } = await seed(a, 'prescription', [test_('HbA1c test')]);
      const d = await reconcileOf(a, recordId);
      const res = await confirm(a, recordId, [{ lineId: d.tests[0].lineId, decision: 'add_to_plan' }]);
      const taskId = res.body.data.results[0].taskId;
      expect((await as(b).get('/tasks')).body.data).toEqual([]);
      expect((await as(b).del(`/tasks/${taskId}`)).status).toBe(404);
      expect((await as(a).del(`/tasks/${taskId}`)).status).toBe(204);
      expect((await as(a).get('/tasks')).body.data).toEqual([]);
      expect((await as(a).del(`/tasks/${taskId}`)).status).toBe(404);
      expect((await sys(() => prisma().recordTask.findUniqueOrThrow({ where: { id: taskId } }))).status).toBe('cancelled');
    });
  });

  describe('identity and cross-patient access (rules 3, 4)', () => {
    it("another patient's record, line and course are 404 or refused, and nothing changes", async () => {
      const { recordId } = await seed(a, 'prescription', [med('Testmed A'), test_('HbA1c test')]);
      const line = (await reconcileOf(a, recordId)).medicines[0];
      const mine = await makeCourse(a, { nameAsWritten: 'Testmed Other' });
      expect((await as(b).get(`/records/${recordId}/reconcile`)).status).toBe(404);
      expect((await as(b).get(`/records/${recordId}/tasks`)).status).toBe(404);
      expect((await as(b).get(`/records/${recordId}/reconcile/compare?lineId=${line.lineId}&courseId=${mine.id}`)).status).toBe(404);
      expect((await confirm(b, recordId, [{ lineId: line.lineId, decision: 'decide_later' }])).status).toBe(404);
      expect((await as(a).get(`/records/not-a-uuid/reconcile`)).status).toBe(404);
      expect((await counts()).decisions).toBe(0);
      // B's own record: A's line and A's course are not reachable.
      const bRec = await seed(b, 'prescription', [med('Testmed B')]);
      const bLine = (await reconcileOf(b, bRec.recordId)).medicines[0];
      const foreignLine = await confirm(b, bRec.recordId, [{ lineId: line.lineId, decision: 'decide_later' }]);
      expect(foreignLine.body.data.results[0]).toMatchObject({ status: 'rejected', code: 'LINE_NOT_FOUND' });
      const foreignCourse = await confirm(b, bRec.recordId, [{ lineId: bLine.lineId, decision: 'link', basis: bLine.basis, courseId: mine.id }]);
      expect(foreignCourse.body.data.results[0].status).toBe('rejected');
      expect((await sys(() => prisma().reconcileDecision.count()))).toBe(0);
    });

    it("A's saved records and courses never change what B sees on a line", async () => {
      await makeCourse(a, { nameAsWritten: 'Testmed A' });
      await as(a).post('/patient/allergies', { allergenAsTyped: 'Testmed A' });
      const { recordId } = await seed(b, 'prescription', [med('Testmed A')]);
      expect((await reconcileOf(b, recordId)).medicines[0].labels.map((l: any) => l.code)).toEqual(['new']);
    });
  });

  describe('audit (rule 8)', () => {
    it('rows hold codes and ids only: no medicine name, dose, time, reason or task title', async () => {
      const c = await makeCourse(a, { nameAsWritten: 'Aspirin Secret' });
      const { recordId } = await seed(a, 'hospitalization', [
        med('Testmed Secret 500 mg', { instructions: 'private-instruction' }),
        { group: 'medicine_changes', kind: 'medicine_change', fields: { text: 'Stop Aspirin Secret' } },
        { group: 'followups', kind: 'followup', fields: { text: 'Private follow-up title' } },
      ]);
      const data = await reconcileOf(a, recordId);
      await confirm(a, recordId, [
        track(data.medicines[0], { times: ['09:00'] }),
        { lineId: data.changes[0].lineId, decision: 'stop', basis: data.changes[0].basis, courseId: c.id, reason: 'private-reason' },
        { lineId: data.tests[0].lineId, decision: 'add_to_plan', aroundDate: '2027-02-02' },
      ]);
      const rows = await sys(() => prisma().auditEvent.findMany({ orderBy: { createdAt: 'asc' } }));
      const codes = rows.map((r) => r.action);
      expect(codes).toEqual(expect.arrayContaining(['RECONCILE_TRACKED', 'RECONCILE_STOPPED', 'TASK_ADDED', 'RECONCILE_CONFIRMED', 'RECONCILE_CURRENT_USE_ANSWERED']));
      const blob = JSON.stringify(rows);
      for (const secret of ['Secret', 'private', '09:00', '2027-02-02', 'Private follow-up']) expect(blob).not.toContain(secret);
      for (const r of rows) expect(Object.keys(r).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
    });
  });

  describe('no intake entries, ever (rules 14, 15)', () => {
    it('no decision of any kind writes an intake entry, and no dose is Taken', async () => {
      const c1 = await makeCourse(a, { nameAsWritten: 'Testmed A' }, { times: ['08:00'] });
      const c2 = await makeCourse(a, { nameAsWritten: 'Testmed P' });
      await as(a).post(`/courses/${c2.id}/pause`, {});
      const c3 = await makeCourse(a, { nameAsWritten: 'Testmed S' });
      await as(a).post(`/courses/${c3.id}/stop`, {});
      const { recordId } = await seed(a, 'prescription', [med('Testmed A', { frequency: 'twice a day' }), med('Testmed P'), med('Testmed S'), med('Testmed New'), med('Testmed Rec'), test_('Testmed test')]);
      const d = await reconcileOf(a, recordId);
      await confirm(a, recordId, [
        { lineId: lineByName(d, 'Testmed A').lineId, decision: 'change', basis: lineByName(d, 'Testmed A').basis, courseId: c1.id, schedule: { times: ['08:00', '20:00'] } },
        { lineId: lineByName(d, 'Testmed P').lineId, decision: 'restart', basis: lineByName(d, 'Testmed P').basis, courseId: c2.id, schedule: { times: ['09:00'] } },
        { lineId: lineByName(d, 'Testmed S').lineId, decision: 'new_course', basis: lineByName(d, 'Testmed S').basis, courseId: c3.id, currentUse: 'yes', schedule: { times: ['09:00'] } },
        track(lineByName(d, 'Testmed New')),
        { lineId: lineByName(d, 'Testmed Rec').lineId, decision: 'record_only' },
        { lineId: d.tests[0].lineId, decision: 'add_to_plan' },
      ]);
      expect((await counts()).intakes).toBe(0);
      clock = ist('2026-12-20', '23:00');
      const today = (await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data;
      expect(today.groups.flatMap((g: any) => g.doses).every((x: any) => x.status === 'NOT_CONFIRMED' || x.status === 'UPCOMING' || x.status === 'DUE_NOW')).toBe(true);
      expect((await counts()).intakes).toBe(0);
    });
  });

  describe('PR-02 allergy detail', () => {
    const post = (body: object, p: TestPatient = a) => as(p).post('/patient/allergies', body);

    it('keeps kind and how sure apart, several reactions per entry, notes and source', async () => {
      const rec = await seed(a, 'hospitalization', [med('Testmed A')]);
      const res = await post({
        allergenAsTyped: 'Penicillin', matchedName: 'Penicillin', kind: 'ALLERGY', certainty: 'CONFIRMED', notes: 'told by Dr Test', sourceRecordId: rec.recordId,
        reactions: [{ whatHappened: 'Rash', severity: 'MILD', when: { year: 2015 } }, { whatHappened: 'Swelling', severity: 'SEVERE', when: { year: 2020, month: 6 }, whatWasDone: 'HOSPITAL_VISIT' }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data).toMatchObject({
        kind: 'ALLERGY', certainty: 'CONFIRMED', howSureAnswered: true, notes: 'told by Dr Test', source: 'DOCUMENT', sourceRecordId: rec.recordId, editedFromDocument: false, mostSevere: 'SEVERE', category: 'MEDICINE',
      });
      expect(res.body.data.reactions).toHaveLength(2);
      expect(res.body.data.reactions.map((r: any) => [r.whatHappened, r.when, r.whatWasDone]).sort()).toEqual([['Rash', { year: 2015, month: null }, null], ['Swelling', { year: 2020, month: 6 }, 'HOSPITAL_VISIT']]);
      // Editing an entry that came from a document keeps the source and marks it edited by the person.
      const edited = await as(a).patch(`/patient/allergies/${res.body.data.id}`, { notes: 'edited by me' });
      expect(edited.body.data).toMatchObject({ source: 'DOCUMENT', editedFromDocument: true, notes: 'edited by me' });
    });

    it('never assumes: an entry with no answer is Suspected, "not answered", and kind Not sure; Confirmed only when said', async () => {
      const res = await post({ allergenAsTyped: 'Testmed Z' });
      expect(res.body.data).toMatchObject({ kind: 'NOT_SURE', certainty: 'SUSPECTED', howSureAnswered: false, source: 'ADDED_BY_YOU', reactions: [], mostSevere: null });
      const set = await as(a).patch(`/patient/allergies/${res.body.data.id}`, { certainty: 'CONFIRMED' });
      expect(set.body.data).toMatchObject({ certainty: 'CONFIRMED', howSureAnswered: true, kind: 'NOT_SURE' });
    });

    it('the same name is never listed twice: a second add is refused with the existing entry, or joins it as a new reaction; Suspected and Confirmed are not merged', async () => {
      const first = await post({ allergenAsTyped: 'Penicillin', kind: 'ALLERGY', certainty: 'SUSPECTED', reactions: [{ whatHappened: 'Rash' }] });
      const dup = await post({ allergenAsTyped: ' penicillin ', reactions: [{ whatHappened: 'Itching' }] });
      expect(dup.status).toBe(409);
      expect(dup.body.error).toMatchObject({ code: 'ALLERGY_ALREADY_LISTED', details: { existingId: first.body.data.id } });
      const differs = await post({ allergenAsTyped: 'Penicillin', certainty: 'CONFIRMED', mergeIntoExisting: true, reactions: [{ whatHappened: 'Itching' }] });
      expect(differs.status).toBe(409);
      expect(differs.body.error.code).toBe('ALLERGY_DIFFERS');
      const merged = await post({ allergenAsTyped: 'PENICILLIN', mergeIntoExisting: true, reactions: [{ whatHappened: 'Itching', severity: 'MODERATE' }] });
      expect(merged.status).toBe(200);
      expect(merged.body.data).toMatchObject({ id: first.body.data.id, certainty: 'SUSPECTED', kind: 'ALLERGY' });
      expect(merged.body.data.reactions.map((r: any) => r.whatHappened).sort()).toEqual(['Itching', 'Rash']);
      expect((await as(a).get('/patient/health-profile')).body.data.allergies).toHaveLength(1);
      // Another patient's list has no say.
      expect((await post({ allergenAsTyped: 'Penicillin' }, b)).status).toBe(201);
    });

    it('adds, edits and removes a reaction on an entry; another patient gets 404', async () => {
      const e = await post({ allergenAsTyped: 'Latex' });
      const added = await as(a).post(`/patient/allergies/${e.body.data.id}/reactions`, { whatHappened: 'Hives', severity: 'MODERATE', whatWasDone: 'NOTHING' });
      expect(added.status).toBe(201);
      const rid = added.body.data.reactions[0].id;
      const edited = await as(a).patch(`/patient/allergies/${e.body.data.id}/reactions/${rid}`, { when: { year: 2019, month: 3 } });
      expect(edited.body.data.reactions[0]).toMatchObject({ whatHappened: 'Hives', when: { year: 2019, month: 3 } });
      expect((await as(b).patch(`/patient/allergies/${e.body.data.id}/reactions/${rid}`, { whatHappened: 'x' })).status).toBe(404);
      expect((await as(b).post(`/patient/allergies/${e.body.data.id}/reactions`, { whatHappened: 'x' })).status).toBe(404);
      expect((await as(a).post(`/patient/allergies/${e.body.data.id}/reactions`, {})).status).toBe(400);
      expect((await as(a).post(`/patient/allergies/${e.body.data.id}/reactions`, { when: { month: 3 } })).status).toBe(400);
      const gone = await as(a).del(`/patient/allergies/${e.body.data.id}/reactions/${rid}`);
      expect(gone.body.data.reactions).toEqual([]);
      expect((await as(a).del(`/patient/allergies/${e.body.data.id}/reactions/${rid}`)).status).toBe(404);
    });

    it('removing keeps history and a reason, lists in Removed, stops warnings, and Restore brings it back; removing the last returns the question to not answered', async () => {
      const e = await post({ allergenAsTyped: 'Testmed A', kind: 'SIDE_EFFECT', reactions: [{ whatHappened: 'Nausea' }] });
      const del = await as(a).del(`/patient/allergies/${e.body.data.id}`, { reason: 'RULED_OUT' });
      expect(del.status).toBe(204);
      const profile = (await as(a).get('/patient/health-profile')).body.data;
      expect(profile.allergies).toEqual([]);
      expect(profile.allergyStatus).toBeNull();
      const removed = (await as(a).get('/patient/allergies/removed')).body.data;
      expect(removed).toEqual([expect.objectContaining({ id: e.body.data.id, removalReason: 'RULED_OUT', kind: 'SIDE_EFFECT' })]);
      expect(removed[0].reactions).toHaveLength(1);
      expect((await as(b).get('/patient/allergies/removed')).body.data).toEqual([]);
      expect((await as(b).post(`/patient/allergies/${e.body.data.id}/restore`)).status).toBe(404);
      const restored = await as(a).post(`/patient/allergies/${e.body.data.id}/restore`);
      expect(restored.status).toBe(200);
      expect(restored.body.data).toMatchObject({ id: e.body.data.id, kind: 'SIDE_EFFECT' });
      expect((await as(a).get('/patient/allergies/removed')).body.data).toEqual([]);
      expect((await as(a).get('/patient/health-profile')).body.data.allergyStatus).toBe('HAS_ALLERGIES');
      expect((await as(a).post(`/patient/allergies/${e.body.data.id}/restore`)).status).toBe(404);
      expect((await as(a).del(`/patient/allergies/${e.body.data.id}`, { reason: 'bad' })).status).toBe(400);
    });

    it('restore is refused when the same name was added again meanwhile', async () => {
      const e = await post({ allergenAsTyped: 'Latex' });
      await as(a).del(`/patient/allergies/${e.body.data.id}`);
      await post({ allergenAsTyped: 'latex' });
      const res = await as(a).post(`/patient/allergies/${e.body.data.id}/restore`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ALLERGY_ALREADY_LISTED');
    });

    it('the detail has the history, from audit codes, and the medicines with that name; a foreign source record is 404', async () => {
      await makeCourse(a, { nameAsWritten: 'Testmed A 500 mg' });
      const e = await post({ allergenAsTyped: 'Testmed A', kind: 'ALLERGY' });
      await as(a).patch(`/patient/allergies/${e.body.data.id}`, { notes: 'x' });
      const detail = (await as(a).get(`/patient/allergies/${e.body.data.id}`)).body.data;
      expect(detail.history.map((h: any) => h.action)).toEqual(['ALLERGY_CREATED', 'ALLERGY_UPDATED']);
      expect(detail.medicines.map((m: any) => m.nameAsWritten)).toEqual(['Testmed A 500 mg']);
      expect((await as(b).get(`/patient/allergies/${e.body.data.id}`)).status).toBe(404);
      const bRec = await seed(b, 'prescription', [med('Testmed B')]);
      expect((await post({ allergenAsTyped: 'Latex', sourceRecordId: bRec.recordId })).status).toBe(404);
      expect((await post({ allergenAsTyped: 'Latex', patientProfileId: b.patientProfileId })).status).toBe(400);
    });

    it('allergy audit rows hold codes and ids only', async () => {
      const e = await post({ allergenAsTyped: 'Secret-Allergen', reactions: [{ whatHappened: 'Secret-Reaction' }], notes: 'Secret-Note' });
      await as(a).post(`/patient/allergies/${e.body.data.id}/reactions`, { whatHappened: 'Secret-Reaction-2' });
      await as(a).del(`/patient/allergies/${e.body.data.id}`, { reason: 'OTHER' });
      await as(a).post(`/patient/allergies/${e.body.data.id}/restore`);
      const rows = await sys(() => prisma().auditEvent.findMany());
      expect(rows.map((r) => r.action).sort()).toEqual(['ALLERGY_CREATED', 'ALLERGY_DELETED', 'ALLERGY_REACTION_ADDED', 'ALLERGY_RESTORED']);
      expect(JSON.stringify(rows)).not.toContain('Secret');
    });
  });
});

describe('the pure rules of reconcile', () => {
  it('folds names by case, spacing and punctuation only, and sets release words aside', () => {
    expect(matchKey('Testmed-A  500')).toBe(matchKey('testmed a 500'));
    expect(matchKey('Testmed A SR')).toBe(matchKey('Testmed A'));
    expect(matchKey('Testmed A')).not.toBe(matchKey('Testmed B'));
  });

  it('reads how often only when it is said plainly', () => {
    expect(dosesPerDay('twice a day')).toBe(2);
    expect(dosesPerDay('1-0-1')).toBe(2);
    expect(dosesPerDay('once daily')).toBe(1);
    expect(dosesPerDay('three times a day')).toBe(3);
    expect(dosesPerDay('once a week')).toBeNull();
    expect(dosesPerDay('as directed')).toBeNull();
    expect(dosesPerDay(null)).toBeNull();
  });

  it('recognises explicit stop and hold wording only', () => {
    expect(parseChange('Stop Aspirin')).toEqual({ action: 'stop', medicine: 'Aspirin' });
    expect(parseChange('Hold Metformin until review')).toEqual({ action: 'hold', medicine: 'Metformin' });
    expect(parseChange('Do not take Ibuprofen')).toEqual({ action: 'stop', medicine: 'Ibuprofen' });
    expect(parseChange('Continue other medicines')).toBeNull();
    expect(parseChange('Aspirin may be stopped if needed')).toBeNull();
    expect(parseChange('Stop')).toBeNull();
  });

  it('flags tapers and injections from the wording, and compares immediate with extended release as different', () => {
    expect(looksLikeTaper('1 tablet for a week then half')).toBe(true);
    expect(looksLikeTaper('1 tablet twice a day')).toBe(false);
    expect(looksLikeInjection('injection', null, 'Testmed')).toBe(true);
    expect(looksLikeInjection('tablet', 'oral', 'Testmed')).toBe(false);
    const rows = compareRegimen(
      { name: 'Testmed A SR', strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'once a day', route: null, asNeeded: false, release: 'extended' },
      { name: 'Testmed A', strength: '500 mg', form: 'tablet', amount: '1 tablet', route: null, asNeeded: false, dosesPerDay: 1, plainDaily: true },
    );
    expect(rows.find((r) => r.key === 'release')!.state).toBe('different');
    expect(rows.find((r) => r.key === 'route')!.state).toBe('unknown');
  });

  it('cuts the menu down to Record Only and Decide Later for safety labels, and sorts safety labels first', () => {
    const base = { kind: 'medicine' as const, hasLiveMatch: false, primary: 'none' as const, matchingOk: true };
    expect(allowedDecisions({ ...base, labels: ['new'] })).toEqual(['track', 'record_only', 'decide_later']);
    expect(allowedDecisions({ ...base, labels: ['new', 'reaction_on_record'] })).toEqual(['record_only', 'decide_later']);
    expect(allowedDecisions({ ...base, labels: ['changing_dose'] })).toEqual(['record_only', 'decide_later']);
    expect(allowedDecisions({ ...base, labels: ['matching_unavailable'], matchingOk: false })).toEqual(['record_only', 'decide_later']);
    expect(sortLabels([{ code: 'new', kind: 'status' }, { code: 'reaction_on_record', kind: 'safety' }]).map((l) => l.code)).toEqual(['reaction_on_record', 'new']);
  });
});
