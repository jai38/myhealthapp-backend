/**
 * Plan v2 Phase 10 T2: the sync rules. The paused period (D5), `clientEntryId` on dose entries (D14), `If-Match` and
 * CHANGED_ELSEWHERE on the covered edit routes (D15), and the app-version and maintenance gates (D11).
 * Synthetic data only ("Asha Test", "Testmed A 500 mg").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env, validateProductionConfig } from '../src/config/env.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { slotsBetween, inPause, type VersionFacts } from '../src/modules/medicines/engine.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);
const prisma = () => getPrismaClient();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quoted = (updatedAt: string) => `"${updatedAt}"`;

// ---------------------------------------------------------------------------------------------- D5: the paused period

describe('Phase 10 T2 D5: a paused period makes no doses (rules 14 and 15)', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    clock = ist('2026-12-10', '07:00');
    app = createApp({ now: () => clock });
  });
  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
  });
  const at = (date: string, time: string) => {
    clock = ist(date, time);
  };
  async function create(schedule: Record<string, unknown> = { times: ['08:00', '20:00'] }) {
    const res = await as(a).post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  }
  const pause = (startedAt: Date, endedAt: Date | null) => sys(() => prisma().accountPause.create({ data: { patientProfileId: a.patientProfileId, startedAt, endedAt } }));
  const today = async () => (await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data;
  const statuses = async () => ((await today()).groups.flatMap((g: any) => g.doses) as any[]).map((d) => `${d.scheduledTime} ${d.status}`);
  const entries = () => sys(() => prisma().intakeEntry.count());

  it('a whole paused day has no dose, no Not confirmed and no Missed, and the hero counts nothing (adherence ignores it)', async () => {
    await create();
    await pause(ist('2026-12-10', '00:00'), ist('2026-12-11', '00:00'));
    at('2026-12-10', '22:30');
    const t = await today();
    expect(t.groups).toEqual([]);
    expect(t.hero).toMatchObject({ taken: 0, total: 0, dueNow: 0, needsConfirming: 0, nextDose: null, allDone: false });
    // Rule 15: nothing was synthesized into the history, not even a Missed.
    expect(await entries()).toBe(0);
    expect(JSON.stringify(t)).not.toMatch(/MISSED|NOT_CONFIRMED/);
  });

  it('only the doses inside the pause go; a dose before it stays Not confirmed and one after it is as usual', async () => {
    await create();
    await pause(ist('2026-12-10', '18:00'), ist('2026-12-10', '21:00'));
    at('2026-12-10', '22:30');
    expect(await statuses()).toEqual(['08:00 NOT_CONFIRMED']);
    expect((await today()).hero).toMatchObject({ total: 1, needsConfirming: 1 });
    // The same day with no pause for comparison, on a second patient.
    const b = await createPatient({ fullName: 'Ravi Test' });
    const made = await request(app).post(`${API}/courses`).set('Authorization', b.token).send({ kind: 'medicine', nameAsWritten: 'Testmed B', schedule: { times: ['08:00', '20:00'] } });
    expect(made.status).toBe(201);
    const bToday = (await request(app).get(`${API}/today?timeZone=${KOLKATA}`).set('Authorization', b.token)).body.data;
    expect(bToday.groups.flatMap((g: any) => g.doses).map((d: any) => `${d.scheduledTime} ${d.status}`)).toEqual(['08:00 NOT_CONFIRMED', '20:00 NOT_CONFIRMED']);
  });

  it('an open pause makes no doses either, and a pause is per patient', async () => {
    await create();
    await pause(ist('2026-12-10', '00:00'), null);
    at('2026-12-10', '22:30');
    expect(await statuses()).toEqual([]);
    const b = await createPatient({ fullName: 'Ravi Test' });
    await request(app).post(`${API}/courses`).set('Authorization', b.token).send({ kind: 'medicine', nameAsWritten: 'Testmed B', schedule: { times: ['08:00'] } });
    expect((await request(app).get(`${API}/today?timeZone=${KOLKATA}`).set('Authorization', b.token)).body.data.groups).toHaveLength(1);
  });

  it('a dose inside a pause cannot be recorded, and nothing is written', async () => {
    const c = await create();
    await pause(ist('2026-12-10', '00:00'), ist('2026-12-11', '00:00'));
    at('2026-12-10', '22:30');
    for (const status of ['taken', 'skipped', 'missed']) {
      const res = await as(a).post(`/courses/${c.id}/intakes`, { status, scheduledDate: '2026-12-10', scheduledTime: '08:00', ...(status === 'skipped' ? { skipReason: 'OTHER' } : {}) });
      expect(res.status, status).toBe(400);
      expect(res.body.error.fields[0].path).toBe('scheduledTime');
    }
    expect(await entries()).toBe(0);
  });

  it('the course detail and its next dose skip the pause', async () => {
    const c = await create();
    await pause(ist('2026-12-10', '18:00'), ist('2026-12-10', '21:00'));
    at('2026-12-10', '22:30');
    const detail = (await as(a).get(`/courses/${c.id}?timeZone=${KOLKATA}`)).body.data;
    expect(detail.todaysDoses.map((d: any) => `${d.scheduledTime} ${d.status}`)).toEqual(['08:00 NOT_CONFIRMED']);
  });

  it('a course whose end date falls inside a pause still completes', async () => {
    at('2026-12-01', '07:00');
    const c = await create({ times: ['08:00'], startDate: '2026-12-01', endDate: '2026-12-05' });
    await pause(ist('2026-12-03', '00:00'), ist('2026-12-08', '00:00'));
    at('2026-12-10', '07:00');
    const detail = (await as(a).get(`/courses/${c.id}`)).body.data;
    expect(detail.status).toBe('COMPLETED');
    expect(detail.endedAsPlanned).toBe(true);
    expect(detail.nextDose).toBeNull();
    const history = (await as(a).get('/courses?tab=history')).body.data;
    expect(history.courses.map((x: any) => x.id)).toContain(c.id);
    expect(await entries()).toBe(0);
  });

  it('the medical timeline lists no dose, Missed or Not confirmed for a paused stretch (rules 14 and 15)', async () => {
    await create();
    await pause(ist('2026-12-10', '00:00'), ist('2026-12-11', '00:00'));
    at('2026-12-12', '09:00');
    const res = await as(a).get('/medical-timeline');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/missed|not.?confirmed|"taken"|adherence/i);
    expect(await entries()).toBe(0);
  });

  it('the engine: a pause is half-open, [start, end)', () => {
    const v: VersionFacts = { id: 'v', version: 1, timesOfDay: ['08:00', '20:00'], daysOfWeek: [], startDate: '2026-12-10', endDate: null, asNeeded: false, timeZone: KOLKATA, effectiveFrom: null, effectiveUntil: null };
    const span = { start: ist('2026-12-10', '08:00'), end: ist('2026-12-10', '20:00') };
    expect(inPause(ist('2026-12-10', '08:00'), [span])).toBe(true);
    expect(inPause(ist('2026-12-10', '20:00'), [span])).toBe(false);
    expect(slotsBetween([v], '2026-12-10', '2026-12-10', [span]).map((s) => s.time)).toEqual(['20:00']);
    expect(slotsBetween([v], '2026-12-10', '2026-12-10').map((s) => s.time)).toEqual(['08:00', '20:00']);
  });
});

describe('Phase 10 T2 D5: coming back from a deactivation leaves the paused hours empty', () => {
  useDb();
  const CONSENT = '2026-11-health-data-v1';
  let ip = 0;
  const freshIp = () => `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

  it('deactivate, come back later the same day: the evening dose of the paused hours is not a dose, nothing is Missed', async () => {
    const clock = { now: new Date('2026-12-12T10:00:00.000Z') }; // 15:30 in Kolkata
    const wa = new MemoryWhatsAppSender();
    const service = new PhoneAuthService({
      store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: wa,
      hmacSecret: env.OTP_HMAC_SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: 100000,
      clock: () => clock.now,
    });
    const app = createApp({ phoneAuthService: service, storageProvider: new MemoryStorageProvider(), readingProvider: new MockReadingProvider(), now: () => clock.now });
    const dev = { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' as const };
    const phone = '+919876520077';
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    const signIn = async () => {
      const r = await request(app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
      const v = await request(app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(phone), device: dev });
      expect(v.status, JSON.stringify(v.body)).toBe(200);
      clock.now = new Date(clock.now.getTime() + 200_000);
      return v.body.data;
    };
    const s = await signIn();
    expect((await request(app).put(`${API}/auth/account`).set(bearer(s.accessToken)).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: CONSENT })).status).toBe(200);
    const made = await request(app).post(`${API}/courses`).set(bearer(s.accessToken)).send({ kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00', '20:00'] } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await request(app).post(`${API}/account/deactivate`).set(bearer(s.accessToken))).status).toBe(200);

    clock.now = new Date('2026-12-12T16:30:00.000Z'); // 22:00 in Kolkata: past the 20:00 dose
    const reply = await signIn();
    expect(reply.outcome).toBe('reactivate_required');
    const back = await request(app).post(`${API}/auth/account/reactivate`).send({ actionToken: reply.actionToken });
    expect(back.status, JSON.stringify(back.body)).toBe(200);

    const today = (await request(app).get(`${API}/today?timeZone=${KOLKATA}`).set(bearer(back.body.data.accessToken))).body.data;
    const doses = today.groups.flatMap((g: any) => g.doses).map((d: any) => `${d.scheduledTime} ${d.status}`);
    // 08:00 was before the deactivation (a normal Not confirmed). 20:00 was inside the pause: it is not a dose at all.
    expect(doses).toEqual(['08:00 NOT_CONFIRMED']);
    expect(await sys(() => prisma().intakeEntry.count())).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------- D14: clientEntryId

describe('Phase 10 T2 D14: clientEntryId on POST /courses/:id/intakes', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let clock: Date;
  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}${url}`).set('Authorization', p.token).send(body ?? {}),
    del: (url: string) => request(app).delete(`${API}${url}`).set('Authorization', p.token),
  });
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    clock = ist('2026-12-10', '22:00');
    app = createApp({ now: () => clock });
  });
  async function course(p: TestPatient, name = 'Testmed A 500 mg') {
    const res = await as(p).post('/courses', { kind: 'medicine', nameAsWritten: name, schedule: { times: ['08:00', '20:00'], startDate: '2026-12-10' } });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  }
  const entries = () => sys(() => prisma().intakeEntry.findMany());
  const taken = (clientEntryId: string, over: Record<string, unknown> = {}) => ({
    status: 'taken',
    scheduledDate: '2026-12-10',
    scheduledTime: '08:00',
    actualAt: '2026-12-10T08:05:00+05:30',
    clientEntryId,
    ...over,
  });

  it('the same id twice gives one entry: 201 the first time, 200 with the first entry after', async () => {
    const id = await course(a);
    const cid = crypto.randomUUID();
    const first = await as(a).post(`/courses/${id}/intakes`, taken(cid));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await as(a).post(`/courses/${id}/intakes`, taken(cid));
    expect(again.status).toBe(200);
    expect(again.body.data.entry).toEqual(first.body.data.entry);
    expect(again.body.data.dose.status).toBe('TAKEN');
    expect(await entries()).toHaveLength(1);
    expect((await entries())[0]!.clientEntryId).toBe(cid);
    // The id is not in the entry's public shape: it is the phone's own.
    expect(first.body.data.entry).not.toHaveProperty('clientEntryId');
    // One audit row for the one entry.
    expect(await sys(() => prisma().auditEvent.count({ where: { action: 'INTAKE_RECORDED' } }))).toBe(1);
  });

  it('the same id with a different body is 409 IDEMPOTENCY_KEY_REUSED and writes nothing', async () => {
    const id = await course(a);
    const other = await course(a, 'Testmed B 250 mg');
    const cid = crypto.randomUUID();
    expect((await as(a).post(`/courses/${id}/intakes`, taken(cid))).status).toBe(201);
    const differing: Array<[string, string, object]> = [
      ['another time slot', id, taken(cid, { scheduledTime: '20:00' })],
      ['another status', id, { status: 'skipped', scheduledDate: '2026-12-10', scheduledTime: '08:00', skipReason: 'OTHER', clientEntryId: cid }],
      ['another tap time', id, taken(cid, { actualAt: '2026-12-10T09:40:00+05:30' })],
      ['another course', other, taken(cid)],
      ['no slot', id, { status: 'taken', actualAt: '2026-12-10T08:05:00+05:30', clientEntryId: cid }],
    ];
    for (const [label, courseId, body] of differing) {
      const res = await as(a).post(`/courses/${courseId}/intakes`, body);
      expect(res.status, label).toBe(409);
      expect(res.body.error.code, label).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(await entries()).toHaveLength(1);
  });

  it('a late replay keeps the tap time and does not move it to now', async () => {
    const id = await course(a);
    const cid = crypto.randomUUID();
    const tap = '2026-12-10T08:05:00+05:30';
    const first = await as(a).post(`/courses/${id}/intakes`, taken(cid, { actualAt: tap }));
    expect(first.status).toBe(201);
    expect(first.body.data.entry.actualAt).toBe(new Date(tap).toISOString());
    // Two days later the phone sends the same action again.
    clock = ist('2026-12-12', '09:00');
    const late = await as(a).post(`/courses/${id}/intakes`, taken(cid, { actualAt: tap }));
    expect(late.status).toBe(200);
    expect(late.body.data.entry.actualAt).toBe(new Date(tap).toISOString());
    expect((await entries())[0]!.actualAt!.toISOString()).toBe(new Date(tap).toISOString());
  });

  it('a first send that arrives late (a new id, a tap time two days old) is stored at the tap time', async () => {
    const id = await course(a);
    clock = ist('2026-12-12', '09:00');
    const tap = '2026-12-10T08:05:00+05:30';
    const res = await as(a).post(`/courses/${id}/intakes`, taken(crypto.randomUUID(), { actualAt: tap }));
    expect(res.status).toBe(201);
    expect(res.body.data.entry.actualAt).toBe(new Date(tap).toISOString());
    expect(res.body.data.entry.occurredAt).toBe(new Date(tap).toISOString());
  });

  it('the 2-minute future rule still applies to a replay', async () => {
    const id = await course(a);
    const res = await as(a).post(`/courses/${id}/intakes`, taken(crypto.randomUUID(), { actualAt: '2026-12-10T23:30:00+05:30' }));
    expect(res.status).toBe(400);
    expect(await entries()).toHaveLength(0);
  });

  it('two copies sent at once make one entry and no error', async () => {
    const id = await course(a);
    const cid = crypto.randomUUID();
    const sent = await Promise.all(Array.from({ length: 5 }, () => as(a).post(`/courses/${id}/intakes`, taken(cid))));
    expect(sent.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(sent.map((r) => r.body.data.entry.id)).size).toBe(1);
    expect(await entries()).toHaveLength(1);
  });

  it('the id is per patient: another patient can use the same id, and cannot reach this patient\'s entry (rules 3 and 4)', async () => {
    const mine = await course(a);
    const theirs = await course(b, 'Testmed C');
    const cid = crypto.randomUUID();
    expect((await as(a).post(`/courses/${mine}/intakes`, taken(cid))).status).toBe(201);
    expect((await as(b).post(`/courses/${theirs}/intakes`, taken(cid))).status).toBe(201);
    expect(await entries()).toHaveLength(2);
    // Another patient's course with an id they know is 404, and says nothing about the id.
    const probe = await as(b).post(`/courses/${mine}/intakes`, taken(cid));
    expect(probe.status).toBe(404);
    expect(JSON.stringify(probe.body)).not.toContain('IDEMPOTENCY');
  });

  it('is optional and must be a UUID; without it nothing changes from before', async () => {
    const id = await course(a);
    expect((await as(a).post(`/courses/${id}/intakes`, taken('not-a-uuid'))).status).toBe(400);
    const { clientEntryId: _drop, ...plain } = taken('x');
    const one = await as(a).post(`/courses/${id}/intakes`, plain);
    expect(one.status).toBe(201);
    // The same dose again, with no id, is still INTAKE_EXISTS (409).
    const two = await as(a).post(`/courses/${id}/intakes`, plain);
    expect(two.status).toBe(409);
    expect(two.body.error.code).toBe('INTAKE_EXISTS');
    expect(await entries()).toHaveLength(1);
    expect((await entries())[0]!.clientEntryId).toBeNull();
  });

  it('a new id for a dose that already has an entry is still INTAKE_EXISTS: another phone recorded it (D14 refused-on-replay)', async () => {
    const id = await course(a);
    expect((await as(a).post(`/courses/${id}/intakes`, taken(crypto.randomUUID()))).status).toBe(201);
    const second = await as(a).post(`/courses/${id}/intakes`, taken(crypto.randomUUID(), { actualAt: '2026-12-10T08:30:00+05:30' }));
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('INTAKE_EXISTS');
    expect(await entries()).toHaveLength(1);
  });

  it('a replay of a Skip makes a Skip, never a Taken (rule 14), and an Undo is not undone by an old replay of another id', async () => {
    const id = await course(a);
    const cid = crypto.randomUUID();
    const skip = { status: 'skipped', scheduledDate: '2026-12-10', scheduledTime: '08:00', skipReason: 'OTHER', clientEntryId: cid };
    const first = await as(a).post(`/courses/${id}/intakes`, skip);
    expect(first.status).toBe(201);
    expect((await as(a).post(`/courses/${id}/intakes`, skip)).body.data.entry.status).toBe('skipped');
    expect((await entries()).map((e) => e.status)).toEqual(['skipped']);
    // Undo removes the entry; the dose is Not confirmed again, not Taken.
    expect((await as(a).del(`/intakes/${first.body.data.entry.id}`)).status).toBe(200);
    expect(await entries()).toHaveLength(0);
    const today = (await as(a).get(`/today?timeZone=${KOLKATA}`)).body.data;
    expect(today.groups.flatMap((g: any) => g.doses).find((d: any) => d.scheduledTime === '08:00').status).toBe('NOT_CONFIRMED');
  });

  it('a replay is refused 404 when the course is gone, and writes nothing', async () => {
    const id = await course(a);
    expect((await as(a).del(`/courses/${id}`)).status).toBe(204);
    const res = await as(a).post(`/courses/${id}/intakes`, taken(crypto.randomUUID()));
    expect(res.status).toBe(404);
    expect(await entries()).toHaveLength(0);
  });

  it('migration 0017 added a nullable column and a per-patient unique index', async () => {
    const cols = await sys(() => prisma().$queryRaw<Array<{ is_nullable: string; data_type: string }>>`SELECT is_nullable, data_type FROM information_schema.columns WHERE table_name = 'intake_entries' AND column_name = 'client_entry_id'`);
    expect(cols).toEqual([{ is_nullable: 'YES', data_type: 'uuid' }]);
    const idx = await sys(() => prisma().$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE tablename = 'intake_entries' AND indexname = 'intake_entries_patient_profile_id_client_entry_id_key'`);
    expect(idx[0]!.indexdef).toMatch(/UNIQUE.*\(patient_profile_id, client_entry_id\)/);
  });
});

// ---------------------------------------------------------------------------------------------- D15: If-Match

const CLEAR_RX = {
  sections: { medicines: 'found' },
  items: [
    { group: 'details', kind: 'details', page: 1, box: [20, 30, 200, 970], line: 'Dr. A. Test', fields: { nameOnDocument: { text: 'Asha Test' }, documentDate: { text: '12 Oct 2026', value: '2026-10-12' }, doctorName: { text: 'Dr. A. Test' }, clinicName: { text: 'Testmed Clinic' } } },
    { group: 'medicines', kind: 'medicine', page: 1, box: [250, 40, 330, 960], line: 'Tab Testmed A 500 mg 1-0-1', fields: { medicineName: { text: 'Testmed A' }, strength: { text: '500 mg' }, frequency: { text: '1-0-1' } } },
  ],
};

describe('Phase 10 T2 D15: If-Match and CHANGED_ELSEWHERE', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  let storage: MemoryStorageProvider;
  const call = (p: TestPatient, method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, body?: object, ifMatch?: string) => {
    let r = request(app)[method](`${API}${url}`).set('Authorization', p.token);
    if (ifMatch !== undefined) r = r.set('If-Match', ifMatch);
    return body === undefined ? r : r.send(body);
  };
  const expectStale = (res: request.Response, current: string | null) => {
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('CHANGED_ELSEWHERE');
    expect(res.body.error.details).toEqual({ updatedAt: current });
  };

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage, readingProvider: new MockReadingProvider({ extractions: { prescription: CLEAR_RX } }) });
  });

  describe('courses: PATCH /courses/:id and PUT /courses/:id/schedule', () => {
    async function course() {
      const res = await call(a, 'post', '/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'] } });
      return res.body.data as { id: string; updatedAt: string };
    }
    const read = async (id: string) => (await call(a, 'get', `/courses/${id}`)).body.data;

    it('a stale header writes nothing (no detail change, no history row); a fresh one and no header both write', async () => {
      const c = await course();
      await sleep(5);
      const e1 = await call(a, 'patch', `/courses/${c.id}`, { nameAsWritten: 'Testmed A 250 mg' });
      expect(e1.status).toBe(200);
      const u1 = e1.body.data.updatedAt as string;
      expect(u1 > c.updatedAt).toBe(true);
      const stale = await call(a, 'patch', `/courses/${c.id}`, { nameAsWritten: 'Testmed Stale' }, quoted(c.updatedAt));
      expectStale(stale, u1);
      expect((await read(c.id)).nameAsWritten).toBe('Testmed A 250 mg');
      expect(await sys(() => prisma().courseDetailHistory.count({ where: { courseId: c.id } }))).toBe(1);
      await sleep(5);
      const fresh = await call(a, 'patch', `/courses/${c.id}`, { nameAsWritten: 'Testmed A 125 mg' }, quoted(u1));
      expect(fresh.status).toBe(200);
      expect(fresh.body.data.nameAsWritten).toBe('Testmed A 125 mg');
      expect(fresh.body.data.updatedAt > u1).toBe(true);
    });

    it('a schedule change moves the course updatedAt, and a stale header writes no version', async () => {
      const c = await course();
      await sleep(5);
      const put = await call(a, 'put', `/courses/${c.id}/schedule`, { times: ['09:00'] });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      const u1 = put.body.data.updatedAt as string;
      expect(u1 > c.updatedAt).toBe(true);
      expect(put.body.data.schedule.times).toEqual(['09:00']);
      await sleep(5);
      const stale = await call(a, 'put', `/courses/${c.id}/schedule`, { times: ['10:00'] }, quoted(c.updatedAt));
      expectStale(stale, u1);
      expect(await sys(() => prisma().scheduleVersion.count({ where: { courseId: c.id } }))).toBe(2);
      expect((await read(c.id)).schedule.times).toEqual(['09:00']);
      const fresh = await call(a, 'put', `/courses/${c.id}/schedule`, { times: ['10:00'] }, quoted(u1));
      expect(fresh.status).toBe(200);
      expect(await sys(() => prisma().scheduleVersion.count({ where: { courseId: c.id } }))).toBe(3);
      // The reminder switch is a change to the course too: an old header goes stale after it.
      await sleep(5);
      const u2 = fresh.body.data.updatedAt as string;
      expect((await call(a, 'patch', `/courses/${c.id}/reminders`, { remindersOn: true })).status).toBe(200);
      expectStale(await call(a, 'patch', `/courses/${c.id}`, { notes: 'x' }, quoted(u2)), (await read(c.id)).updatedAt);
    });

    it('recording a dose does not move the course updatedAt (a tap is not an edit)', async () => {
      const c = await course();
      await sleep(5);
      const tap = await call(a, 'post', `/courses/${c.id}/intakes`, { status: 'taken', actualAt: new Date().toISOString() });
      expect(tap.status).toBe(201);
      expect((await read(c.id)).updatedAt).toBe(c.updatedAt);
    });

    it('a missing header behaves as today; a malformed one is 400; a wildcard is no check', async () => {
      const c = await course();
      expect((await call(a, 'patch', `/courses/${c.id}`, { notes: 'one' })).status).toBe(200);
      expect((await call(a, 'patch', `/courses/${c.id}`, { notes: 'two' }, '*')).status).toBe(200);
      const bad = await call(a, 'patch', `/courses/${c.id}`, { notes: 'three' }, '"yesterday"');
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION_ERROR');
      expect(bad.body.error.fields[0].path).toBe('If-Match');
      expect((await read(c.id)).notes).toBe('two');
    });

    it('another patient\'s course is 404 whatever the header says, never 409 (rule 4)', async () => {
      const c = await course();
      const res = await call(b, 'patch', `/courses/${c.id}`, { notes: 'x' }, quoted(c.updatedAt));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(await call(b, 'put', `/courses/${c.id}/schedule`, { times: ['10:00'] }, quoted('2020-01-01T00:00:00.000Z'))).toMatchObject({ status: 404 });
    });
  });

  describe('records: PATCH /records/:id and the item edit and check routes', () => {
    const post = (url: string, body: object = {}, ifMatch?: string) => call(a, 'post', url, body, ifMatch);
    async function newRecord(): Promise<string> {
      const pdf = await PDFDocument.create();
      pdf.addPage([400, 600]).drawText('Testmed page 1');
      const bytes = Buffer.from(await pdf.save());
      const intent = await post('/documents/upload-intent', { filename: 'rx.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
      const key: string = intent.body.data.storageKey;
      await storage.putObject(key, a.patientProfileId, bytes, 'application/pdf');
      const confirm = await post('/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
      const rec = await post('/records', { documentIds: [confirm.body.data.id] });
      expect(rec.status).toBe(201);
      await (app.locals.readingService as { idle(): Promise<void> }).idle();
      expect((await post(`/records/${rec.body.data.id}/type`, { type: 'prescription' })).status).toBe(200);
      return rec.body.data.id;
    }
    const record = async (id: string) => (await call(a, 'get', `/records/${id}`)).body.data;
    const reading = async (id: string) => (await call(a, 'get', `/records/${id}/reading`)).body.data;
    const med = async (id: string) => (await reading(id)).items.find((i: any) => i.group === 'medicines');

    it('PATCH /records/:id: stale writes nothing', async () => {
      const id = await newRecord();
      const r0 = await record(id);
      await sleep(5);
      const renamed = await call(a, 'patch', `/records/${id}`, { title: 'Testmed visit' });
      expect(renamed.status).toBe(200);
      const u1 = renamed.body.data.updatedAt as string;
      expect(u1 > r0.updatedAt).toBe(true);
      expectStale(await call(a, 'patch', `/records/${id}`, { title: 'Stale' }, quoted(r0.updatedAt)), u1);
      expect((await record(id)).title).toBe('Testmed visit');
      expect((await call(a, 'patch', `/records/${id}`, { title: 'Fresh' }, quoted(u1))).status).toBe(200);
      expect((await call(a, 'patch', `/records/${id}`, { title: 'No header' })).status).toBe(200);
      expect((await record(id)).title).toBe('No header');
    });

    it('every item route: a stale header writes nothing, and a change bumps the record updatedAt', async () => {
      const id = await newRecord();
      const stale = (await record(id)).updatedAt as string;
      const m0 = await med(id);
      await sleep(5);
      // A change with no header works as before and moves the record's updatedAt.
      const edit = await call(a, 'patch', `/records/${id}/reading/items/${m0.id}`, { fields: { strength: '250 mg' } });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      const u1 = edit.body.recordUpdatedAt as string;
      expect(u1 > stale).toBe(true);
      expect((await record(id)).updatedAt).toBe(u1);
      const before = JSON.stringify((await reading(id)).items);

      const routes: Array<[string, 'post' | 'patch', string, object]> = [
        ['edit', 'patch', `/records/${id}/reading/items/${m0.id}`, { fields: { strength: '125 mg' } }],
        ['confirm', 'post', `/records/${id}/reading/items/${m0.id}/confirm`, {}],
        ['unable', 'post', `/records/${id}/reading/items/${m0.id}/unable`, { fields: ['strength'] }],
        ['remove', 'post', `/records/${id}/reading/items/${m0.id}/remove`, {}],
        ['restore', 'post', `/records/${id}/reading/items/${m0.id}/restore`, {}],
        ['add', 'post', `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed Z' } }],
        ['group', 'post', `/records/${id}/reading/groups/medicines/confirm`, { decision: 'none' }],
      ];
      for (const [label, method, url, body] of routes) {
        expectStale(await call(a, method, url, body, quoted(stale)), u1);
        expect(JSON.stringify((await reading(id)).items), label).toBe(before);
        expect((await record(id)).updatedAt, label).toBe(u1);
      }
      // With the fresh header each works, and its reply says the new updatedAt to send next.
      const ok = await call(a, 'post', `/records/${id}/reading/items/${m0.id}/confirm`, {}, quoted(u1));
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body.recordUpdatedAt).toBe((await record(id)).updatedAt);
      expect(ok.body.recordUpdatedAt > u1).toBe(true);
      const removed = await call(a, 'post', `/records/${id}/reading/items/${m0.id}/remove`, {}, quoted(ok.body.recordUpdatedAt));
      expect(removed.status).toBe(200);
      const added = await call(a, 'post', `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed Z' } }, quoted(removed.body.recordUpdatedAt));
      expect(added.status).toBe(201);
      expect(added.body.recordUpdatedAt > removed.body.recordUpdatedAt).toBe(true);
    });

    it('another patient\'s record is 404 with any header', async () => {
      const id = await newRecord();
      const u = (await record(id)).updatedAt as string;
      expect((await call(b, 'patch', `/records/${id}`, { title: 'x' }, quoted(u))).status).toBe(404);
      const m = await med(id);
      expect((await call(b, 'post', `/records/${id}/reading/items/${m.id}/confirm`, {}, quoted(u))).status).toBe(404);
      expect((await call(b, 'post', `/records/${id}/reading/items/${m.id}/confirm`, {}, quoted('2020-01-01T00:00:00.000Z'))).status).toBe(404);
    });
  });

  describe('the patient\'s own details', () => {
    it('PUT /patient/health-profile: updatedAt is exposed, a stale header writes nothing, even for a request that would change nothing', async () => {
      const first = await call(a, 'get', '/patient/health-profile');
      expect(first.body.data.updatedAt).toBeNull();
      const put1 = await call(a, 'put', '/patient/health-profile', { bloodGroup: 'O_POS' });
      expect(put1.status, JSON.stringify(put1.body)).toBe(200);
      const u1 = put1.body.data.updatedAt as string;
      expect(u1).toEqual(expect.any(String));
      await sleep(5);
      const put2 = await call(a, 'put', '/patient/health-profile', { height: { value: 170, unit: 'cm' } });
      const u2 = put2.body.data.updatedAt as string;
      expect(u2 > u1).toBe(true);
      expectStale(await call(a, 'put', '/patient/health-profile', { bloodGroup: 'A_POS' }, quoted(u1)), u2);
      expectStale(await call(a, 'put', '/patient/health-profile', {}, quoted(u1)), u2);
      const now = (await call(a, 'get', '/patient/health-profile')).body.data;
      expect(now.bloodGroup).toBe('O_POS');
      expect(now.updatedAt).toBe(u2);
      // The weight reading is not written by a stale save either.
      expectStale(await call(a, 'put', '/patient/health-profile', { weight: { value: 60, unit: 'kg' } }, quoted(u1)), u2);
      expect(await sys(() => prisma().measurement.count())).toBe(0);
      await sleep(5);
      const fresh = await call(a, 'put', '/patient/health-profile', { bloodGroup: 'A_POS' }, quoted(u2));
      expect(fresh.status).toBe(200);
      expect(fresh.body.data.bloodGroup).toBe('A_POS');
      // A weight-only save has no profile field to change, and still moves updatedAt.
      await sleep(5);
      const weight = await call(a, 'put', '/patient/health-profile', { weight: { value: 60, unit: 'kg' } });
      expect(weight.body.data.updatedAt > fresh.body.data.updatedAt).toBe(true);
      expect((await call(a, 'put', '/patient/health-profile', { bloodGroup: 'B_POS' })).status).toBe(200);
    });

    it('PATCH /patient/allergies/:id', async () => {
      const made = await call(a, 'post', '/patient/allergies', { allergenAsTyped: 'Testmed A', kind: 'ALLERGY', certainty: 'CONFIRMED' });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const id = made.body.data.id as string;
      const u0 = made.body.data.updatedAt as string;
      await sleep(5);
      const e1 = await call(a, 'patch', `/patient/allergies/${id}`, { notes: 'one' });
      expect(e1.status).toBe(200);
      const u1 = e1.body.data.updatedAt as string;
      expectStale(await call(a, 'patch', `/patient/allergies/${id}`, { notes: 'stale' }, quoted(u0)), u1);
      expect((await call(a, 'get', `/patient/allergies/${id}`)).body.data.notes).toBe('one');
      expect((await call(a, 'patch', `/patient/allergies/${id}`, { notes: 'fresh' }, quoted(u1))).status).toBe(200);
      expect((await call(b, 'patch', `/patient/allergies/${id}`, { notes: 'x' }, quoted(u1))).status).toBe(404);
    });

    it('PATCH /conditions/:id', async () => {
      const made = await call(a, 'post', '/conditions', { nameAsTyped: 'Testmed Condition Alpha', status: 'CURRENT', certainty: 'CONFIRMED' });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const id = made.body.data.id as string;
      const u0 = made.body.data.updatedAt as string;
      expect(u0).toEqual(expect.any(String));
      await sleep(5);
      const e1 = await call(a, 'patch', `/conditions/${id}`, { notes: 'one' });
      expect(e1.status).toBe(200);
      const u1 = e1.body.data.updatedAt as string;
      expect(u1 > u0).toBe(true);
      expectStale(await call(a, 'patch', `/conditions/${id}`, { notes: 'stale' }, quoted(u0)), u1);
      expect((await call(a, 'get', `/conditions/${id}`)).body.data.notes).toBe('one');
      expect((await call(a, 'patch', `/conditions/${id}`, { notes: 'fresh' }, quoted(u1))).status).toBe(200);
      expect((await call(b, 'patch', `/conditions/${id}`, { notes: 'x' }, quoted(u1))).status).toBe(404);
    });

    it('PUT /patient/emergency-contact: stale writes nothing, and a contact removed elsewhere is not brought back', async () => {
      const p1 = await call(a, 'put', '/patient/emergency-contact', { name: 'Ravi Test', relationship: 'Brother', phone: '98765 43210' });
      expect(p1.status).toBe(200);
      const u1 = p1.body.data.updatedAt as string;
      await sleep(5);
      const p2 = await call(a, 'put', '/patient/emergency-contact', { name: 'Ravi Test', relationship: 'Friend', phone: '98765 43210' });
      const u2 = p2.body.data.updatedAt as string;
      expect(u2 > u1).toBe(true);
      expectStale(await call(a, 'put', '/patient/emergency-contact', { name: 'Stale Test' }, quoted(u1)), u2);
      expect((await call(a, 'get', '/patient/emergency-contact')).body.data).toMatchObject({ name: 'Ravi Test', relationship: 'Friend' });
      expect((await call(a, 'put', '/patient/emergency-contact', { name: 'Ravi Test', relationship: 'Cousin' }, quoted(u2))).status).toBe(200);
      const current = (await call(a, 'get', '/patient/emergency-contact')).body.data.updatedAt as string;
      expect((await call(a, 'delete', '/patient/emergency-contact')).status).toBe(204);
      expectStale(await call(a, 'put', '/patient/emergency-contact', { name: 'Brought Back' }, quoted(current)), null);
      expect((await call(a, 'get', '/patient/emergency-contact')).body).toEqual({ data: null });
      // With no header it is created as before.
      expect((await call(a, 'put', '/patient/emergency-contact', { name: 'Ravi Test' })).status).toBe(200);
    });

    it('PUT /patient/emergency-card/settings: settingsUpdatedAt is exposed and a stale header writes nothing', async () => {
      expect((await call(a, 'get', '/patient/emergency-card')).body.data.settingsUpdatedAt).toBeNull();
      const s1 = await call(a, 'put', '/patient/emergency-card/settings', { showGender: false });
      expect(s1.status, JSON.stringify(s1.body)).toBe(200);
      const u1 = s1.body.data.settingsUpdatedAt as string;
      expect(u1).toEqual(expect.any(String));
      await sleep(5);
      const s2 = await call(a, 'put', '/patient/emergency-card/settings', { includeNotSureConditions: true });
      const u2 = s2.body.data.settingsUpdatedAt as string;
      expect(u2 > u1).toBe(true);
      expectStale(await call(a, 'put', '/patient/emergency-card/settings', { showGender: true }, quoted(u1)), u2);
      const card = (await call(a, 'get', '/patient/emergency-card')).body.data;
      expect(card.settings).toMatchObject({ showGender: false, includeNotSureConditions: true });
      expect(card.settingsUpdatedAt).toBe(u2);
      expect((await call(a, 'put', '/patient/emergency-card/settings', { showGender: true }, quoted(u2))).status).toBe(200);
      expect((await call(a, 'put', '/patient/emergency-card/settings', { showGender: false })).status).toBe(200);
    });

    it('settingsUpdatedAt is not part of the review fingerprint: changing a choice, then reviewing, is the same as before', async () => {
      await call(a, 'put', '/patient/emergency-card/settings', { showGender: false });
      expect((await call(a, 'post', '/patient/emergency-card/reviewed', {})).body.data.review.needsReview).toBe(false);
    });
  });

  describe('PATCH /auth/account/profile (a phone session)', () => {
    const CONSENT = '2026-11-health-data-v1';
    it('exposes updatedAt on the account and the reply, and a stale header writes nothing', async () => {
      const clock = { now: new Date('2026-12-12T10:00:00.000Z') };
      const wa = new MemoryWhatsAppSender();
      const service = new PhoneAuthService({
        store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
        sender: wa,
        hmacSecret: env.OTP_HMAC_SECRET,
        jwtSecret: env.JWT_SECRET,
        dailyCap: 100000,
        clock: () => clock.now,
      });
      const phoneApp = createApp({ phoneAuthService: service, storageProvider: storage });
      const dev = { installId: crypto.randomUUID(), name: 'Test phone', platform: 'android' as const };
      const phone = '+919876520088';
      const r = await request(phoneApp).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.7.0.1').send({ phone, installId: dev.installId, termsVersion: '2026-11-terms-privacy-v1' });
      const v = await request(phoneApp).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(phone), device: dev });
      const token = { Authorization: `Bearer ${v.body.data.accessToken}` };
      clock.now = new Date(clock.now.getTime() + 200_000);
      expect((await request(phoneApp).put(`${API}/auth/account`).set(token).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: CONSENT })).status).toBe(200);
      const patch = (body: object, ifMatch?: string) => {
        let q = request(phoneApp).patch(`${API}/auth/account/profile`).set(token);
        if (ifMatch !== undefined) q = q.set('If-Match', ifMatch);
        return q.send(body);
      };
      const account = async () => (await request(phoneApp).get(`${API}/auth/account`).set(token)).body.data;
      const u0 = (await account()).updatedAt as string;
      expect(u0).toEqual(expect.any(String));
      await sleep(5);
      const e1 = await patch({ fullName: 'Asha Test Two' });
      expect(e1.status, JSON.stringify(e1.body)).toBe(200);
      const u1 = e1.body.data.updatedAt as string;
      expect(u1 > u0).toBe(true);
      expect((await account()).updatedAt).toBe(u1);
      expectStale(await patch({ fullName: 'Stale Test' }, quoted(u0)), u1);
      // Even a bad date of birth is answered as a stale view first, and nothing is saved.
      expectStale(await patch({ dateOfBirth: '2015-01-01' }, quoted(u0)), u1);
      expect((await account()).fullName).toBe('Asha Test Two');
      const fresh = await patch({ fullName: 'Asha Test Three' }, quoted(u1));
      expect(fresh.status).toBe(200);
      expect(fresh.body.data.fullName).toBe('Asha Test Three');
      // The under-18 rule still holds with a fresh header: 422 and nothing saved.
      const under = await patch({ dateOfBirth: '2015-01-01' }, quoted(fresh.body.data.updatedAt));
      expect(under.status).toBe(422);
      expect((await account()).fullName).toBe('Asha Test Three');
      expect((await patch({ fullName: 'No Header Test' })).status).toBe(200);
    });
  });
});

// ---------------------------------------------------------------------------------------------- D11: the gates

describe('Phase 10 T2 D11: X-App-Version (426) and maintenance (503)', () => {
  useDb();
  const status = (over: Partial<{ minVersion: string; latestVersion: string; maintenance: boolean; maintenanceMessage: string }> = {}) => ({
    minVersion: '1.2.0',
    latestVersion: '1.4.0',
    maintenance: false,
    ...over,
  });

  describe('UPGRADE_REQUIRED', () => {
    it.each(['1.1.9', '0.9.0', '1.1.99', '0.0.1'])('%s is below 1.2.0: 426 UPGRADE_REQUIRED on a patient route, with nothing else done', async (v) => {
      const a = await createPatient();
      const app = createApp({ appStatus: status() });
      const res = await request(app).get(`${API}/today`).set('Authorization', a.token).set('X-App-Version', v).set('X-App-Platform', 'android');
      expect(res.status).toBe(426);
      expect(res.body.error).toMatchObject({ code: 'UPGRADE_REQUIRED', details: { minVersion: '1.2.0' } });
    });

    it('it is refused before anything is written, on a write route too', async () => {
      const a = await createPatient();
      const app = createApp({ appStatus: status() });
      const res = await request(app).post(`${API}/courses`).set('Authorization', a.token).set('X-App-Version', '1.0.0').send({ kind: 'medicine', nameAsWritten: 'Testmed A', schedule: { times: ['08:00'] } });
      expect(res.status).toBe(426);
      expect(await sys(() => prisma().course.count())).toBe(0);
    });

    it('is also 426 on public auth routes, before the sign-in is even looked at', async () => {
      const app = createApp({ appStatus: status() });
      const res = await request(app).post(`${API}/auth/otp/request`).set('X-App-Version', '1.0.0').send({});
      expect(res.status).toBe(426);
    });

    it.each(['1.2.0', '1.2.1', '1.10.0', '2.0.0', '1.2.0-beta.1'])('%s is at or above the minimum: not refused', async (v) => {
      const a = await createPatient();
      const app = createApp({ appStatus: status() });
      const res = await request(app).get(`${API}/today`).set('Authorization', a.token).set('X-App-Version', v);
      expect(res.status).toBe(200);
    });

    it('a missing header is allowed (tests, scripts and older builds), and so is one that is not a version', async () => {
      const a = await createPatient();
      const app = createApp({ appStatus: status() });
      expect((await request(app).get(`${API}/today`).set('Authorization', a.token)).status).toBe(200);
      expect((await request(app).get(`${API}/today`).set('Authorization', a.token).set('X-App-Version', 'garbage')).status).toBe(200);
    });

    it('never on /app-status, /healthz or the webhooks', async () => {
      const app = createApp({ appStatus: status() });
      const old = { 'X-App-Version': '0.0.1' };
      const s = await request(app).get(`${API}/app-status`).set(old);
      expect(s.status).toBe(200);
      expect(s.body.data.minVersion).toBe('1.2.0');
      expect((await request(app).get('/healthz').set(old)).status).toBe(200);
      const hook = await request(app).get(`${API}/webhooks/whatsapp`).set(old);
      expect(hook.status).not.toBe(426);
      expect(hook.status).not.toBe(503);
    });

    it('with the default minimum 0.0.0 nothing is refused', async () => {
      const a = await createPatient();
      const res = await request(createApp()).get(`${API}/today`).set('Authorization', a.token).set('X-App-Version', '0.0.0');
      expect(res.status).toBe(200);
    });
  });

  describe('MAINTENANCE', () => {
    const on = status({ maintenance: true, maintenanceMessage: 'Back shortly.' });

    it('answers 503 MAINTENANCE with the message on every route under /api/v1 except /app-status', async () => {
      const a = await createPatient();
      const app = createApp({ appStatus: on });
      const hit = async (method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string) => request(app)[method](`${API}${url}`).set('Authorization', a.token);
      const routes: Array<['get' | 'post' | 'put' | 'patch' | 'delete', string]> = [
        ['get', '/today'],
        ['get', '/courses'],
        ['post', '/courses'],
        ['get', '/records'],
        ['get', '/patient/health-profile'],
        ['get', '/patient/emergency-card'],
        ['get', '/documents'],
        ['get', '/notifications'],
        ['get', '/account/pauses'],
        ['post', '/account/deactivate'],
        ['get', '/auth/account'],
        ['post', '/auth/otp/request'],
        ['post', '/auth/refresh'],
        ['get', '/no-such-route'],
        ['get', '/webhooks/whatsapp'],
      ];
      for (const [method, url] of routes) {
        const res = await hit(method, url);
        expect(res.status, `${method} ${url}`).toBe(503);
        expect(res.body.error, `${method} ${url}`).toEqual({ code: 'MAINTENANCE', message: 'Back shortly.' });
        expect(res.headers['cache-control']).toBe('no-store');
      }
      // Nothing was written by the refused write.
      expect(await sys(() => prisma().course.count())).toBe(0);
      expect(await sys(() => prisma().accountPause.count())).toBe(0);
    });

    it('/app-status still answers (it says maintenance is on), and so does /healthz', async () => {
      const app = createApp({ appStatus: on });
      const s = await request(app).get(`${API}/app-status`);
      expect(s.status).toBe(200);
      expect(s.body.data.maintenance).toEqual({ active: true, message: 'Back shortly.' });
      expect((await request(app).get('/healthz')).status).toBe(200);
    });

    it('with no message set, a plain default is used; with maintenance off nothing changes', async () => {
      const a = await createPatient();
      const noMessage = await request(createApp({ appStatus: status({ maintenance: true }) })).get(`${API}/today`).set('Authorization', a.token);
      expect(noMessage.status).toBe(503);
      expect(noMessage.body.error.code).toBe('MAINTENANCE');
      expect(noMessage.body.error.message).toEqual(expect.any(String));
      expect((await request(createApp({ appStatus: status() })).get(`${API}/today`).set('Authorization', a.token)).status).toBe(200);
    });

    it('maintenance wins over a version check, and a version check is not asked on /app-status', async () => {
      const app = createApp({ appStatus: on });
      const res = await request(app).get(`${API}/today`).set('X-App-Version', '0.0.1');
      expect(res.status).toBe(503);
      expect((await request(app).get(`${API}/app-status`).set('X-App-Version', '0.0.1')).status).toBe(200);
    });
  });
});

// ---------------------------------------------------------------------------------------------- Rule 9

describe('Phase 10 T2: validateProductionConfig() is intact and fails closed', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
    AUTH_PROVIDER: 'node-internal',
    JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
    EXTRACTION_MODE: 'inline',
    AI_EXTRACTION_PROVIDER: 'auto',
    AI_PROVIDER_APPROVED: false,
    WHATSAPP_SENDER: 'disabled',
    OTP_HMAC_SECRET: 'another-long-random-secret-for-keyed-hashes-32+',
    APP_MIN_VERSION: '1.0.0',
    APP_LATEST_VERSION: '1.2.0',
    APP_MAINTENANCE: false,
  } as any;
  const storage = { STORAGE_BUCKET: 'bucket-name' };

  it('accepts a sound production config', () => {
    expect(() => validateProductionConfig(base, storage)).not.toThrow();
  });

  it.each([
    ['mock auth', { AUTH_PROVIDER: 'mock' }, /AUTH_PROVIDER/],
    ['a short or placeholder JWT secret', { JWT_SECRET: 'dev-insecure-secret' }, /JWT_SECRET/],
    ['the development database credentials', { DATABASE_URL: 'postgresql://healthuser:healthpassword@db.internal:5432/x' }, /DATABASE_URL/],
    ['a local database host', { DATABASE_URL: 'postgresql://u:p@localhost:5432/x' }, /DATABASE_URL/],
    ['Gemini without approval', { AI_EXTRACTION_PROVIDER: 'gemini', AI_PROVIDER_APPROVED: false }, /AI_PROVIDER_APPROVED/],
    ['queue-backed extraction without queues', { EXTRACTION_MODE: 'sqs' }, /EXTRACTION_JOBS_QUEUE_URL/],
    ['the fake WhatsApp sender', { WHATSAPP_SENDER: 'memory' }, /WHATSAPP_SENDER/],
    ['a fixed sign-in code', { OTP_FIXED_CODE: '123456' }, /OTP_FIXED_CODE/],
  ])('refuses %s', (_label, change, message) => {
    expect(() => validateProductionConfig({ ...base, ...change }, storage)).toThrow(message);
  });

  it('still refuses missing storage and fake storage, and an insecure storage endpoint', () => {
    expect(() => validateProductionConfig(base, {})).toThrow(/STORAGE_BUCKET/);
    expect(() => validateProductionConfig(base, { STORAGE_PROVIDER: 'memory' })).toThrow(/STORAGE_PROVIDER/);
    expect(() => validateProductionConfig(base, { ...storage, STORAGE_ENDPOINT: 'http://localhost:9000' })).toThrow(/STORAGE_ENDPOINT/);
  });

  it('does not look at the app status settings: the gates are not part of it (D11)', () => {
    for (const change of [{ APP_MAINTENANCE: true }, { APP_MIN_VERSION: '9.9.9' }, { APP_MIN_VERSION: '', APP_LATEST_VERSION: '' }]) {
      expect(() => validateProductionConfig({ ...base, ...change }, storage)).not.toThrow();
    }
  });

  it('outside production it checks nothing, as before', () => {
    expect(() => validateProductionConfig({ ...base, NODE_ENV: 'test', AUTH_PROVIDER: 'mock' }, {})).not.toThrow();
  });

  it('the version settings keep their own startup checks: a minimum above the latest, or a blank, stops the API', async () => {
    const { envSchema } = await import('../src/config/env.js');
    expect(envSchema.safeParse({ APP_MIN_VERSION: '2.0.0', APP_LATEST_VERSION: '1.0.0' }).success).toBe(false);
    expect(envSchema.safeParse({ APP_MIN_VERSION: '', APP_LATEST_VERSION: '1.0.0' }).success).toBe(false);
    expect(envSchema.safeParse({ APP_MIN_VERSION: '1.0.0', APP_LATEST_VERSION: '1.0.0' }).success).toBe(true);
  });
});
