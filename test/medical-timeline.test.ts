import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getBasePrismaClient, getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

/**
 * Plan v2 Phase 9 T3: course events (D5) and the medical timeline (R-TL-01, D1, D3, D4, D6, D21).
 * Synthetic data only ("Asha Test", "Testmed ...", "City Lab").
 */

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);
const prisma = () => getPrismaClient();

interface Item {
  group: string;
  kind: string;
  state?: string;
  section?: string;
  fields: Record<string, string>;
}
interface RecordOpts {
  details?: Record<string, string>;
  /** The state of the details card: confirmed (checked) unless said otherwise. */
  detailsState?: string;
  items?: Item[];
  createdAt?: Date;
  saved?: boolean;
  deleted?: boolean;
  restricted?: boolean;
  /** Mark the medicines section (or others) decided "not on the document", so a record can be fully verified. */
  sections?: Record<string, { found: string; decision: string | null }>;
}
/** The one section a visit, a stay or a prescription needs decided to be fully verified. */
const NO_MEDICINES = { medicines: { found: 'none', decision: 'none' as string | null } };

describe('Plan v2 Phase 9 T3: course events and the medical timeline', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    clock = ist('2026-12-11', '10:00');
    app = createApp({ now: () => clock });
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
  });
  const at = (date: string, time = '10:00') => {
    clock = ist(date, time);
  };

  async function seed(p: TestPatient, type: string, o: RecordOpts = {}): Promise<{ recordId: string; itemIds: string[] }> {
    const recordId = crypto.randomUUID();
    const readingId = crypto.randomUUID();
    const itemIds: string[] = [];
    const all: Item[] = [
      ...(o.details ? [{ group: 'details', kind: 'details', state: o.detailsState ?? 'confirmed', fields: o.details }] : []),
      ...(o.items ?? []),
    ];
    await sys(async () => {
      await prisma().healthRecord.create({
        data: {
          id: recordId,
          patientProfileId: p.patientProfileId,
          documentType: type,
          typeConfirmedAt: new Date(),
          savedAt: o.saved === false ? null : new Date(),
          deletedAt: o.deleted ? new Date() : null,
          isRestricted: o.restricted ?? type === 'genetic_report',
          ...(o.createdAt ? { createdAt: o.createdAt } : {}),
        },
      });
      await prisma().recordReading.create({
        data: { id: readingId, recordId, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: type, contentRead: true, completedAt: new Date(), sections: o.sections ?? {} },
      });
      let position = 0;
      for (const it of all) {
        const id = crypto.randomUUID();
        itemIds.push(id);
        await prisma().recordReadingItem.create({
          data: {
            id, readingId, recordId, patientProfileId: p.patientProfileId, groupKey: it.group, kind: it.kind, position: position++, section: it.section ?? null, state: it.state ?? 'confirmed',
            fields: {
              create: Object.entries(it.fields).map(([key, value], i) => ({ recordId, patientProfileId: p.patientProfileId, key, position: i, asWritten: value, readValue: value, source: 'read' })),
            },
          },
        });
      }
    });
    return { recordId, itemIds };
  }

  const timeline = async (p: TestPatient, qs = '') => {
    const res = await as(p).get(`/medical-timeline${qs}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as any;
  };
  const titles = (d: any) => d.entries.map((e: any) => e.title) as string[];
  const entry = (d: any, title: string) => {
    const e = d.entries.find((x: any) => x.title === title);
    expect(e, `entry "${title}" in ${JSON.stringify(titles(d))}`).toBeTruthy();
    return e;
  };

  async function makeCourse(p: TestPatient, over: Record<string, unknown> = {}, schedule: Record<string, unknown> = { times: ['08:00'] }) {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', strength: '500 mg', schedule, ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  }
  const events = (courseId?: string) =>
    sys(() => prisma().courseEvent.findMany({ where: courseId ? { courseId } : {}, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).then((rows) =>
      rows.map((e) => [e.type, e.occurredOn.toISOString().slice(0, 10)] as [string, string]),
    );

  // ------------------------------------------------------------------------------------------- D5: events from the routes

  describe('D5: every course route writes its event in the same transaction', () => {
    it('create, pause, resume, stop: each is an event, and a second pause and a resume are kept', async () => {
      at('2026-10-01');
      const c = await makeCourse(a);
      at('2026-11-01');
      expect((await as(a).post(`/courses/${c.id}/pause`, { reason: 'Hold for a scan' })).status).toBe(200);
      at('2026-11-10');
      expect((await as(a).post(`/courses/${c.id}/resume`)).status).toBe(200);
      at('2026-11-20');
      expect((await as(a).post(`/courses/${c.id}/pause`)).status).toBe(200);
      at('2026-11-25');
      expect((await as(a).post(`/courses/${c.id}/resume`)).status).toBe(200);
      at('2026-12-01');
      expect((await as(a).post(`/courses/${c.id}/stop`, { reason: 'Course over' })).status).toBe(200);
      expect(await events(c.id)).toEqual([
        ['STARTED', '2026-10-01'],
        ['PAUSED', '2026-11-01'],
        ['RESUMED', '2026-11-10'],
        ['PAUSED', '2026-11-20'],
        ['RESUMED', '2026-11-25'],
        ['STOPPED', '2026-12-01'],
      ]);
    });

    it('complete, extend and new-course write Finished, Course extended and a new Started', async () => {
      at('2026-10-01');
      const c = await makeCourse(a, {}, { times: ['08:00'], endDate: '2026-10-10' });
      at('2026-10-12');
      const ext = await as(a).post(`/courses/${c.id}/extend`, { endDate: '2026-10-20' });
      expect(ext.status, JSON.stringify(ext.body)).toBe(200);
      at('2026-10-18');
      expect((await as(a).post(`/courses/${c.id}/complete`)).status).toBe(200);
      expect(await events(c.id)).toEqual([
        ['STARTED', '2026-10-01'],
        ['EXTENDED', '2026-10-12'],
        ['COMPLETED', '2026-10-18'],
      ]);
      const next = await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] } });
      expect(next.status, JSON.stringify(next.body)).toBe(201);
      expect(await events(next.body.data.id)).toEqual([['STARTED', '2026-10-18']]);
      const d = await timeline(a);
      expect(entry(d, 'Course extended · Testmed A 500 mg').newEndDate).toBe('2026-10-20');
      expect(entry(d, 'Finished course · Testmed A 500 mg').kind).toBe('FINISHED');
    });

    it('a stopped course started again makes a second course with its own Started event', async () => {
      at('2026-10-01');
      const c = await makeCourse(a);
      at('2026-10-05');
      await as(a).post(`/courses/${c.id}/stop`);
      at('2026-10-20');
      const next = await as(a).post(`/courses/${c.id}/new-course`, { schedule: { times: ['09:00'] } });
      expect(next.status).toBe(201);
      expect(await events(next.body.data.id)).toEqual([['STARTED', '2026-10-20']]);
      expect(await events(c.id)).toEqual([['STARTED', '2026-10-01'], ['STOPPED', '2026-10-05']]);
    });

    it('a schedule edit and a reminders change are not events, and a refused change writes none', async () => {
      at('2026-10-01');
      const c = await makeCourse(a);
      at('2026-10-02');
      expect((await request(app).put(`${API}/courses/${c.id}/schedule`).set('Authorization', a.token).send({ times: ['09:00'] })).status).toBe(200);
      expect((await as(a).post(`/courses/${c.id}/resume`)).status).toBe(409); // not paused
      expect((await as(a).post(`/courses/${c.id}/stop`, { stoppedOn: '2027-01-01' })).status).toBe(400);
      expect(await events(c.id)).toEqual([['STARTED', '2026-10-01']]);
    });

    it('deleting a course removes its events with it', async () => {
      const c = await makeCourse(a);
      expect(await events(c.id)).toHaveLength(1);
      expect((await request(app).delete(`${API}/courses/${c.id}`).set('Authorization', a.token)).status).toBe(204);
      expect(await events()).toEqual([]);
    });

    it('a record line made Prescribed, not started has no Started event; tracking it later does (rule 11)', async () => {
      const { recordId } = await seed(a, 'prescription', {
        details: { documentDate: '2026-12-01' },
        items: [{ group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed R', strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral' } }],
      });
      const line = (await as(a).get(`/records/${recordId}/reconcile`)).body.data.medicines[0];
      const only = await as(a).post(`/records/${recordId}/reconcile/confirm`, { idempotencyKey: crypto.randomUUID(), decisions: [{ lineId: line.lineId, decision: 'record_only' }] });
      expect(only.body.data.results[0].status).toBe('applied');
      expect(await events()).toEqual([]);
      const d = await timeline(a);
      expect(d.entries.map((e: any) => e.type)).toEqual(['PRESCRIPTION']);
      expect(d.entries.some((e: any) => e.kind === 'STARTED')).toBe(false);
      const fresh = (await as(a).get(`/records/${recordId}/reconcile`)).body.data.medicines[0];
      at('2026-12-11');
      const tracked = await as(a).post(`/records/${recordId}/reconcile/confirm`, {
        idempotencyKey: crypto.randomUUID(),
        decisions: [{ lineId: fresh.lineId, decision: 'track', basis: fresh.basis, currentUse: 'yes', schedule: { times: ['09:00'] } }],
      });
      expect(tracked.body.data.results[0].status, JSON.stringify(tracked.body)).toBe('applied');
      expect(await events()).toEqual([['STARTED', '2026-12-11']]);
    });

    it('a record line restarted by the person writes Resumed', async () => {
      at('2026-12-01');
      const c = await makeCourse(a, { nameAsWritten: 'Testmed P' });
      await as(a).post(`/courses/${c.id}/pause`);
      const { recordId } = await seed(a, 'prescription', {
        details: { documentDate: '2026-12-01' },
        items: [{ group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed P', strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral' } }],
      });
      at('2026-12-05');
      const line = (await as(a).get(`/records/${recordId}/reconcile`)).body.data.medicines[0];
      const res = await as(a).post(`/records/${recordId}/reconcile/confirm`, {
        idempotencyKey: crypto.randomUUID(),
        decisions: [{ lineId: line.lineId, decision: 'restart', basis: line.basis, courseId: c.id, schedule: { times: ['10:00'] } }],
      });
      expect(res.body.data.results[0].status, JSON.stringify(res.body)).toBe('applied');
      expect(await events(c.id)).toEqual([['STARTED', '2026-12-01'], ['PAUSED', '2026-12-01'], ['RESUMED', '2026-12-05']]);
    });
  });

  // ------------------------------------------------------------------------------------------- the backfill

  describe('D5: the backfill copies only what is stored', () => {
    it('makes events from the stored dates, none for a prescribed-not-started course, none that were lost', async () => {
      const mk = async (name: string, data: Record<string, unknown>, start: string | null, source = 'ADDED_BY_YOU') =>
        sys(() =>
          prisma().course.create({
            data: {
              patientProfileId: a.patientProfileId, kind: 'medicine', nameAsWritten: name, source,
              ...data,
              ...(start ? { schedules: { create: { patientProfileId: a.patientProfileId, version: 1, timesOfDay: ['08:00'], daysOfWeek: [], startDate: new Date(`${start}T00:00:00Z`) } } } : {}),
            } as never,
          }),
        );
      const active = await mk('Testmed Active', { status: 'ACTIVE' }, '2026-09-01');
      const paused = await mk('Testmed Paused', { status: 'PAUSED', pausedOn: new Date('2026-10-05T00:00:00Z'), pauseReason: 'planted reason' }, '2026-08-01');
      const stopped = await mk('Testmed Stopped', { status: 'DISCONTINUED', stoppedOn: new Date('2026-11-01T00:00:00Z'), stopReason: 'planted stop' }, '2026-08-15');
      const done = await mk('Testmed Done', { status: 'COMPLETED', completedOn: new Date('2026-11-20T00:00:00Z') }, '2026-10-01');
      // A second schedule version (an edit, a resume or an extension) leaves no date of its own: nothing is made up for it.
      await sys(() => prisma().scheduleVersion.create({ data: { courseId: done.id, patientProfileId: a.patientProfileId, version: 2, timesOfDay: ['09:00'], daysOfWeek: [], startDate: new Date('2026-10-15T00:00:00Z'), effectiveFrom: new Date('2026-10-15T00:00:00Z') } }));
      const notStarted = await mk('Testmed Prescribed', { status: 'INACTIVE', source: 'PRESCRIBED' }, null, 'PRESCRIBED');
      const days = await mk('Testmed Days', { status: 'COMPLETED', source: 'RECORDED' }, null, 'RECORDED');
      const month = await mk('Testmed Month', { status: 'COMPLETED', source: 'RECORDED' }, null, 'RECORDED');
      const exact = await mk('Testmed Exact', { status: 'COMPLETED', source: 'RECORDED' }, null, 'RECORDED');
      const intake = (courseId: string, data: Record<string, unknown>) =>
        sys(() => prisma().intakeEntry.create({ data: { courseId, patientProfileId: a.patientProfileId, status: 'taken', occurredAt: new Date('2024-03-12T00:00:00Z'), ...data } as never }));
      for (const day of ['10', '11', '12']) {
        await intake(days.id, { precision: 'day', rangeFrom: new Date(`2024-03-${day}T00:00:00Z`), rangeTo: new Date(`2024-03-${day}T00:00:00Z`) });
      }
      await intake(month.id, { precision: 'approximate', approximate: true, approxLabel: 'earlier', rangeFrom: new Date('2024-03-01T00:00:00Z'), rangeTo: new Date('2024-03-31T00:00:00Z') });
      await intake(exact.id, { precision: 'exact', actualAt: new Date('2024-05-02T19:30:00Z'), occurredAt: new Date('2024-05-02T19:30:00Z') });

      const base = getBasePrismaClient();
      const intakesBefore = await sys(() => prisma().intakeEntry.count());
      // The courses above were made directly, so no event exists yet: this is the state the migration finds.
      expect(await events()).toEqual([]);
      const sql = fs.readFileSync(path.resolve(__dirname, '../prisma/migrations/0014_course_events/migration.sql'), 'utf8');
      const start = sql.indexOf("SELECT set_config('app.rls_bypass'");
      expect(start).toBeGreaterThan(0);
      const statements = sql.slice(start).split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
      await base.$transaction(statements.map((s) => base.$executeRawUnsafe(s)));

      const rows = await sys(() => prisma().courseEvent.findMany({ orderBy: [{ occurredOn: 'asc' }, { type: 'asc' }] }));
      const by = (id: string) => rows.filter((r) => r.courseId === id).map((r) => [r.type, r.occurredOn.toISOString().slice(0, 10), r.occurredTo?.toISOString().slice(0, 10) ?? null, r.datePrecision, r.approximate, r.source]);
      expect(by(active.id)).toEqual([['STARTED', '2026-09-01', null, 'DAY', false, 'BACKFILL']]);
      expect(by(paused.id)).toEqual([['STARTED', '2026-08-01', null, 'DAY', false, 'BACKFILL'], ['PAUSED', '2026-10-05', null, 'DAY', false, 'BACKFILL']]);
      expect(by(stopped.id)).toEqual([['STARTED', '2026-08-15', null, 'DAY', false, 'BACKFILL'], ['STOPPED', '2026-11-01', null, 'DAY', false, 'BACKFILL']]);
      expect(by(done.id)).toEqual([['STARTED', '2026-10-01', null, 'DAY', false, 'BACKFILL'], ['COMPLETED', '2026-11-20', null, 'DAY', false, 'BACKFILL']]);
      expect(by(notStarted.id)).toEqual([]);
      expect(by(days.id)).toEqual([['RECORDED', '2024-03-10', '2024-03-12', 'DAY', false, 'BACKFILL']]);
      expect(by(month.id)).toEqual([['RECORDED', '2024-03-01', null, 'MONTH', true, 'BACKFILL']]);
      expect(by(exact.id)).toEqual([['RECORDED', '2024-05-03', null, 'DAY', false, 'BACKFILL']]); // 19:30 UTC is 3 May in India
      // Nothing else: no RESUMED, no EXTENDED, no second STARTED; the reason words came across as stored; intakes untouched.
      expect(rows.map((r) => r.type).filter((t) => t === 'RESUMED' || t === 'EXTENDED')).toEqual([]);
      expect(rows.find((r) => r.type === 'PAUSED')?.reason).toBe('planted reason');
      expect(await sys(() => prisma().intakeEntry.count())).toBe(intakesBefore);
      // The timeline reads them: the prescribed-not-started course has no entry at all.
      const d = await timeline(a);
      expect(titles(d).filter((t) => t.includes('Testmed Prescribed'))).toEqual([]);
      expect(entry(d, 'Took Testmed Days').date).toMatchObject({ from: '2024-03-10', to: '2024-03-12', precision: 'day', approximate: false });
      expect(entry(d, 'Took Testmed Month').date).toMatchObject({ from: '2024-03', to: null, precision: 'month', approximate: true });
    });
  });

  // ------------------------------------------------------------------------------------------- dates and titles from checked fields

  describe('D1 and D4: dates and titles come from checked fields only', () => {
    it('AT-TL-01: a lab report is dated by its collection date, never by the day it was added', async () => {
      await seed(a, 'laboratory_report', {
        createdAt: new Date('2026-12-05T08:00:00Z'),
        details: { labName: 'City Lab', collectedDate: '2026-02-02', reportedDate: '2026-02-04' },
        items: [
          { group: 'results', kind: 'result', section: 'Lipid profile', fields: { testName: 'Testmed Chol', result: '4.1', unit: 'mmol/L' } },
          { group: 'results', kind: 'result', section: 'Lipid profile', fields: { testName: 'Testmed HDL', result: '1.2', unit: 'mmol/L' } },
        ],
      });
      const d = await timeline(a);
      expect(d.entries).toHaveLength(1);
      const e = d.entries[0];
      expect(e).toMatchObject({ type: 'LAB_REPORT', filterType: 'TESTS', title: 'Lab report · Lipid profile', detail: '2 results · City Lab', status: 'verified', notChecked: false });
      expect(e.date).toEqual({ from: '2026-02-02', to: null, precision: 'day', approximate: false, basis: 'COLLECTION' });
      // No value or flag of any result is on the timeline.
      expect(JSON.stringify(d)).not.toMatch(/4\.1|1\.2|mmol/);
      expect(d.years).toEqual([{ year: 2026, count: 1 }]);
    });

    it('a lab report with only a report date is dated by it; with neither it has no date', async () => {
      await seed(a, 'laboratory_report', { details: { labName: 'City Lab', reportedDate: '2026-03-04' } });
      await seed(a, 'laboratory_report', { details: { labName: 'Other Lab' } });
      const d = await timeline(a);
      expect(d.entries[0].date).toMatchObject({ from: '2026-03-04', basis: 'REPORT' });
      expect(d.entries[1].date).toBeNull();
    });

    it('an unchecked record is listed as not checked: no title, detail or date from its read text (D1)', async () => {
      await seed(a, 'consultation', {
        createdAt: new Date('2026-12-05T08:00:00Z'),
        detailsState: 'needs_check',
        details: { doctorName: 'Dr. Unchecked Name', specialty: 'Planted specialty', visitDate: '2026-10-12', clinicName: 'Planted Clinic' },
        items: [{ group: 'diagnosis', kind: 'diagnosis', state: 'needs_check', fields: { text: 'Planted unchecked diagnosis' } }],
      });
      const d = await timeline(a);
      expect(d.entries).toHaveLength(1);
      expect(d.entries[0]).toMatchObject({ title: 'Visit', detail: null, date: null, notChecked: true, status: 'unverified' });
      expect(JSON.stringify(d.entries)).not.toMatch(/Unchecked Name|Planted|2026-10-12|2026-12-05/);
      expect(d.notices).toEqual({ needsChecking: 1, noDate: 1 });
    });

    it('a visit, a prescription and another document take their checked words and their date', async () => {
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Meera Iyer', specialty: 'Endocrinology', visitDate: '2026-10-12' } });
      await seed(a, 'prescription', { details: { doctorName: 'Dr. Rao', documentDate: '2026-10-12' }, items: [{ group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed A' } }, { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed B' } }] });
      await seed(a, 'other_document', { details: { subtype: 'medical_certificate', issuer: 'Dr. Rao', documentDate: '2026-10-12' } });
      await seed(a, 'imaging_report', { details: { testType: 'MRI', bodyPart: 'Lumbar spine', centreName: 'City Imaging', studyDate: '2026-09-01', reportDate: '2026-09-03' } });
      const d = await timeline(a, '?date=2026-10-12');
      // Same-day order: visit, other doctor document, prescription.
      expect(d.entries.map((e: any) => [e.type, e.title, e.detail])).toEqual([
        ['VISIT', 'Visit · Dr. Meera Iyer', 'Endocrinology'],
        ['OTHER_DOCUMENT', 'Medical certificate · Dr. Rao', null],
        ['PRESCRIPTION', 'Prescription · Dr. Rao', '2 medicines'],
      ]);
      const all = await timeline(a);
      expect(entry(all, 'MRI · Lumbar spine')).toMatchObject({ detail: 'City Imaging', date: { from: '2026-09-01', basis: 'STUDY' } });
    });

    it('AT-TL-03 and AT-TL-18: a stay spans its dates, holds its procedure, and a stay over a year end sits in the admission year', async () => {
      await seed(a, 'hospitalization', {
        details: { hospitalName: 'Apollo Hospital', admissionDate: '2026-11-03', dischargeDate: '2026-11-07' },
        items: [{ group: 'procedures', kind: 'procedure', fields: { name: 'Appendix removal', date: '2026-11-04' } }],
      });
      await seed(a, 'hospitalization', { details: { hospitalName: 'City Hospital', admissionDate: '2025-12-30', dischargeDate: '2026-01-03' } });
      await seed(a, 'hospitalization', { details: { hospitalName: 'Still In Hospital', admissionDate: '2026-12-09' } });
      const d = await timeline(a);
      const stay = entry(d, 'Hospital stay · Apollo Hospital');
      expect(stay).toMatchObject({ type: 'HOSPITAL_STAY', detail: '1 procedure', ongoing: false });
      expect(stay.date).toMatchObject({ from: '2026-11-03', to: '2026-11-07', precision: 'day', basis: 'ADMISSION' });
      expect(stay.contains).toEqual([{ itemId: expect.any(String), entryId: expect.stringMatching(/^p_/), title: 'Procedure · Appendix removal', date: expect.objectContaining({ from: '2026-11-04' }) }]);
      const proc = entry(d, 'Procedure · Appendix removal');
      expect(proc).toMatchObject({ date: { from: '2026-11-04' }, parentEntryId: stay.id, detail: 'During your stay at Apollo Hospital' });
      const cross = entry(d, 'Hospital stay · City Hospital');
      expect(cross.date).toMatchObject({ from: '2025-12-30', to: '2026-01-03' });
      expect(d.years.map((y: any) => y.year)).toEqual([2026, 2025]);
      expect(entry(d, 'Hospital stay · Still In Hospital')).toMatchObject({ ongoing: true, date: { from: '2026-12-09', to: null } });
    });

    it('AT-TL-04: a bill is never on the timeline, in a count, a notice or the summary', async () => {
      await seed(a, 'medical_bill', { details: { providerName: 'City Pharmacy', billDate: '2026-10-12' } });
      await seed(a, 'medical_bill', { detailsState: 'needs_check', details: { providerName: 'City Pharmacy' } });
      const d = await timeline(a);
      expect(d).toMatchObject({ entries: [], total: 0, notices: { needsChecking: 0, noDate: 0 }, years: [], typesPresent: [] });
      const sum = (await as(a).get('/records/summary')).body.data;
      expect(sum.timeline).toEqual({ count: 0, latest: null });
    });

    it('AT-TL-06: a record with no date is listed last, in Dates not known, and counted', async () => {
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Dated', visitDate: '2020-01-15' } });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Undated' } });
      await seed(a, 'laboratory_report', { details: { labName: 'City Lab' } });
      const d = await timeline(a);
      expect(d.entries.map((e: any) => e.date === null)).toEqual([false, true, true]);
      expect(d.notices.noDate).toBe(2);
      expect(d.years).toEqual([{ year: 2020, count: 1 }]);
    });

    it('rule 13: a partial date stays partial and sorts at the start of its period', async () => {
      await seed(a, 'laboratory_report', { details: { labName: 'City Lab', collectedDate: '2024-03' } });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. March', visitDate: '2024-03-15' } });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Year', visitDate: '2024' } });
      const d = await timeline(a);
      expect(d.entries.map((e: any) => [e.title, e.date.from, e.date.precision])).toEqual([
        ['Visit · Dr. March', '2024-03-15', 'day'],
        ['Lab report', '2024-03', 'month'],
        ['Visit · Dr. Year', '2024', 'year'],
      ]);
      // A partial date is not a day: the day view never finds it.
      expect((await timeline(a, '?date=2024-03-01')).entries).toEqual([]);
    });

    it('vaccination: one entry per checked dose with a date; a checked dose with no date is not placed', async () => {
      await seed(a, 'vaccination', {
        details: { issuer: 'City Clinic' },
        items: [
          { group: 'doses', kind: 'dose', fields: { vaccineName: 'Testvax', doseLabel: 'Dose 1', dateGiven: '2026-01-10' } },
          { group: 'doses', kind: 'dose', fields: { vaccineName: 'Testvax', doseLabel: 'Dose 2', dateGiven: '2026-02-10' } },
          { group: 'doses', kind: 'dose', fields: { vaccineName: 'Testvax', doseLabel: 'Dose 3' } },
          { group: 'doses', kind: 'dose', state: 'needs_check', fields: { vaccineName: 'Planted unchecked vaccine', dateGiven: '2026-03-10' } },
        ],
      });
      const d = await timeline(a);
      expect(d.entries.map((e: any) => [e.title, e.date.from])).toEqual([
        ['Vaccination · Testvax · Dose 2', '2026-02-10'],
        ['Vaccination · Testvax · Dose 1', '2026-01-10'],
      ]);
      // A vaccination record nobody has checked is still listed, so it can be checked.
      await seed(a, 'vaccination', { detailsState: 'needs_check', details: { issuer: 'x' }, items: [{ group: 'doses', kind: 'dose', state: 'needs_check', fields: { vaccineName: 'Planted', dateGiven: '2026-03-10' } }] });
      const d2 = await timeline(a);
      expect(d2.entries.at(-1)).toMatchObject({ title: 'Vaccination', date: null, notChecked: true });
    });

    it('saved, not-deleted records only: a staged upload and a deleted record never appear (S-RX-02)', async () => {
      await seed(a, 'consultation', { saved: false, details: { doctorName: 'Dr. Staged', visitDate: '2026-10-01' } });
      await seed(a, 'consultation', { deleted: true, details: { doctorName: 'Dr. Deleted', visitDate: '2026-10-01' } });
      expect((await timeline(a)).entries).toEqual([]);
    });

    it('a genetic record is a neutral Restricted record: no words, no detail, never found by search', async () => {
      await seed(a, 'genetic_report', { details: { reportDate: '2026-05-05', laboratory: 'Planted Genetics Lab', testName: 'Planted gene panel' } });
      const d = await timeline(a);
      expect(d.entries).toHaveLength(1);
      expect(d.entries[0]).toMatchObject({ type: 'RESTRICTED', title: 'Restricted record', detail: null, restricted: true, filterType: null, date: { from: '2026-05-05' } });
      expect(JSON.stringify(d)).not.toContain('Planted');
      expect((await timeline(a, '?q=Planted')).entries).toEqual([]);
      expect((await timeline(a, '?q=restricted')).entries).toEqual([]);
      const pre = (await as(a).get(`/medical-timeline/entries/${d.entries[0].id}/preview`)).body.data;
      expect(pre).toMatchObject({ fields: [], lists: [] });
      expect(JSON.stringify(pre)).not.toContain('Planted');
    });
  });

  // ------------------------------------------------------------------------------------------- courses on the timeline

  describe('D3: medicines are course events only, never doses', () => {
    it('AT-TL-11: a medicine stopped on 1 Dec reads Stopped, with its reason, and no dose row exists', async () => {
      at('2026-11-15');
      const c = await makeCourse(a, { nameAsWritten: 'Testmed B', strength: '10 mg' }, { times: ['08:00', '20:00'], startDate: '2026-11-01' });
      await as(a).post(`/courses/${c.id}/intakes`, { status: 'taken' });
      at('2026-12-01');
      await as(a).post(`/courses/${c.id}/stop`, { reason: 'Finished the plan' });
      const intakesBefore = await sys(() => prisma().intakeEntry.count());
      const d = await timeline(a);
      expect(entry(d, 'Stopped Testmed B 10 mg')).toMatchObject({ type: 'MEDICINE', kind: 'STOPPED', filterType: 'MEDICINES', reason: 'Finished the plan', detail: 'Finished the plan', date: { from: '2026-12-01', basis: 'COURSE' }, opens: { type: 'MEDICINE', id: c.id } });
      expect(d.entries.map((e: any) => e.type).sort()).toEqual(['MEDICINE', 'MEDICINE']);
      expect(d.entries.map((e: any) => e.kind).sort()).toEqual(['STARTED', 'STOPPED']);
      // Reading the timeline writes nothing, and no entry is a dose, a Taken or a Missed.
      expect(await sys(() => prisma().intakeEntry.count())).toBe(intakesBefore);
      expect(JSON.stringify(d)).not.toMatch(/taken|missed|skipped|adherence/i);
    });

    it('AT-TL-16: paused on 1 Nov and resumed on 10 Nov shows both', async () => {
      at('2026-10-20');
      const c = await makeCourse(a);
      at('2026-11-01');
      await as(a).post(`/courses/${c.id}/pause`, { reason: 'Planted pause reason' });
      at('2026-11-10');
      await as(a).post(`/courses/${c.id}/resume`);
      const d = await timeline(a, '?types=MEDICINES');
      expect(d.entries.map((e: any) => [e.kind, e.date.from])).toEqual([['RESUMED', '2026-11-10'], ['PAUSED', '2026-11-01'], ['STARTED', '2026-10-20']]);
      expect(entry(d, 'Paused Testmed A 500 mg').reason).toBe('Planted pause reason');
    });

    it('AT-TL-14: a prescribed-not-started course makes only its prescription entry, never a Started one', async () => {
      await sys(() => prisma().course.create({ data: { patientProfileId: a.patientProfileId, kind: 'medicine', nameAsWritten: 'Testmed Old', status: 'INACTIVE', source: 'PRESCRIBED' } }));
      await seed(a, 'prescription', { details: { documentDate: '2015-05-05', doctorName: 'Dr. Old' }, items: [{ group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed Old' } }] });
      const d = await timeline(a);
      expect(d.entries.map((e: any) => e.type)).toEqual(['PRESCRIPTION']);
    });

    it('AT-TL-15: a medicine taken "a few days in March 2024" is one "Took" entry with its own dates, never a dose', async () => {
      at('2026-12-11');
      const few = await as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed C', strength: '250 mg', when: { type: 'few_days', from: '2024-03-10', to: '2024-03-12', timesPerDay: 2 } });
      expect(few.status, JSON.stringify(few.body)).toBe(201);
      const month = await as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed D', when: { type: 'once', approximate: { label: 'earlier', month: '2024-03' } } });
      expect(month.status, JSON.stringify(month.body)).toBe(201);
      const period = await as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed E', when: { type: 'period', fromMonth: '2023-11', toMonth: '2024-01', approximate: true } });
      expect(period.status).toBe(201);
      const yesterday = await as(a).post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed F', when: { type: 'once', approximate: { label: 'yesterday' } } });
      expect(yesterday.status).toBe(201);
      const d = await timeline(a);
      expect(d.entries.every((e: any) => e.type === 'MEDICINE_TAKEN' && e.kind === 'TOOK')).toBe(true);
      // Six intake rows were made for the few days, but the timeline holds ONE entry for the course.
      expect(d.entries.filter((e: any) => e.title === 'Took Testmed C 250 mg')).toHaveLength(1);
      expect(entry(d, 'Took Testmed C 250 mg').date).toEqual({ from: '2024-03-10', to: '2024-03-12', precision: 'day', approximate: false, basis: 'RECORDED' });
      expect(entry(d, 'Took Testmed D').date).toEqual({ from: '2024-03', to: null, precision: 'month', approximate: true, basis: 'RECORDED' });
      expect(entry(d, 'Took Testmed E').date).toEqual({ from: '2023-11', to: '2024-01', precision: 'month', approximate: true, basis: 'RECORDED' });
      expect(entry(d, 'Took Testmed F').date).toMatchObject({ from: '2026-12-10', approximate: false });
      // A recorded medicine has no Started event and is never Completed on the timeline.
      expect(d.entries.map((e: any) => e.kind)).not.toContain('STARTED');
    });
  });

  // ------------------------------------------------------------------------------------------- conditions and reactions

  describe('conditions and reactions', () => {
    const condition = (over: Record<string, unknown>) => as(a).post('/conditions', { nameAsTyped: 'Testmed condition', status: 'CURRENT', certainty: 'CONFIRMED', ...over });

    it('AT-TL-08: Since 2019 and no Until is one Started entry in 2019, and no Added entry; no Since is no entry', async () => {
      expect((await condition({ nameAsTyped: 'Testmed high pressure', since: { year: 2019 } })).status).toBe(201);
      expect((await condition({ nameAsTyped: 'Testmed no since' })).status).toBe(201);
      const d = await timeline(a);
      expect(d.entries).toHaveLength(1);
      expect(d.entries[0]).toMatchObject({ title: 'Started: Testmed high pressure', type: 'CONDITION', kind: 'STARTED', filterType: 'CONDITIONS', date: { from: '2019', precision: 'year', basis: 'SINCE' } });
      expect(JSON.stringify(d)).not.toMatch(/Added/i);
    });

    it('AT-TL-17: a not-confirmed condition shows Started with its certainty; Over comes from Until; private is marked', async () => {
      await condition({ nameAsTyped: 'Testmed maybe', certainty: 'SUSPECTED', since: { year: 2022, month: 6 } });
      await condition({ nameAsTyped: 'Testmed old TB', status: 'PAST', since: { year: 2010 }, until: { year: 2011, month: 4 } });
      await condition({ nameAsTyped: 'Testmed private', since: { year: 2020 }, isPrivate: true });
      const d = await timeline(a);
      expect(entry(d, 'Started: Testmed maybe')).toMatchObject({ certainty: 'SUSPECTED', date: { from: '2022-06', precision: 'month' }, isPrivate: false });
      expect(entry(d, 'Over: Testmed old TB')).toMatchObject({ kind: 'OVER', date: { from: '2011-04' } });
      expect(entry(d, 'Started: Testmed old TB').date.from).toBe('2010');
      expect(entry(d, 'Started: Testmed private').isPrivate).toBe(true);
    });

    it('a removed condition is gone from the timeline, and comes back when restored', async () => {
      const c = (await condition({ nameAsTyped: 'Testmed gone', since: { year: 2020 } })).body.data;
      await as(a).post(`/conditions/${c.id}/remove`, {});
      expect((await timeline(a)).entries).toEqual([]);
      await as(a).post(`/conditions/${c.id}/restore`, {});
      expect((await timeline(a)).entries).toHaveLength(1);
    });

    it('AT-TL-05: a reaction in 2019 is shown as 2019, with no invented day; one with no When is not placed', async () => {
      const al = await sys(() => prisma().allergy.create({ data: { patientProfileId: a.patientProfileId, allergenAsTyped: 'Testmed penicillin' } }));
      await sys(() => prisma().allergyReaction.create({ data: { allergyId: al.id, patientProfileId: a.patientProfileId, whatHappened: 'Rash', whenYear: 2019 } }));
      await sys(() => prisma().allergyReaction.create({ data: { allergyId: al.id, patientProfileId: a.patientProfileId, whatHappened: 'Itch', whenYear: 2021, whenMonth: 3 } }));
      await sys(() => prisma().allergyReaction.create({ data: { allergyId: al.id, patientProfileId: a.patientProfileId, whatHappened: 'Not sure when' } }));
      const d = await timeline(a, '?types=REACTIONS');
      expect(d.entries.map((e: any) => [e.title, e.date.from, e.date.precision])).toEqual([
        ['Reaction · Testmed penicillin · Itch', '2021-03', 'month'],
        ['Reaction · Testmed penicillin · Rash', '2019', 'year'],
      ]);
      expect(d.entries[1].opens).toEqual({ type: 'REACTION', id: al.id });
    });
  });

  // ------------------------------------------------------------------------------------------- filters, search, day view, card

  describe('filters, search, the day view and the condition card', () => {
    async function world() {
      await seed(a, 'consultation', { sections: NO_MEDICINES, details: { doctorName: 'Dr. Meera Iyer', specialty: 'Endocrinology', clinicName: 'Apollo Clinic', visitDate: '2026-10-12' }, items: [{ group: 'diagnosis', kind: 'diagnosis', fields: { text: 'Testmed asthma' } }, { group: 'notes', kind: 'advice', fields: { text: 'Avoid dust and smoke' } }] });
      await seed(a, 'laboratory_report', { details: { labName: 'City Lab', collectedDate: '2026-10-12' }, items: [{ group: 'results', kind: 'result', fields: { testName: 'Testmed HbA1c', result: '7.1' } }] });
      await seed(a, 'hospitalization', { sections: NO_MEDICINES, details: { hospitalName: 'Apollo Hospital', admissionDate: '2026-06-01', dischargeDate: '2026-06-03' } });
      await seed(a, 'vaccination', { details: {}, items: [{ group: 'doses', kind: 'dose', fields: { vaccineName: 'Testvax', dateGiven: '2026-01-10' } }] });
      await seed(a, 'consultation', { detailsState: 'needs_check', details: { doctorName: 'Dr. Planted Hidden', visitDate: '2026-09-09' }, items: [{ group: 'diagnosis', kind: 'diagnosis', state: 'needs_check', fields: { text: 'Planted hiddenword' } }] });
      at('2026-10-01');
      const c = await makeCourse(a, { nameAsWritten: 'Testmed Inhaler', strength: null });
      at('2026-12-11');
      return c;
    }

    it('AT-TL-09: types combine, typesPresent holds only the chips with entries, and no filter is All', async () => {
      await world();
      const all = await timeline(a);
      expect(all.typesPresent).toEqual(['VISITS', 'HOSPITAL', 'TESTS', 'MEDICINES', 'VACCINATIONS']);
      const both = await timeline(a, '?types=VACCINATIONS&types=TESTS');
      expect(both.entries.map((e: any) => e.type).sort()).toEqual(['LAB_REPORT', 'VACCINATION']);
      expect((await timeline(a, '?types=VACCINATIONS,TESTS')).total).toBe(2);
      expect((await timeline(a, '?types=CONDITIONS')).entries).toEqual([]);
      // The notice line and the chips ignore the filter.
      expect(both.notices).toEqual(all.notices);
      expect(both.typesPresent).toEqual(all.typesPresent);
    });

    it('AT-TL-27: needsChecking shows only records not fully checked, and notices count them', async () => {
      await world();
      const d = await timeline(a, '?needsChecking=true');
      expect(d.entries.map((e: any) => [e.title, e.notChecked])).toEqual([['Visit', true]]);
      expect(d.notices).toEqual({ needsChecking: 1, noDate: 1 });
    });

    it('AT-TL-22: the day view lists everything from one day, in the same-day order', async () => {
      await world();
      const d = await timeline(a, '?date=2026-10-12');
      expect(d.entries.map((e: any) => e.type)).toEqual(['VISIT', 'LAB_REPORT']);
    });

    it('AT-TL-23 and D6: search finds checked words, shows what matched, and never finds an unchecked word', async () => {
      await world();
      const apollo = await timeline(a, '?q=apollo');
      expect(apollo.entries.map((e: any) => e.title)).toEqual(['Visit · Dr. Meera Iyer', 'Hospital stay · Apollo Hospital']);
      expect(apollo.entries[1].matched).toEqual([{ field: 'hospitalName', text: 'Apollo Hospital' }]);
      expect((await timeline(a, '?q=smoke')).entries.map((e: any) => e.type)).toEqual(['VISIT']); // the doctor's words
      expect((await timeline(a, '?q=hba1c')).entries.map((e: any) => e.type)).toEqual(['LAB_REPORT']); // a test name
      expect((await timeline(a, '?q=inhaler')).entries.map((e: any) => e.type)).toEqual(['MEDICINE']); // a medicine
      expect((await timeline(a, '?q=testvax')).entries).toHaveLength(1);
      expect((await timeline(a, '?q=meera%20endocrinology')).entries).toHaveLength(1);
      // Unchecked words and values never match.
      for (const word of ['hiddenword', 'Planted', 'Hidden', '7.1']) expect((await timeline(a, `?q=${word}`)).entries, word).toEqual([]);
      // Search combines with a filter.
      expect((await timeline(a, '?q=apollo&types=HOSPITAL')).entries).toHaveLength(1);
    });

    it('search covers a condition and a reaction the person entered', async () => {
      await as(a).post('/conditions', { nameAsTyped: 'Testmed migraine', status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 2015 } });
      const al = await sys(() => prisma().allergy.create({ data: { patientProfileId: a.patientProfileId, allergenAsTyped: 'Testmed dust' } }));
      await sys(() => prisma().allergyReaction.create({ data: { allergyId: al.id, patientProfileId: a.patientProfileId, whatHappened: 'Sneezing', whenYear: 2018 } }));
      expect((await timeline(a, '?q=migraine')).entries.map((e: any) => e.type)).toEqual(['CONDITION']);
      expect((await timeline(a, '?q=sneezing')).entries.map((e: any) => e.type)).toEqual(['REACTION']);
    });

    it('AT-TL-20, 28 and 29: the condition filter shows what is linked, with plain counts and "more records mention it"', async () => {
      const cond = (await as(a).post('/conditions', { nameAsTyped: 'Testmed asthma', status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 2010 } })).body.data;
      const visit = await seed(a, 'consultation', { sections: NO_MEDICINES, details: { doctorName: 'Dr. Linked', visitDate: '2026-10-12' } });
      const unchecked = await seed(a, 'hospitalization', { detailsState: 'needs_check', details: { hospitalName: 'Planted Hospital', admissionDate: '2026-05-01' } });
      const lab = await seed(a, 'laboratory_report', { details: { labName: 'Other lab', collectedDate: '2026-04-01' } });
      // Two records mention asthma in checked diagnosis words but are not linked; one was dismissed.
      const m1 = await seed(a, 'consultation', { details: { doctorName: 'Dr. M1', visitDate: '2026-03-01' }, items: [{ group: 'diagnosis', kind: 'diagnosis', fields: { text: 'Testmed Asthma' } }] });
      const m2 = await seed(a, 'consultation', { details: { doctorName: 'Dr. M2', visitDate: '2026-02-01' }, items: [{ group: 'diagnosis', kind: 'diagnosis', fields: { text: 'testmed asthma' } }] });
      const m3 = await seed(a, 'consultation', { details: { doctorName: 'Dr. M3', visitDate: '2026-01-01' }, items: [{ group: 'diagnosis', kind: 'diagnosis', fields: { text: 'Testmed asthma' } }] });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Unc', visitDate: '2025-01-01' }, items: [{ group: 'diagnosis', kind: 'diagnosis', state: 'needs_check', fields: { text: 'Testmed asthma' } }] });
      expect((await as(a).post(`/conditions/suggestions/${m3.itemIds[1]}/dismiss`, {})).status).toBe(200);
      for (const r of [visit, unchecked]) expect((await as(a).post(`/conditions/${cond.id}/records`, { recordId: r.recordId })).status).toBe(200);
      const course = await makeCourse(a, { nameAsWritten: 'Testmed Puffer' });
      expect((await as(a).post(`/conditions/${cond.id}/courses`, { courseId: course.id })).status).toBe(200);
      void lab; void m1; void m2;

      const d = await timeline(a, `?conditionId=${cond.id}`);
      expect(d.entries.map((e: any) => e.title).sort()).toEqual(['Hospital stay', 'Started: Testmed asthma', 'Started Testmed Puffer 500 mg', 'Visit · Dr. Linked'].sort());
      expect(d.conditionCard).toEqual({
        id: cond.id,
        name: 'Testmed asthma',
        status: 'CURRENT',
        certainty: 'CONFIRMED',
        isPrivate: false,
        since: { year: 2010, month: null },
        until: null,
        counts: { visits: 1, hospitalStays: 1, medicines: 1, tests: 0, vaccinations: 0, prescriptions: 0, otherDocuments: 0 },
        includesNotChecked: 1,
        moreRecordsMention: 2,
      });
      // The unchecked stay stays in, marked, and its read name is not shown.
      expect(entry(d, 'Hospital stay')).toMatchObject({ notChecked: true, date: null });
      // AT-TL-29: tapping "Visits" adds a type to the filter.
      const visits = await timeline(a, `?conditionId=${cond.id}&types=VISITS`);
      expect(visits.entries.map((e: any) => e.title)).toEqual(['Visit · Dr. Linked']);
      // Without the filter there is no card.
      expect((await timeline(a)).conditionCard).toBeNull();
    });

    it('a removed, merged or another patient condition is a 404, and so is a malformed id', async () => {
      const cb = (await as(b).post('/conditions', { nameAsTyped: 'Testmed B condition', status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 2001 } })).body.data;
      const ca = (await as(a).post('/conditions', { nameAsTyped: 'Testmed A condition', status: 'CURRENT', certainty: 'CONFIRMED' })).body.data;
      expect((await as(a).get(`/medical-timeline?conditionId=${cb.id}`)).status).toBe(404);
      expect((await as(a).get('/medical-timeline?conditionId=not-an-id')).status).toBe(404);
      expect((await as(a).get(`/medical-timeline?conditionId=${crypto.randomUUID()}`)).status).toBe(404);
      expect((await as(a).get(`/medical-timeline?conditionId=${ca.id}`)).status).toBe(200);
      await as(a).post(`/conditions/${ca.id}/remove`, {});
      expect((await as(a).get(`/medical-timeline?conditionId=${ca.id}`)).status).toBe(404);
    });
  });

  // ------------------------------------------------------------------------------------------- the preview

  describe('the preview, with a per-field checked flag', () => {
    it('AT-TL-26: an unchecked record previews its read words with checked false; a checked one with checked true', async () => {
      const un = await seed(a, 'consultation', {
        detailsState: 'needs_check',
        details: { doctorName: 'Dr. Read Name', specialty: 'Cardiology', visitDate: '2026-10-12' },
        items: [{ group: 'diagnosis', kind: 'diagnosis', state: 'needs_check', fields: { text: 'Read diagnosis' } }, { group: 'medicines', kind: 'medicine', state: 'needs_check', fields: { medicineName: 'Testmed A', strength: '500 mg' } }],
      });
      const ck = await seed(a, 'consultation', { sections: NO_MEDICINES, details: { doctorName: 'Dr. Checked', visitDate: '2026-10-13' } });
      const d = await timeline(a);
      const unEntry = d.entries.find((e: any) => e.id === `r_${un.recordId}`);
      expect(unEntry).toMatchObject({ title: 'Visit', status: 'unverified', notChecked: true, progress: { checked: 0, total: 3 } });
      const pre = (await as(a).get(`/medical-timeline/entries/${unEntry.id}/preview`)).body.data;
      expect(pre).toMatchObject({ status: 'unverified', notChecked: true, hasUncheckedFields: true, open: { type: 'RECORD', id: un.recordId } });
      expect(pre.entry.title).toBe('Visit');
      const f = (key: string) => pre.fields.find((x: any) => x.key === key);
      expect(f('doctorName')).toEqual({ key: 'doctorName', value: 'Dr. Read Name', checked: false });
      expect(f('visitDate')).toEqual({ key: 'visitDate', value: '2026-10-12', checked: false });
      const lists = Object.fromEntries(pre.lists.map((l: any) => [l.key, l.items.map((i: any) => i.fields.map((x: any) => [x.key, x.value, x.checked]))]));
      expect(lists.diagnoses).toEqual([[['text', 'Read diagnosis', false]]]);
      expect(lists.medicines).toEqual([[['medicineName', 'Testmed A', false], ['strength', '500 mg', false], ['form', null, false]]]);
      const preChecked = (await as(a).get(`/medical-timeline/entries/r_${ck.recordId}/preview`)).body.data;
      expect(preChecked).toMatchObject({ status: 'verified', notChecked: false, hasUncheckedFields: false });
      expect(preChecked.fields.find((x: any) => x.key === 'doctorName')).toEqual({ key: 'doctorName', value: 'Dr. Checked', checked: true });
    });

    it('a partly checked record keeps its checked and unchecked items apart', async () => {
      const r = await seed(a, 'consultation', {
        details: { doctorName: 'Dr. Part', visitDate: '2026-10-12' },
        items: [{ group: 'diagnosis', kind: 'diagnosis', state: 'needs_check', fields: { text: 'Read only' } }, { group: 'diagnosis', kind: 'diagnosis', state: 'edited', fields: { text: 'Fixed by you' } }],
      });
      const e = (await timeline(a)).entries[0];
      expect(e).toMatchObject({ title: 'Visit · Dr. Part', status: 'partially_verified', notChecked: false });
      const pre = (await as(a).get(`/medical-timeline/entries/r_${r.recordId}/preview`)).body.data;
      expect(pre.lists[0].items.map((i: any) => [i.fields[0].value, i.checked, i.fields[0].checked])).toEqual([['Read only', false, false], ['Fixed by you', true, true]]);
      expect(pre.hasUncheckedFields).toBe(true);
    });

    it('a lab preview shows a count of results and never a value, a unit or a flag', async () => {
      const lab = await seed(a, 'laboratory_report', {
        details: { labName: 'City Lab', collectedDate: '2026-02-02' },
        items: [
          { group: 'results', kind: 'result', fields: { testName: 'Testmed Chol', result: '9.99', unit: 'mmol/L', flag: 'H' } },
          { group: 'results', kind: 'result', state: 'needs_check', fields: { testName: 'Testmed Other', result: '8.88' } },
        ],
      });
      const pre = (await as(a).get(`/medical-timeline/entries/r_${lab.recordId}/preview`)).body.data;
      expect(pre.fields.filter((x: any) => x.key.startsWith('resultCount'))).toEqual([{ key: 'resultCount', value: '1', checked: true }, { key: 'resultCountNotChecked', value: '1', checked: false }]);
      expect(JSON.stringify(pre)).not.toMatch(/9\.99|8\.88|mmol|"H"|Testmed Chol/);
    });

    it('a medicine, a condition and a reaction preview their own details', async () => {
      at('2026-10-01');
      const c = await makeCourse(a);
      const cond = (await as(a).post('/conditions', { nameAsTyped: 'Testmed cond', status: 'CURRENT', certainty: 'SUSPECTED', since: { year: 2020 } })).body.data;
      const d = await timeline(a);
      const started = entry(d, 'Started Testmed A 500 mg');
      const p1 = (await as(a).get(`/medical-timeline/entries/${started.id}/preview`)).body.data;
      expect(p1.open).toEqual({ type: 'MEDICINE', id: c.id });
      expect(p1.fields.find((x: any) => x.key === 'medicine')).toEqual({ key: 'medicine', value: 'Testmed A 500 mg', checked: true });
      const p2 = (await as(a).get(`/medical-timeline/entries/s_${cond.id}/preview`)).body.data;
      expect(p2.open).toEqual({ type: 'CONDITION', id: cond.id });
      expect(p2.fields.find((x: any) => x.key === 'certainty').value).toBe('SUSPECTED');
    });

    it('a malformed, unknown or another patient entry id is a 404', async () => {
      const mine = await seed(a, 'consultation', { details: { doctorName: 'Dr. A', visitDate: '2026-10-12' } });
      const id = `r_${mine.recordId}`;
      expect((await as(a).get(`/medical-timeline/entries/${id}/preview`)).status).toBe(200);
      expect((await as(a).get(`/medical-timeline/entries/${id.toUpperCase().replace('R_', 'r_')}/preview`)).status).toBe(200);
      for (const bad of ['nonsense', `x_${mine.recordId}`, `r_${crypto.randomUUID()}`, 'r_123', `z_${mine.recordId}`, mine.recordId, `r_${mine.recordId}_extra`]) {
        expect((await as(a).get(`/medical-timeline/entries/${bad}/preview`)).status, bad).toBe(404);
      }
      expect((await as(b).get(`/medical-timeline/entries/${id}/preview`)).status).toBe(404);
      expect((await as(b).get(`/medical-timeline/entries/${id}/preview`)).body).toEqual((await as(a).get(`/medical-timeline/entries/r_${crypto.randomUUID()}/preview`)).body);
      expect((await as(a).get(`/medical-timeline/entries/${id}/preview?patientProfileId=${b.patientProfileId}`)).status).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------- query rules, pages, summary

  describe('query rules (D21)', () => {
    it('unknown keys, including patientProfileId, a bad type, a bad date, a bad limit and a bad cursor are 400', async () => {
      for (const qs of [`?patientProfileId=${a.patientProfileId}`, '?foo=1', '?types=NOPE', '?types=TESTS,NOPE', '?date=2026-02-30', '?date=2026-2-3', '?limit=0', '?limit=101', '?limit=x', '?needsChecking=yes', '?cursor=@@@', `?cursor=${Buffer.from('[1,2]').toString('base64url')}`]) {
        const res = await as(a).get(`/medical-timeline${qs}`);
        expect(res.status, qs).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect((await request(app).get(`${API}/medical-timeline`)).status).toBe(401);
    });

    it('B never sees A, and A never sees B', async () => {
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Planted A', visitDate: '2026-10-12' } });
      await makeCourse(a, { nameAsWritten: 'Testmed Planted A' });
      expect((await timeline(b)).entries).toEqual([]);
      expect((await timeline(b, '?q=planted')).entries).toEqual([]);
      expect((await timeline(a)).entries).toHaveLength(2);
    });
  });

  describe('AT-TL-12: a 15-year synthetic set pages without gaps or duplicates', () => {
    it('every entry appears exactly once, in order, at any page size, and the year list is complete', async () => {
      const courseIds: string[] = [];
      for (let year = 2012; year <= 2026; year++) {
        const course = await sys(() => prisma().course.create({ data: { patientProfileId: a.patientProfileId, kind: 'medicine', nameAsWritten: `Testmed Y${year}`, status: 'ACTIVE' } }));
        courseIds.push(course.id);
        await sys(() =>
          prisma().courseEvent.createMany({
            data: [
              { patientProfileId: a.patientProfileId, courseId: course.id, type: 'STARTED', occurredOn: new Date(`${year}-03-05T00:00:00Z`) },
              { patientProfileId: a.patientProfileId, courseId: course.id, type: 'STOPPED', occurredOn: new Date(`${year}-09-05T00:00:00Z`) },
            ],
          }),
        );
        await sys(() => prisma().condition.create({ data: { patientProfileId: a.patientProfileId, nameAsTyped: `Testmed cond ${year}`, status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: year } }));
        const al = await sys(() => prisma().allergy.create({ data: { patientProfileId: a.patientProfileId, allergenAsTyped: `Testmed allergen ${year}` } }));
        await sys(() => prisma().allergyReaction.create({ data: { allergyId: al.id, patientProfileId: a.patientProfileId, whatHappened: 'Rash', whenYear: year, whenMonth: 3 } }));
        // Two records on the same day: only the order rules and the id break the tie.
        for (let n = 0; n < 2; n++) await seed(a, 'laboratory_report', { details: { labName: `City Lab ${n}`, collectedDate: `${year}-03-05` } });
      }
      // Records with no date, and a stay that crosses a year end.
      for (let n = 0; n < 4; n++) await seed(a, 'consultation', { details: { doctorName: `Dr. Undated ${n}` } });
      await seed(a, 'hospitalization', { details: { hospitalName: 'City Hospital', admissionDate: '2019-12-30', dischargeDate: '2020-01-03' } });

      const expectedTotal = 15 * (2 + 1 + 1 + 2) + 4 + 1;
      const big = await timeline(a, '?limit=100');
      expect(big.total).toBe(expectedTotal);
      expect(big.entries).toHaveLength(expectedTotal);
      expect(big.nextCursor).toBeNull();
      expect(big.years).toHaveLength(15);
      expect(big.years[0]).toEqual({ year: 2026, count: 6 });
      expect(big.years.find((y: any) => y.year === 2019).count).toBe(7); // the stay is placed in 2019
      expect(new Set(big.entries.map((e: any) => e.id)).size).toBe(expectedTotal);
      // Dated first, newest first; the undated group last.
      const days = big.entries.map((e: any) => (e.date ? (e.date.precision === 'year' ? `${e.date.from}-01-01` : e.date.precision === 'month' ? `${e.date.from}-01` : e.date.from) : null));
      const firstUndated = days.indexOf(null);
      expect(firstUndated).toBe(expectedTotal - 4);
      expect(days.slice(firstUndated).every((x: string | null) => x === null)).toBe(true);
      const dated = days.slice(0, firstUndated) as string[];
      expect([...dated].sort().reverse()).toEqual(dated);

      for (const size of [1, 7, 10, 33, 50]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page: any = await timeline(a, `?limit=${size}${cursor ? `&cursor=${cursor}` : ''}`);
          expect(page.entries.length).toBeLessThanOrEqual(size);
          expect(page.total).toBe(expectedTotal);
          seen.push(...page.entries.map((e: any) => e.id));
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor && pages < 400);
        expect(seen, `limit ${size}`).toEqual(big.entries.map((e: any) => e.id));
      }
      // A filter pages the same way.
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await timeline(a, `?types=MEDICINES&limit=8${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...page.entries.map((e: any) => e.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(30);
      expect(new Set(seen).size).toBe(30);
      void courseIds;
    });
  });

  describe('GET /records/summary: the latest timeline entry', () => {
    it('carries the count and the newest dated entry type and date, never a title; the future is not latest', async () => {
      await seed(a, 'hospitalization', { details: { hospitalName: 'Apollo Hospital', admissionDate: '2026-11-03', dischargeDate: '2026-11-07' } });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Meera Iyer', visitDate: '2026-10-12' } });
      await seed(a, 'consultation', { details: { doctorName: 'Dr. Undated' } });
      // A medicine that starts after today is on the timeline but is not "latest".
      await makeCourse(a, { nameAsWritten: 'Testmed Later' }, { times: ['08:00'], startDate: '2027-01-01' });
      const sum = (await as(a).get('/records/summary')).body.data;
      expect(sum.timeline).toEqual({
        count: 4,
        latest: { type: 'HOSPITAL_STAY', kind: null, filterType: 'HOSPITAL', date: { from: '2026-11-03', to: '2026-11-07', precision: 'day', approximate: false, basis: 'ADMISSION' } },
      });
      expect(JSON.stringify(sum.timeline)).not.toMatch(/Apollo|Meera|Testmed/);
      expect((await as(b).get('/records/summary')).body.data.timeline).toEqual({ count: 0, latest: null });
    });
  });

  describe('rule 8: no names or values in audit', () => {
    it('course routes audit codes and ids only, and the timeline writes no audit row', async () => {
      at('2026-10-01');
      const c = await makeCourse(a, { nameAsWritten: 'Testmed Planted Audit' });
      await as(a).post(`/courses/${c.id}/pause`, { reason: 'planted-reason-xyzzy' });
      await timeline(a);
      await as(a).get(`/medical-timeline/entries/c_${(await sys(() => prisma().courseEvent.findFirstOrThrow({ where: { courseId: c.id } }))).id}/preview`);
      const rows = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: a.userId } }));
      expect(rows.map((r) => r.action).sort()).toEqual(['COURSE_CREATED', 'COURSE_PAUSED']);
      expect(JSON.stringify(rows)).not.toMatch(/Planted|xyzzy/);
    });
  });
});
