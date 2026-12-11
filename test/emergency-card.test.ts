import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

/**
 * Plan v2 Phase 9 T4: the emergency card (EM-01 v1.3, D14, D15, D21). Synthetic data only ("Asha Test", "Testmed ...").
 * The card shows confirmed data only, with the person's choices applied, and never invents a thing.
 */

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time = '10:00') => zonedToInstant(date, time, KOLKATA);
const prisma = () => getPrismaClient();
const CARD = `${API}/patient/emergency-card`;

describe('Plan v2 Phase 9 T4: the emergency card', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    clock = ist('2026-12-11');
    app = createApp({ now: () => clock });
  });
  const at = (date: string, time = '10:00') => {
    clock = ist(date, time);
  };

  const as = (p: TestPatient) => ({
    get: (url = '') => request(app).get(`${CARD}${url}`).set('Authorization', p.token),
    put: (url: string, body: unknown) => request(app).put(`${CARD}${url}`).set('Authorization', p.token).send(body as object),
    post: (url: string, body: unknown = {}) => request(app).post(`${CARD}${url}`).set('Authorization', p.token).send(body as object),
  });
  const card = async (p: TestPatient = a) => {
    const res = await as(p).get();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as any;
  };
  const settings = async (body: unknown, p: TestPatient = a) => {
    const res = await as(p).put('/settings', body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as any;
  };

  // ---- seeding: direct rows, as the person's own entries (synthetic) ----
  async function course(p: TestPatient, name: string, o: { status?: string; source?: string; asNeeded?: boolean; times?: string[]; strength?: string; endDate?: string; startDate?: string; kind?: string; noSchedule?: boolean } = {}) {
    const id = crypto.randomUUID();
    await sys(() =>
      prisma().course.create({
        data: {
          id,
          patientProfileId: p.patientProfileId,
          kind: o.kind ?? 'medicine',
          nameAsWritten: name,
          strength: o.strength ?? null,
          status: o.status ?? 'ACTIVE',
          source: o.source ?? 'ADDED_BY_YOU',
          ...(o.noSchedule
            ? {}
            : {
                schedules: {
                  create: [
                    {
                      patientProfileId: p.patientProfileId,
                      version: 1,
                      timesOfDay: o.asNeeded ? [] : (o.times ?? ['08:00', '20:00']),
                      daysOfWeek: [],
                      startDate: new Date(`${o.startDate ?? '2026-01-01'}T00:00:00Z`),
                      endDate: o.endDate ? new Date(`${o.endDate}T00:00:00Z`) : null,
                      asNeeded: o.asNeeded ?? false,
                    },
                  ],
                },
              }),
        },
      }),
    );
    return id;
  }
  async function condition(p: TestPatient, name: string, o: { status?: string; certainty?: string; isPrivate?: boolean; deleted?: boolean; mergedInto?: string } = {}) {
    const id = crypto.randomUUID();
    await sys(() =>
      prisma().condition.create({
        data: {
          id,
          patientProfileId: p.patientProfileId,
          nameAsTyped: name,
          status: o.status ?? 'CURRENT',
          certainty: o.certainty ?? 'CONFIRMED',
          isPrivate: o.isPrivate ?? false,
          deletedAt: o.deleted ? new Date() : null,
          mergedIntoId: o.mergedInto ?? null,
        },
      }),
    );
    return id;
  }
  async function implant(p: TestPatient, name: string, o: { brandModel?: string | null; serialNumber?: string | null; hospital?: string | null; removed?: boolean } = {}) {
    const id = crypto.randomUUID();
    await sys(() =>
      prisma().implant.create({
        data: { id, patientProfileId: p.patientProfileId, name, kind: 'PACEMAKER', bodyLocation: 'Left chest', placedYear: 2022, brandModel: o.brandModel ?? null, serialNumber: o.serialNumber ?? null, hospital: o.hospital ?? null, notes: 'Testnote implant', deletedAt: o.removed ? new Date() : null },
      }),
    );
    return id;
  }
  async function allergy(p: TestPatient, name: string, o: { kind?: string; certainty?: string; certaintySet?: boolean; severity?: string | null; category?: string | null; reaction?: string | null; deleted?: boolean } = {}) {
    const id = crypto.randomUUID();
    await sys(async () => {
      await prisma().allergy.create({
        data: { id, patientProfileId: p.patientProfileId, allergenAsTyped: name, kind: o.kind ?? 'ALLERGY', certainty: o.certainty ?? 'SUSPECTED', certaintySet: o.certaintySet ?? true, severity: (o.severity ?? null) as never, category: (o.category ?? null) as never, reaction: o.reaction ?? null, deletedAt: o.deleted ? new Date() : null },
      });
    });
    return id;
  }
  const profile = (p: TestPatient, data: { bloodGroup?: string | null; allergyStatus?: string | null }) =>
    sys(() => prisma().healthProfile.upsert({ where: { patientProfileId: p.patientProfileId }, create: { patientProfileId: p.patientProfileId, ...(data as object) }, update: data as object }));
  const contact = (p: TestPatient, c = { name: 'Testcontact Rao', relationship: 'Brother', phoneE164: '+919000000001' }) =>
    sys(() => prisma().emergencyContact.upsert({ where: { patientProfileId: p.patientProfileId }, create: { patientProfileId: p.patientProfileId, ...c }, update: c }));
  const names = (items: Array<{ nameAsWritten?: string; name?: string }>) => items.map((i) => i.nameAsWritten ?? i.name);

  describe('the header, blood group and the empty card', () => {
    it('an empty card is empty: nothing invented, the first-time checklist is open, never reviewed', async () => {
      const c = await card();
      expect(c.bloodGroup).toBeNull();
      expect(c.allergies).toEqual({ status: 'NOT_RECORDED', emptyText: 'Allergies not recorded', items: [] });
      expect(c.medicines).toEqual({ emptyText: 'No current medicines recorded.', items: [] });
      expect(c.conditions).toEqual({ emptyText: 'No current conditions recorded.', items: [] });
      expect(c.implants).toEqual({ items: [] });
      expect(c.emergencyContact).toBeNull();
      expect(c.checklist).toEqual({ needed: true, items: [{ key: 'BLOOD_GROUP', done: false }, { key: 'ALLERGIES', done: false }, { key: 'MEDICINES', done: false }, { key: 'EMERGENCY_CONTACT', done: false }] });
      expect(c.review).toEqual({ reviewedAt: null, needsReview: true, reason: 'NEVER_REVIEWED' });
      expect(c.settings).toEqual({ showGender: true, includeNotSureConditions: false, hiddenCourseIds: [], hiddenConditionIds: [], hiddenImplantIds: [] });
    });

    it('name, age, blood group and the contact; UNKNOWN blood group is "not known"; gender follows the switch', async () => {
      await sys(() => prisma().patientProfile.update({ where: { id: a.patientProfileId }, data: { fullName: 'Asha Test', dateOfBirth: new Date('1992-03-12T00:00:00Z'), gender: 'FEMALE', profileCompletedAt: new Date() } }));
      await profile(a, { bloodGroup: 'B_POS' });
      await contact(a);
      let c = await card();
      expect(c.person).toEqual({ name: 'Asha Test', dateOfBirth: '1992-03-12', age: 34, gender: 'FEMALE' });
      expect(c.bloodGroup).toEqual({ code: 'B_POS', label: 'B+' });
      expect(c.emergencyContact).toEqual({ name: 'Testcontact Rao', relationship: 'Brother', phone: '+919000000001' });
      // The birthday has not come yet.
      at('2027-03-11');
      expect((await card()).person.age).toBe(34);
      at('2027-03-12');
      expect((await card()).person.age).toBe(35);
      c = await settings({ showGender: false });
      expect(c.person.gender).toBeNull();
      expect(c.person.dateOfBirth).toBe('1992-03-12');
      await profile(a, { bloodGroup: 'UNKNOWN' });
      expect((await card()).bloodGroup).toBeNull();
    });
  });

  describe('allergies (AT-EM-02, 16)', () => {
    it('AT-EM-02: an unanswered allergy status reads "Allergies not recorded"', async () => {
      expect((await card()).allergies).toMatchObject({ status: 'NOT_RECORDED', emptyText: 'Allergies not recorded', items: [] });
    });

    it('a NOT_SURE answer is "Allergies not recorded" too, so the card never implies there are none (D14)', async () => {
      await profile(a, { allergyStatus: 'NOT_SURE' });
      expect((await card()).allergies).toMatchObject({ status: 'NOT_RECORDED', emptyText: 'Allergies not recorded' });
    });

    it('"No known allergies" only when the person said so', async () => {
      await profile(a, { allergyStatus: 'NONE_KNOWN' });
      const c = await card();
      expect(c.allergies).toMatchObject({ status: 'NONE_KNOWN', emptyText: 'No known allergies', items: [] });
      expect(c.checklist.items.find((i: any) => i.key === 'ALLERGIES').done).toBe(true);
    });

    it('AT-EM-16: a side effect that is not confirmed keeps its kind and how sure; medicine allergies come first', async () => {
      await profile(a, { allergyStatus: 'HAS_ALLERGIES' });
      await allergy(a, 'Testpollen', { category: 'ENVIRONMENT', kind: 'ALLERGY', certainty: 'CONFIRMED' });
      await allergy(a, 'Ibuprofen', { category: 'MEDICINE', kind: 'SIDE_EFFECT', certainty: 'SUSPECTED' });
      const c = await card();
      expect(c.allergies.status).toBe('HAS_ALLERGIES');
      expect(c.allergies.emptyText).toBeNull();
      expect(names(c.allergies.items)).toEqual(['Ibuprofen', 'Testpollen']);
      expect(c.allergies.items[0]).toMatchObject({ name: 'Ibuprofen', kind: 'SIDE_EFFECT', howSure: 'SUSPECTED' });
      expect(c.allergies.items[1]).toMatchObject({ kind: 'ALLERGY', howSure: 'CONFIRMED' });
    });

    it('an unanswered how-sure is left out, never assumed; severity "Not sure" is left out; reactions come from what the person typed', async () => {
      await allergy(a, 'Testmed penicillin', { certaintySet: false, certainty: 'SUSPECTED', severity: 'NOT_SURE', reaction: 'Rash' });
      const id = (await card()).allergies.items[0].id;
      await sys(() => prisma().allergyReaction.create({ data: { allergyId: id, patientProfileId: a.patientProfileId, whatHappened: 'Swelling', severity: 'SEVERE' } }));
      const item = (await card()).allergies.items[0];
      expect(item.howSure).toBeNull();
      expect(item.severity).toBe('SEVERE');
      expect(item.reactions).toEqual(['Swelling', 'Rash']);
      expect(item).not.toHaveProperty('notes');
    });

    it('a removed allergy is not on the card, and allergies have no hide switch', async () => {
      await allergy(a, 'Testmed gone', { deleted: true });
      expect((await card()).allergies.items).toEqual([]);
      expect((await as(a).put('/settings', { hiddenAllergyIds: [] })).status).toBe(400);
    });
  });

  describe('current medicines (AT-EM-05, 15; rule 11)', () => {
    it('AT-EM-05: only ACTIVE courses; paused, stopped, completed, recorded and prescribed-not-started are left out', async () => {
      await course(a, 'Testmed A', { strength: '500 mg' });
      await course(a, 'Testmed paused', { status: 'PAUSED' });
      await course(a, 'Testmed stopped', { status: 'DISCONTINUED' });
      await course(a, 'Testmed completed', { status: 'COMPLETED' });
      await course(a, 'Testmed recorded', { status: 'COMPLETED', source: 'RECORDED', noSchedule: true });
      await course(a, 'Testmed recorded but active', { status: 'ACTIVE', source: 'RECORDED', noSchedule: true });
      await course(a, 'Testmed prescribed not started', { status: 'INACTIVE', source: 'PRESCRIBED', noSchedule: true });
      const c = await card();
      expect(names(c.medicines.items)).toEqual(['Testmed A']);
      expect(c.medicines.items[0]).toMatchObject({ nameAsWritten: 'Testmed A', strength: '500 mg', whenNeeded: false, kind: 'medicine' });
      expect(c.medicines.items[0].schedule).toMatchObject({ asNeeded: false, times: ['08:00', '20:00'] });
    });

    it('rule 11 regression: a prescribed-not-started course is never on the card, on a historical prescription or after it is saved', async () => {
      await course(a, 'Testmed prescribed only', { status: 'INACTIVE', source: 'PRESCRIBED', noSchedule: true });
      expect((await card()).medicines.items).toEqual([]);
      // A prescribed medicine the person chose to track (it has a schedule and is ACTIVE) is a current medicine.
      await course(a, 'Testmed prescribed tracked', { status: 'ACTIVE', source: 'PRESCRIBED' });
      expect(names((await card()).medicines.items)).toEqual(['Testmed prescribed tracked']);
    });

    it('a course whose end date has passed is Completed when read, so it is off the card', async () => {
      await course(a, 'Testmed ended', { endDate: '2026-12-10' });
      await course(a, 'Testmed ends today', { endDate: '2026-12-11' });
      expect(names((await card()).medicines.items)).toEqual(['Testmed ends today']);
    });

    it('a course whose start date is after today (Kolkata day) is not a current medicine; it appears on its start day', async () => {
      await course(a, 'Testmed starts tomorrow', { startDate: '2026-12-12' });
      await course(a, 'Testmed starts today', { startDate: '2026-12-11' });
      expect(names((await card()).medicines.items)).toEqual(['Testmed starts today']);
      at('2026-12-12', '00:30');
      expect(names((await card()).medicines.items)).toEqual(['Testmed starts tomorrow', 'Testmed starts today']);
    });

    it('AT-EM-15: a current as-needed medicine is listed as when needed', async () => {
      await course(a, 'Testmed E inhaler', { asNeeded: true });
      const m = (await card()).medicines.items[0];
      expect(m).toMatchObject({ nameAsWritten: 'Testmed E inhaler', whenNeeded: true });
      expect(m.schedule).toMatchObject({ asNeeded: true, times: [] });
    });

    it('supplements are listed with their kind; nothing of the notes or instructions leaves the course', async () => {
      await sys(() => prisma().course.updateMany({ where: { patientProfileId: a.patientProfileId }, data: {} }));
      const id = await course(a, 'Testsupp D', { kind: 'supplement' });
      await sys(() => prisma().course.update({ where: { id }, data: { notes: 'Testnote private', instructions: 'Testinstruction' } }));
      const m = (await card()).medicines.items[0];
      expect(m.kind).toBe('supplement');
      expect(JSON.stringify(m)).not.toContain('Testnote');
      expect(JSON.stringify(m)).not.toContain('Testinstruction');
    });

    it('a hidden medicine is gone from the card, and the checklist still counts the person\'s current medicine', async () => {
      const id = await course(a, 'Testmed A');
      await course(a, 'Testmed B');
      const c = await settings({ hiddenCourseIds: [id] });
      expect(names(c.medicines.items)).toEqual(['Testmed B']);
      expect(c.settings.hiddenCourseIds).toEqual([id]);
      const only = await settings({ hiddenCourseIds: [id, (await card()).medicines.items[0].id] });
      expect(only.medicines.items).toEqual([]);
      expect(only.medicines.emptyText).toBe('No current medicines recorded.');
      expect(only.checklist.items.find((i: any) => i.key === 'MEDICINES').done).toBe(true);
    });
  });

  describe('conditions (AT-EM-03, 04, 17; D8)', () => {
    it('AT-EM-03: a private condition never appears, even when its id is not hidden or Not sure is on', async () => {
      await condition(a, 'Testcondition public');
      await condition(a, 'Testcondition private', { isPrivate: true });
      await condition(a, 'Testcondition private notsure', { isPrivate: true, status: 'NOT_SURE' });
      expect(names((await card()).conditions.items)).toEqual(['Testcondition public']);
      expect(names((await settings({ includeNotSureConditions: true })).conditions.items)).toEqual(['Testcondition public']);
    });

    it('AT-EM-04: a Not sure condition is hidden unless switched on', async () => {
      await condition(a, 'Testcondition current');
      await condition(a, 'Testcondition notsure', { status: 'NOT_SURE' });
      expect(names((await card()).conditions.items)).toEqual(['Testcondition current']);
      const on = await settings({ includeNotSureConditions: true });
      expect(on.conditions.items.map((i: any) => [i.name, i.status])).toEqual([['Testcondition current', 'CURRENT'], ['Testcondition notsure', 'NOT_SURE']]);
      expect(names((await settings({ includeNotSureConditions: false })).conditions.items)).toEqual(['Testcondition current']);
    });

    it('AT-EM-17: a not confirmed current condition is marked; past, removed and merged ones are absent', async () => {
      await condition(a, 'Testcondition confirmed', { certainty: 'CONFIRMED' });
      await condition(a, 'Testcondition suspected', { certainty: 'SUSPECTED' });
      await condition(a, 'Testcondition past', { status: 'PAST' });
      await condition(a, 'Testcondition removed', { deleted: true });
      const keep = await condition(a, 'Testcondition keep');
      await condition(a, 'Testcondition merged', { mergedInto: keep });
      const c = await card();
      expect(c.conditions.items.map((i: any) => [i.name, i.notConfirmed])).toEqual([['Testcondition confirmed', false], ['Testcondition suspected', true], ['Testcondition keep', false]]);
      expect(c.conditions.items[1].certainty).toBe('SUSPECTED');
    });

    it('a hidden condition is absent; notes and wordings never travel', async () => {
      const id = await condition(a, 'Testcondition hidden');
      await condition(a, 'Testcondition shown');
      await sys(() => prisma().condition.update({ where: { id }, data: { notes: 'Testnote condition' } }));
      const c = await settings({ hiddenConditionIds: [id] });
      expect(names(c.conditions.items)).toEqual(['Testcondition shown']);
      expect(JSON.stringify(c)).not.toContain('Testnote');
    });
  });

  describe('implants (AT-EM-06)', () => {
    it('AT-EM-06: an implant with a model shows brand or model and no serial number, hospital or notes; a removed one is absent', async () => {
      await implant(a, 'Pacemaker', { brandModel: 'Testbrand Azure', serialNumber: 'SN-TEST-0001', hospital: 'Test Hospital' });
      await implant(a, 'Old stent', { removed: true });
      const c = await card();
      expect(c.implants.items).toEqual([{ id: expect.any(String), name: 'Pacemaker', kind: 'PACEMAKER', bodyLocation: 'Left chest', placedYear: 2022, placedMonth: null, brandModel: 'Testbrand Azure' }]);
      const text = JSON.stringify(c);
      for (const x of ['SN-TEST-0001', 'Test Hospital', 'Testnote implant', 'Old stent']) expect(text).not.toContain(x);
    });

    it('a model not known stays null, never guessed; a hidden implant is absent', async () => {
      const id = await implant(a, 'Stent');
      expect((await card()).implants.items[0].brandModel).toBeNull();
      expect((await settings({ hiddenImplantIds: [id] })).implants.items).toEqual([]);
    });
  });

  describe('only confirmed data (rule 10, D1)', () => {
    it('an unchecked reading of a document puts nothing on the card', async () => {
      const recordId = crypto.randomUUID();
      const readingId = crypto.randomUUID();
      await sys(async () => {
        await prisma().healthRecord.create({ data: { id: recordId, patientProfileId: a.patientProfileId, documentType: 'prescription', typeConfirmedAt: new Date(), savedAt: new Date() } });
        await prisma().recordReading.create({ data: { id: readingId, recordId, patientProfileId: a.patientProfileId, requestedByUserId: a.userId, status: 'read', extractedType: 'prescription', contentRead: true, completedAt: new Date(), sections: {} } });
        for (const [i, [group, kind, key, value]] of ([['medicines', 'medicine', 'medicineName', 'Testmed unchecked'], ['diagnoses', 'diagnosis', 'diagnosis', 'Testdiagnosis unchecked'], ['allergies', 'allergy', 'allergen', 'Testallergen unchecked']] as const).entries()) {
          await prisma().recordReadingItem.create({
            data: { id: crypto.randomUUID(), readingId, recordId, patientProfileId: a.patientProfileId, groupKey: group, kind, position: i, state: 'needs_check', fields: { create: [{ recordId, patientProfileId: a.patientProfileId, key, position: 0, asWritten: value, readValue: value, source: 'read' }] } },
          });
        }
      });
      const c = await card();
      expect(JSON.stringify(c)).not.toContain('unchecked');
      expect(c.medicines.items).toEqual([]);
      expect(c.conditions.items).toEqual([]);
      expect(c.allergies.items).toEqual([]);
    });
  });

  describe('the first-time checklist', () => {
    it('ticks what the card really holds and closes when all four are there', async () => {
      await profile(a, { bloodGroup: 'O_POS', allergyStatus: 'NONE_KNOWN' });
      await course(a, 'Testmed A');
      let c = await card();
      expect(c.checklist.needed).toBe(true);
      expect(c.checklist.items.filter((i: any) => i.done).map((i: any) => i.key)).toEqual(['BLOOD_GROUP', 'ALLERGIES', 'MEDICINES']);
      await contact(a);
      c = await card();
      expect(c.checklist).toEqual({ needed: false, items: c.checklist.items.map((i: any) => ({ key: i.key, done: true })) });
    });

    it('"I don\'t know" for the blood group is not a tick: the card shows "not known"', async () => {
      await profile(a, { bloodGroup: 'UNKNOWN' });
      expect((await card()).checklist.items[0]).toEqual({ key: 'BLOOD_GROUP', done: false });
    });
  });

  describe('review (AT-EM-07; D14)', () => {
    async function reviewedCard() {
      await profile(a, { bloodGroup: 'B_POS', allergyStatus: 'NONE_KNOWN' });
      await course(a, 'Testmed A');
      await contact(a);
      const res = await as(a).post('/reviewed');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data as any;
    }

    it('It\'s Correct records the time and the card then needs no review', async () => {
      const c = await reviewedCard();
      expect(c.review).toEqual({ reviewedAt: clock.toISOString(), needsReview: false, reason: null });
      expect((await card()).review.needsReview).toBe(false);
    });

    it('AT-EM-07: needs a review after 6 months, and not a day before', async () => {
      await reviewedCard();
      at('2027-06-10');
      expect((await card()).review).toMatchObject({ needsReview: false, reason: null });
      at('2027-06-11', '16:00');
      expect((await card()).review).toMatchObject({ needsReview: true, reason: 'OVER_6_MONTHS' });
      // It's Correct again starts the 6 months afresh.
      await as(a).post('/reviewed');
      expect((await card()).review).toMatchObject({ needsReview: false });
    });

    it('needs a review after a change on the card: a new allergy, a medicine paused, a condition, an implant, the contact, the blood group', async () => {
      const changes: Array<[string, () => Promise<unknown>]> = [
        ['a new allergy', () => allergy(a, 'Testmed allergen', { category: 'MEDICINE' })],
        ['a condition', () => condition(a, 'Testcondition new')],
        ['an implant', () => implant(a, 'Testimplant')],
        ['a new medicine', () => course(a, 'Testmed new')],
        ['the contact', () => contact(a, { name: 'Testcontact New', relationship: 'Sister', phoneE164: '+919000000002' })],
        ['the blood group', () => profile(a, { bloodGroup: 'A_NEG' })],
        ['a medicine paused', () => sys(() => prisma().course.updateMany({ where: { patientProfileId: a.patientProfileId, nameAsWritten: 'Testmed A' }, data: { status: 'PAUSED' } }))],
      ];
      for (const [label, change] of changes) {
        await reviewedCard();
        expect((await card()).review.needsReview, `before ${label}`).toBe(false);
        await change();
        const r = (await card()).review;
        expect(r, label).toMatchObject({ needsReview: true, reason: 'CHANGED' });
        // Put the clean state back for the next change.
        await sys(() => prisma().course.updateMany({ where: { patientProfileId: a.patientProfileId, nameAsWritten: 'Testmed A' }, data: { status: 'ACTIVE' } }));
        await sys(async () => {
          await prisma().allergy.deleteMany({ where: { patientProfileId: a.patientProfileId } });
          await prisma().condition.deleteMany({ where: { patientProfileId: a.patientProfileId } });
          await prisma().implant.deleteMany({ where: { patientProfileId: a.patientProfileId } });
          await prisma().course.deleteMany({ where: { patientProfileId: a.patientProfileId, nameAsWritten: 'Testmed new' } });
        });
        await profile(a, { bloodGroup: 'B_POS' });
        await contact(a);
      }
    });

    it('a change to something not on the card does not ask for a review: a private condition, a hidden medicine, a paused medicine that was not on it', async () => {
      await reviewedCard();
      await condition(a, 'Testcondition private', { isPrivate: true });
      await course(a, 'Testmed old paused', { status: 'PAUSED' });
      await sys(() => prisma().healthProfile.updateMany({ where: { patientProfileId: a.patientProfileId }, data: { heightCm: 170 } }));
      expect((await card()).review.needsReview).toBe(false);
    });

    it('a change to the person\'s own choices is a change on the card', async () => {
      await reviewedCard();
      const id = (await card()).medicines.items[0].id;
      expect((await settings({ hiddenCourseIds: [id] })).review).toMatchObject({ needsReview: true, reason: 'CHANGED' });
      await as(a).post('/reviewed');
      expect((await card()).review.needsReview).toBe(false);
    });

    it('the birthday alone is not a change on the card', async () => {
      await sys(() => prisma().patientProfile.update({ where: { id: a.patientProfileId }, data: { dateOfBirth: new Date('1992-03-12T00:00:00Z'), profileCompletedAt: new Date() } }));
      at('2027-03-11');
      await reviewedCard();
      at('2027-03-12');
      const c = await card();
      expect(c.person.age).toBe(35);
      expect(c.review.needsReview).toBe(false);
    });

    it('POST /reviewed with any body key is a 400', async () => {
      expect((await as(a).post('/reviewed', { patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await as(a).post('/reviewed', { reviewedAt: '2020-01-01' })).status).toBe(400);
      expect((await card()).review.reviewedAt).toBeNull();
    });
  });

  describe('settings: validation, ownership and rule 4 (D21)', () => {
    it('unknown keys, including patientProfileId, are 400 and change nothing', async () => {
      for (const body of [{ patientProfileId: b.patientProfileId }, { showGender: false, extra: 1 }, { hiddenCourseIds: [], patientProfileId: a.patientProfileId }]) {
        const res = await as(a).put('/settings', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect((await as(a).put('/settings', {})).status).toBe(400);
      expect((await as(a).put('/settings', { showGender: 'yes' })).status).toBe(400);
      expect((await as(a).put('/settings', { hiddenCourseIds: 'x' })).status).toBe(400);
      expect((await as(a).get('?patientProfileId=' + b.patientProfileId)).status).toBe(400);
      expect((await card()).settings.showGender).toBe(true);
    });

    it("another patient's course, condition or implant id is 404 and nothing is stored", async () => {
      const bc = await course(b, 'Testmed of B');
      const bcond = await condition(b, 'Testcondition of B');
      const bi = await implant(b, 'Testimplant of B');
      const mine = await course(a, 'Testmed mine');
      for (const body of [{ hiddenCourseIds: [bc] }, { hiddenConditionIds: [bcond] }, { hiddenImplantIds: [bi] }, { hiddenCourseIds: [mine, bc] }, { showGender: false, hiddenCourseIds: [bc] }]) {
        const res = await as(a).put('/settings', body);
        expect(res.status, JSON.stringify(body)).toBe(404);
        expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      // A course id sent as a condition id is another kind of id: also 404.
      expect((await as(a).put('/settings', { hiddenConditionIds: [mine] })).status).toBe(404);
      const c = await card();
      expect(c.settings).toEqual({ showGender: true, includeNotSureConditions: false, hiddenCourseIds: [], hiddenConditionIds: [], hiddenImplantIds: [] });
    });

    it('a missing or malformed id is the same 404 as a foreign one', async () => {
      const foreign = await as(a).put('/settings', { hiddenCourseIds: [await course(b, 'Testmed of B')] });
      for (const id of [crypto.randomUUID(), 'not-a-uuid', '12345', "'; DROP TABLE courses;--"]) {
        const res = await as(a).put('/settings', { hiddenCourseIds: [id] });
        expect(res.status, id).toBe(404);
        expect(res.body).toEqual(foreign.body);
      }
    });

    it('keys left out stay as they were; a list sent replaces the list; duplicates collapse; an empty list unhides', async () => {
      const c1 = await course(a, 'Testmed A');
      const c2 = await course(a, 'Testmed B');
      const k = await condition(a, 'Testcondition k');
      await settings({ showGender: false, hiddenCourseIds: [c1, c1.toUpperCase()], hiddenConditionIds: [k] });
      let s = (await card()).settings;
      expect(s).toMatchObject({ showGender: false, hiddenCourseIds: [c1], hiddenConditionIds: [k] });
      await settings({ includeNotSureConditions: true });
      s = (await card()).settings;
      expect(s).toMatchObject({ showGender: false, includeNotSureConditions: true, hiddenCourseIds: [c1], hiddenConditionIds: [k] });
      await settings({ hiddenCourseIds: [c2] });
      expect((await card()).settings.hiddenCourseIds).toEqual([c2]);
      await settings({ hiddenCourseIds: [], hiddenConditionIds: [] });
      expect((await card()).settings).toMatchObject({ hiddenCourseIds: [], hiddenConditionIds: [] });
    });

    it('a removed or paused item the person hid earlier can still be sent back without an error', async () => {
      const c1 = await course(a, 'Testmed A');
      await settings({ hiddenCourseIds: [c1] });
      await sys(() => prisma().course.update({ where: { id: c1 }, data: { status: 'PAUSED' } }));
      expect((await as(a).put('/settings', { hiddenCourseIds: [c1] })).status).toBe(200);
      // It comes back when it is active again, hidden again only by the person's choice.
      await sys(() => prisma().course.update({ where: { id: c1 }, data: { status: 'ACTIVE' } }));
      expect((await card()).medicines.items).toEqual([]);
    });

    it("a patient's settings are their own: B's card never shows A's choices, items or contact", async () => {
      const id = await course(a, 'Testmed of A');
      await condition(a, 'Testcondition of A');
      await implant(a, 'Testimplant of A');
      await allergy(a, 'Testallergen of A');
      await contact(a);
      await settings({ showGender: false, hiddenCourseIds: [id] });
      await as(a).post('/reviewed');
      const bc = await card(b);
      expect(JSON.stringify(bc)).not.toMatch(/of A|Testcontact|Asha/);
      expect(bc.settings).toEqual({ showGender: true, includeNotSureConditions: false, hiddenCourseIds: [], hiddenConditionIds: [], hiddenImplantIds: [] });
      expect(bc.review.reviewedAt).toBeNull();
    });

    it('the card needs a sign-in and the access guard', async () => {
      expect((await request(app).get(CARD)).status).toBe(401);
      expect((await request(app).put(`${CARD}/settings`).send({ showGender: false })).status).toBe(401);
      expect((await request(app).post(`${CARD}/reviewed`).send({})).status).toBe(401);
    });
  });

  describe('audit and logs (rule 8)', () => {
    let lines: string[] = [];
    let spies: Array<{ mockRestore: () => void }> = [];
    beforeEach(() => {
      lines = [];
      const capture = (...args: unknown[]) => lines.push(args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
      spies = [
        vi.spyOn(console, 'log').mockImplementation(capture),
        vi.spyOn(console, 'info').mockImplementation(capture),
        vi.spyOn(console, 'warn').mockImplementation(capture),
        vi.spyOn(console, 'error').mockImplementation(capture),
        vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => (capture(String(c)), true)) as never),
        vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => (capture(String(c)), true)) as never),
      ];
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    it('the audit rows hold the code, the patient id and nothing else; no card text reaches a log or an audit row', async () => {
      const planted = ['Planted-Allergen-Quux', 'Planted-Med-Corge', 'Planted-Condition-Grault', 'Planted-Implant-Garply', 'Planted-Brand-Waldo', 'Planted-Contact-Fred', 'Planted-Reaction-Plugh', '+919000099999'];
      await sys(() => prisma().patientProfile.update({ where: { id: a.patientProfileId }, data: { fullName: 'Plantedperson Wobblesworth' } }));
      await allergy(a, planted[0]!, { reaction: planted[6]!, category: 'MEDICINE' });
      const medId = await course(a, planted[1]!);
      const condId = await condition(a, planted[2]!);
      await implant(a, planted[3]!, { brandModel: planted[4]! });
      await contact(a, { name: planted[5]!, relationship: 'Friend', phoneE164: planted[7]! });
      await as(a).get();
      await as(a).put('/settings', { hiddenCourseIds: [medId], hiddenConditionIds: [condId], showGender: false });
      await as(a).put('/settings', { hiddenCourseIds: [crypto.randomUUID()] });
      await as(a).put('/settings', { nope: planted[0] });
      await as(a).post('/reviewed');
      const rows = await sys(() => prisma().auditEvent.findMany({ where: { action: { startsWith: 'EMERGENCY_CARD' } }, orderBy: { createdAt: 'asc' } }));
      expect(rows.map((r) => [r.action, r.resourceType, r.resourceId, r.userId])).toEqual([
        ['EMERGENCY_CARD_SETTINGS_UPDATED', 'EMERGENCY_CARD', a.patientProfileId, a.userId],
        ['EMERGENCY_CARD_REVIEWED', 'EMERGENCY_CARD', a.patientProfileId, a.userId],
      ]);
      const everything = JSON.stringify(await sys(() => prisma().auditEvent.findMany()));
      const logged = lines.join('\n');
      for (const p of [...planted, 'Plantedperson', 'Wobblesworth']) {
        expect(everything, `audit has ${p}`).not.toContain(p);
        expect(logged, `log has ${p}`).not.toContain(p);
      }
    });

    it('a read writes no audit row and a refused write writes none either', async () => {
      await as(a).get();
      await as(a).put('/settings', { hiddenCourseIds: [crypto.randomUUID()] });
      await as(a).put('/settings', { patientProfileId: a.patientProfileId });
      expect(await sys(() => prisma().auditEvent.count({ where: { action: { startsWith: 'EMERGENCY_CARD' } } }))).toBe(0);
    });
  });
});
