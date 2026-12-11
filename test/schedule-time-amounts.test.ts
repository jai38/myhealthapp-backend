/**
 * Plan v2 Phase 8 T5 (server): per-time amounts, "one medicine, several doses" (RX-MAT-13, D14).
 * An amount is the person's own words for one time of a schedule. It is never parsed, converted or invented (rule 13).
 * Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const KOLKATA = 'Asia/Kolkata';
const ist = (date: string, time: string) => zonedToInstant(date, time, KOLKATA);

describe('Plan v2 Phase 8 T5: per-time amounts (D14)', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let clock: Date;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    clock = ist('2026-12-11', '07:00');
    app = createApp({ now: () => clock });
  });

  const get = (url: string) => request(app).get(`${API}${url}`).set('Authorization', a.token);
  const post = (url: string, body: object = {}) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const put = (url: string, body: object) => request(app).put(`${API}${url}`).set('Authorization', a.token).send(body);

  const create = async (schedule: Record<string, unknown>, extra: Record<string, unknown> = { amountPerDose: '1 tablet' }) => {
    const res = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', ...extra, schedule });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const todayDoses = async () => {
    const t = (await get(`/today?timeZone=${KOLKATA}`)).body.data;
    return t.groups.flatMap((g: any) => g.doses) as any[];
  };

  it('round-trips amounts exactly as typed, with no conversion', async () => {
    const amounts = { '08:00': '½ tablet', '21:00': '1-2 tablets' };
    const c = await create({ times: ['08:00', '21:00'], amounts });
    expect(c.schedule.amounts).toEqual(amounts);
    expect(c.amountPerDose).toBe('1 tablet');
    const read = (await get(`/courses/${c.id}`)).body.data;
    expect(read.schedule.amounts).toEqual(amounts);
    expect(read.scheduleVersions[0].amounts).toEqual(amounts);
  });

  it('trims the typed text but never rewrites it; up to 100 characters', async () => {
    const c = await create({ times: ['08:00'], amounts: { '08:00': '  2.5 ml of syrup (half a spoon)  ' } });
    expect(c.schedule.amounts).toEqual({ '08:00': '2.5 ml of syrup (half a spoon)' });
    const long = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed B', schedule: { times: ['08:00'], amounts: { '08:00': 'x'.repeat(101) } } });
    expect(long.status).toBe(400);
    expect(long.body.error.fields.some((f: any) => f.path?.startsWith('schedule.amounts') || JSON.stringify(f).includes('amounts'))).toBe(true);
    const ok = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed B', schedule: { times: ['08:00'], amounts: { '08:00': 'x'.repeat(100) } } });
    expect(ok.status).toBe(201);
  });

  it('an amount for a time that is not in the schedule is a 400 at the field path', async () => {
    const res = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule: { times: ['08:00'], amounts: { '21:00': '1 tablet' } } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.fields)).toContain('amounts');
    expect(JSON.stringify(res.body.error.fields)).toContain('21:00');
  });

  it('amounts are not allowed with as-needed or every-few-hours', async () => {
    const needed = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule: { asNeeded: true, amounts: { '08:00': '1 tablet' } } });
    expect(needed.status).toBe(400);
    expect(JSON.stringify(needed.body.error.fields)).toContain('amounts');
    const hourly = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A', schedule: { everyHours: { hours: 6, from: '06:00', to: '24:00' }, amounts: { '06:00': '1 tablet' } } });
    expect(hourly.status).toBe(400);
    expect(JSON.stringify(hourly.body.error.fields)).toContain('amounts');
  });

  it("each dose carries the amount for its time; a time with none falls back to the course's amountPerDose", async () => {
    const c = await create({ times: ['08:00', '14:00', '21:00'], amounts: { '08:00': '1 tablet', '21:00': '½ tablet' } }, { amountPerDose: '1 tablet (as written)' });
    const doses = await todayDoses();
    expect(doses.map((d) => [d.scheduledTime, d.amount])).toEqual([['08:00', '1 tablet'], ['14:00', '1 tablet (as written)'], ['21:00', '½ tablet']]);
    const detail = (await get(`/courses/${c.id}?timeZone=${KOLKATA}`)).body.data;
    expect(detail.todaysDoses.map((d: any) => d.amount)).toEqual(['1 tablet', '1 tablet (as written)', '½ tablet']);
  });

  it('regression: nothing is invented when no amount is given (null stays null, no amounts)', async () => {
    const c = await create({ times: ['08:00', '21:00'] }, {});
    expect(c.amountPerDose).toBeNull();
    expect(c.schedule.amounts).toEqual({});
    const doses = await todayDoses();
    expect(doses).toHaveLength(2);
    for (const d of doses) {
      expect(d.amount).toBeNull();
      expect(d.amountPerDose).toBeNull();
    }
    // The stored column is a database NULL, not an empty object.
    const row = await sys(() => getPrismaClient().scheduleVersion.findFirst({ where: { courseId: c.id } }));
    expect(row?.timeAmounts).toBeNull();
    // An all-blank amount is "not given", not an amount.
    const blank = await create({ times: ['08:00'], amounts: { '08:00': '   ' } }, {});
    expect(blank.schedule.amounts).toEqual({});
  });

  it('a schedule edit replaces the amounts as sent; pause, resume and extend keep them', async () => {
    const c = await create({ times: ['08:00', '21:00'], amounts: { '08:00': '1 tablet', '21:00': '½ tablet' }, endDate: '2026-12-20' });
    const paused = await post(`/courses/${c.id}/pause`, {});
    expect(paused.status).toBe(200);
    clock = ist('2026-12-12', '07:00');
    const resumed = await post(`/courses/${c.id}/resume`);
    expect(resumed.body.data.schedule.amounts).toEqual({ '08:00': '1 tablet', '21:00': '½ tablet' });
    const extended = await post(`/courses/${c.id}/extend`, { endDate: '2026-12-31' });
    expect(extended.status, JSON.stringify(extended.body)).toBe(200);
    expect(extended.body.data.schedule.amounts).toEqual({ '08:00': '1 tablet', '21:00': '½ tablet' });
    // An edit replaces them as sent: leaving them out clears them (no amount is carried over silently).
    const kept = await put(`/courses/${c.id}/schedule`, { times: ['08:00', '21:00'], amounts: { '21:00': '1 tablet' } });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.data.schedule.amounts).toEqual({ '21:00': '1 tablet' });
    const cleared = await put(`/courses/${c.id}/schedule`, { times: ['08:00', '21:00'] });
    expect(cleared.body.data.schedule.amounts).toEqual({});
    // Earlier versions keep what they had.
    const versions = (await get(`/courses/${c.id}`)).body.data.scheduleVersions;
    expect(versions[0].amounts).toEqual({ '08:00': '1 tablet', '21:00': '½ tablet' });
    // An edit to a key outside the new times is a 400 at the path.
    const bad = await put(`/courses/${c.id}/schedule`, { times: ['09:00'], amounts: { '08:00': '1 tablet' } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body.error.fields)).toContain('08:00');
  });

  it('a past dose keeps the amount its own schedule version had', async () => {
    const c = await create({ times: ['08:00'], amounts: { '08:00': '2 tablets' } });
    clock = ist('2026-12-12', '07:00');
    await put(`/courses/${c.id}/schedule`, { times: ['08:00'], amounts: { '08:00': '1 tablet' } });
    clock = ist('2026-12-12', '09:00');
    const doses = await todayDoses();
    expect(doses[0].amount).toBe('1 tablet');
    const old = (await get(`/courses/${c.id}`)).body.data.scheduleVersions;
    expect(old.map((v: any) => v.amounts['08:00'])).toEqual(['2 tablets', '1 tablet']);
  });

  it('new-course accepts amounts', async () => {
    const c = await create({ times: ['08:00'], amounts: { '08:00': '1 tablet' } });
    expect((await post(`/courses/${c.id}/stop`, {})).status).toBe(200);
    const res = await post(`/courses/${c.id}/new-course`, { schedule: { times: ['08:00', '21:00'], amounts: { '21:00': '½ tablet' } } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.schedule.amounts).toEqual({ '21:00': '½ tablet' });
  });

  it('notifications never carry an amount', async () => {
    await create({ times: ['08:00'], amounts: { '08:00': '½ tablet' }, remindersOn: true });
    const feed = JSON.stringify((await get('/notifications')).body);
    expect(feed).not.toContain('½ tablet');
  });

  describe('reconcile confirm', () => {
    async function seedLine(name: string) {
      const recordId = crypto.randomUUID();
      const readingId = crypto.randomUUID();
      await sys(async () => {
        const p = getPrismaClient();
        await p.healthRecord.create({ data: { id: recordId, patientProfileId: a.patientProfileId, documentType: 'prescription', typeConfirmedAt: new Date(), savedAt: new Date(), documentDate: new Date('2026-12-01T00:00:00Z') } });
        await p.recordReading.create({ data: { id: readingId, recordId, patientProfileId: a.patientProfileId, requestedByUserId: a.userId, status: 'read', extractedType: 'prescription', contentRead: true, completedAt: new Date() } });
        const fields: Record<string, string> = { medicineName: name, strength: '500 mg', form: 'tablet', amount: '1 tablet', frequency: 'twice a day', route: 'oral' };
        await p.recordReadingItem.create({
          data: {
            id: crypto.randomUUID(), readingId, recordId, patientProfileId: a.patientProfileId, groupKey: 'medicines', kind: 'medicine', position: 0, sourcePage: 1, state: 'confirmed',
            fields: {
              create: Object.entries(fields).map(([key, value], i) => ({
                recordId, patientProfileId: a.patientProfileId, key, position: i, asWritten: value, readValue: value, userValue: null, source: 'read', unclear: false,
              })),
            },
          },
        });
      });
      return recordId;
    }

    it('track stores the typed amounts on the new course; a bad key is rejected and nothing is created', async () => {
      const recordId = await seedLine('Testmed A');
      const data = (await get(`/records/${recordId}/reconcile`)).body.data;
      const line = data.medicines[0];
      const mk = (schedule: object) => ({ idempotencyKey: crypto.randomUUID(), decisions: [{ lineId: line.lineId, decision: 'track', basis: line.basis, currentUse: 'yes', schedule }] });
      const bad = await post(`/records/${recordId}/reconcile/confirm`, mk({ times: ['09:00'], amounts: { '21:00': '½ tablet' } }));
      expect(bad.status).toBe(400);
      const res = await post(`/records/${recordId}/reconcile/confirm`, mk({ times: ['09:00', '21:00'], amounts: { '09:00': '1 tablet', '21:00': '½ tablet' } }));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const r = res.body.data.results[0];
      expect(r.status).toBe('applied');
      const course = (await get(`/courses/${r.courseId}`)).body.data;
      expect(course.schedule.amounts).toEqual({ '09:00': '1 tablet', '21:00': '½ tablet' });
    });
  });
});
