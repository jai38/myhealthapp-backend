import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { getBasePrismaClient, getPrismaClient } from '../src/modules/persistence/database.js';
import { asPatient, sys, useDb, type TestPatient } from './support/db.js';
import { buildWorld, type World } from './invariants/helpers.js';
import { rangeFlags, weightChanged } from '../src/modules/measurements/typo-ranges.js';
import { typedNumber } from '../src/modules/measurements/types.js';
import { foldTestName } from '../src/modules/measurements/lab.js';

// Plan v2 Phase 9 T2: readings, the lab results view, units, profile history and implants (HM-01, PR-03).
// Synthetic data only ("Asha Test", "Testmed ...").

const API = '/api/v1';
useDb();

interface ItemSpec {
  group: string;
  kind: string;
  state?: string;
  section?: string;
  fields: Record<string, string>;
  /** Fields typed by the person instead of read. */
  edited?: Record<string, string>;
}
interface RecordSpec {
  type: string;
  date?: string | null;
  items: ItemSpec[];
  saved?: boolean;
  deleted?: boolean;
  restricted?: boolean;
  superseded?: boolean;
  title?: string | null;
}

/** A saved record with a finished reading, written straight to the database. */
async function makeRecord(p: TestPatient, spec: RecordSpec): Promise<{ recordId: string; itemIds: string[] }> {
  return sys(async () => {
    const prisma = getPrismaClient();
    const rec = await prisma.healthRecord.create({
      data: {
        patientProfileId: p.patientProfileId,
        title: spec.title ?? null,
        documentType: spec.type,
        typeConfirmedAt: new Date(),
        savedAt: spec.saved === false ? null : new Date(),
        documentDate: spec.date ? new Date(`${spec.date}T00:00:00Z`) : null,
        isRestricted: spec.restricted ?? false,
        deletedAt: spec.deleted ? new Date() : null,
      },
    });
    const reading = await prisma.recordReading.create({
      data: { recordId: rec.id, patientProfileId: p.patientProfileId, requestedByUserId: p.userId, status: 'read', extractedType: spec.type, supersededAt: spec.superseded ? new Date() : null },
    });
    const itemIds: string[] = [];
    let pos = 0;
    for (const it of spec.items) {
      const item = await prisma.recordReadingItem.create({
        data: { readingId: reading.id, recordId: rec.id, patientProfileId: p.patientProfileId, groupKey: it.group, kind: it.kind, position: pos++, section: it.section ?? null, state: it.state ?? 'confirmed' },
      });
      for (const [key, value] of Object.entries(it.fields)) {
        const edited = it.edited?.[key];
        await prisma.recordReadingField.create({
          data: { itemId: item.id, recordId: rec.id, patientProfileId: p.patientProfileId, key, readValue: value, userValue: edited ?? null, source: edited !== undefined ? 'edited' : 'read' },
        });
      }
      itemIds.push(item.id);
    }
    return { recordId: rec.id, itemIds };
  });
}

const labItem = (testName: string, result: string, over: Partial<ItemSpec> & { fields?: Record<string, string> } = {}): ItemSpec => ({
  group: 'results',
  kind: 'result',
  section: 'Glycosylated Haemoglobin (HbA1c)',
  ...over,
  fields: { testName, result, unit: '%', referenceRange: '4.0 - 5.6', flag: 'H', ...over.fields },
});
const detailsItem = (fields: Record<string, string>): ItemSpec => ({ group: 'details', kind: 'details', fields });
const vitalItem = (name: string, value: string, unit: string, state = 'confirmed'): ItemSpec => ({ group: 'vitals', kind: 'vital', state, fields: { name, value, unit } });

let w: World;
beforeEach(async () => {
  w = await buildWorld();
});

const get = (p: TestPatient, url: string) => request(w.app).get(`${API}${url}`).set('Authorization', p.token);
const post = (p: TestPatient, url: string, body: unknown = {}) => request(w.app).post(`${API}${url}`).set('Authorization', p.token).send(body as object);
const put = (p: TestPatient, url: string, body: unknown = {}) => request(w.app).put(`${API}${url}`).set('Authorization', p.token).send(body as object);
const patch = (p: TestPatient, url: string, body: unknown) => request(w.app).patch(`${API}${url}`).set('Authorization', p.token).send(body as object);
const del = (p: TestPatient, url: string, body: unknown = {}) => request(w.app).delete(`${API}${url}`).set('Authorization', p.token).send(body as object);

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const addReading = async (p: TestPatient, body: Record<string, unknown>) => {
  const r = await post(p, '/measurements', body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as Record<string, any>;
};
const bp = (over: Record<string, unknown> = {}) => ({ type: 'BLOOD_PRESSURE', systolic: '128', diastolic: '82', unit: 'mmHg', takenAt: ago(5 * MIN), ...over });
const weight = (value: string, over: Record<string, unknown> = {}) => ({ type: 'WEIGHT', value, unit: 'kg', takenAt: ago(5 * MIN), ...over });
const JUDGING = /\b(high|low|normal|abnormal|danger|healthy)\b/i;

describe('rules', () => {
  it('typed numbers are plain positive numbers kept as text', () => {
    expect(typedNumber('72.40')).toBe('72.40');
    expect(typedNumber(72.4)).toBe('72.4');
    expect(typedNumber(' 128 ')).toBe('128');
    for (const bad of ['', 'abc', '-5', '0', '1e3', '12,5', '1.2345', '1234567', NaN, null, undefined, {}]) expect(typedNumber(bad as never), String(bad)).toBeNull();
  });

  it('the typo ranges are the HM-01 section 6 ones and flag nothing for an unknown unit', () => {
    const f = (type: any, unit: string, v: Partial<Record<'value' | 'systolic' | 'diastolic' | 'pulse', number>>) =>
      rangeFlags({ type, unit, value: v.value ?? null, systolic: v.systolic ?? null, diastolic: v.diastolic ?? null, pulse: v.pulse ?? null });
    expect(f('BLOOD_PRESSURE', 'mmHg', { systolic: 1280, diastolic: 82 })).toEqual([{ code: 'UNUSUAL_VALUE', field: 'systolic' }]);
    expect(f('BLOOD_PRESSURE', 'mmHg', { systolic: 50, diastolic: 30 })).toEqual([]);
    expect(f('BLOOD_PRESSURE', 'mmHg', { systolic: 80, diastolic: 120 })).toEqual([{ code: 'CHECK_ORDER' }]);
    expect(f('BLOOD_SUGAR', 'mg/dL', { value: 19 })).toHaveLength(1);
    expect(f('BLOOD_SUGAR', 'mmol/L', { value: 33 })).toEqual([]);
    expect(f('BLOOD_SUGAR', 'mmol/L', { value: 34 })).toHaveLength(1);
    expect(f('TEMPERATURE', '°F', { value: 112 })).toHaveLength(1);
    expect(f('TEMPERATURE', '°C', { value: 37 })).toEqual([]);
    expect(f('PULSE', 'beats/min', { value: 24 })).toHaveLength(1);
    expect(f('SPO2', '%', { value: 101 })).toHaveLength(1);
    expect(f('WEIGHT', 'lb', { value: 661 })).toHaveLength(1);
    expect(f('WEIGHT', 'stone', { value: 9999 })).toEqual([]);
    expect(weightChanged(72, 86.4)).toBe(false);
    expect(weightChanged(72, 86.5)).toBe(true);
    expect(weightChanged(72, 57.5)).toBe(true);
    expect(foldTestName('  Glycated   HAEMOGLOBIN ')).toBe('glycated haemoglobin');
  });
});

describe('readings: create, read, edit, delete (HM-01, D9)', () => {
  it('stores the value and unit exactly as typed and never converts (AT-HM-01, AT-HM-02, D21)', async () => {
    const sugar = await addReading(w.A, { type: 'BLOOD_SUGAR', value: '7.10', unit: 'mmol/L', context: 'FASTING', takenAt: ago(2 * MIN) });
    expect(sugar).toMatchObject({ type: 'BLOOD_SUGAR', value: '7.10', unit: 'mmol/L', context: 'FASTING', source: 'USER', canEdit: true, timeKnown: true });
    expect(sugar.chart.value).toBe(7.1);
    const row = (await sys(() => getPrismaClient().measurement.findUnique({ where: { id: sugar.id } })))!;
    expect([row.valueText, row.unit]).toEqual(['7.10', 'mmol/L']);
    const b = await addReading(w.A, bp({ pulse: '76', context: 'SITTING', notes: 'after tea' }));
    expect(b).toMatchObject({ value: '128/82', systolic: '128', diastolic: '82', pulse: '76', unit: 'mmHg', context: 'SITTING', notes: 'after tea', chart: { value: 128, diastolic: 82 } });
    const typedNumberAsJson = await addReading(w.A, weight('72.4', { value: 72.4 }));
    expect(typedNumberAsJson.value).toBe('72.4');
    expect((await get(w.A, `/measurements/${b.id}`)).body.data).toEqual(b);
  });

  it('refuses a future time, unknown keys (including patientProfileId), wrong units and per-type mistakes with 400 and creates nothing', async () => {
    const bad: Array<[Record<string, unknown>, string]> = [
      [weight('70', { takenAt: new Date(Date.now() + 3600_000).toISOString() }), 'takenAt'],
      [weight('70', { patientProfileId: w.B.patientProfileId }), ''],
      [weight('70', { foo: 1 }), ''],
      [weight('70', { unit: 'stone' }), 'unit'],
      [weight('abc'), 'value'],
      [weight('0'), 'value'],
      [weight('70', { systolic: '120' }), 'systolic'],
      [bp({ systolic: undefined }), 'systolic'],
      [bp({ value: '128' }), 'value'],
      [bp({ unit: 'kPa' }), 'unit'],
      [{ type: 'BLOOD_SUGAR', value: '90', unit: 'mg/dL', context: 'SITTING' }, 'context'],
      [{ type: 'WEIGHT', value: '70', unit: 'kg', context: 'FASTING' }, 'context'],
      [{ type: 'OTHER', value: '4', unit: 'x' }, 'otherName'],
      [{ type: 'NOPE', value: '4', unit: 'x' }, 'type'],
      [weight('70', { takenAt: 'yesterday' }), 'takenAt'],
      [{ type: 'WEIGHT', value: '70' }, 'unit'],
    ];
    for (const [body, field] of bad) {
      const r = await post(w.A, '/measurements', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
      if (field) expect(r.body.error.fields.map((f: any) => f.path)).toContain(field);
    }
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(0);
    // A client-supplied patient id is also refused on the other bodies.
    expect((await patch(w.A, `/measurements/${(await addReading(w.A, weight('70'))).id}`, { patientProfileId: w.B.patientProfileId })).status).toBe(400);
    expect((await post(w.A, '/measurements/from-record', { itemId: crypto.randomUUID(), patientProfileId: w.B.patientProfileId, ...weight('70') })).status).toBe(400);
    expect((await put(w.A, '/patient/units', { weight: 'kg', patientProfileId: w.B.patientProfileId })).status).toBe(400);
  });

  it('supports Other readings as typed, with no unit vocabulary', async () => {
    const o = await addReading(w.A, { type: 'OTHER', otherName: 'Testmed peak flow', value: '410 L/min', unit: 'L/min', takenAt: ago(MIN) });
    expect(o).toMatchObject({ type: 'OTHER', otherName: 'Testmed peak flow', value: '410 L/min', unit: 'L/min' });
    expect(o.chart.value).toBeNull();
  });

  it('the unusual-value check returns flags, never a judgement, and Save Anyway saves (AT-HM-03, AT-HM-08)', async () => {
    const r = await post(w.A, '/measurements', bp({ systolic: '1280' }));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CHECK_THIS_NUMBER');
    expect(r.body.error.details.flags).toEqual([{ code: 'UNUSUAL_VALUE', field: 'systolic' }]);
    expect(JSON.stringify(r.body)).not.toMatch(JUDGING);
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(0);
    const saved = await addReading(w.A, bp({ systolic: '1280', saveAnyway: true }));
    expect(saved.value).toBe('1280/82');
    expect(JSON.stringify(saved)).not.toMatch(JUDGING);
    const order = await post(w.A, '/measurements', bp({ systolic: '90', diastolic: '110', takenAt: ago(9 * MIN) }));
    expect(order.body.error.details.flags).toEqual([{ code: 'CHECK_ORDER' }]);
    const pulse = await post(w.A, '/measurements', bp({ pulse: '300', takenAt: ago(8 * MIN) }));
    expect(pulse.body.error.details.flags).toEqual([{ code: 'UNUSUAL_VALUE', field: 'pulse' }]);
  });

  it('the weight check compares with the last reading in the same unit, more than 20 percent, and skips other units', async () => {
    await addReading(w.A, weight('72', { takenAt: ago(3 * DAY) }));
    const far = await post(w.A, '/measurements', weight('90', { takenAt: ago(2 * DAY) }));
    expect(far.status).toBe(409);
    expect(far.body.error.details.flags[0]).toMatchObject({ code: 'WEIGHT_CHANGE', previous: { value: '72', unit: 'kg' } });
    expect((await post(w.A, '/measurements', weight('86.4', { takenAt: ago(2 * DAY) }))).status).toBe(201);
    // Another unit is never compared (nothing is converted): the fixed unit keeps lb out unless it is changed first.
    expect((await put(w.A, '/patient/units', { weight: 'lb' })).status).toBe(200);
    expect((await post(w.A, '/measurements', weight('300', { unit: 'lb', takenAt: ago(DAY) }))).status).toBe(201);
  });

  it('the duplicate check: same type, value and unit in the same minute (HM-01 section 7)', async () => {
    const at = new Date(Math.floor((Date.now() - 20 * MIN) / MIN) * MIN);
    const first = await addReading(w.A, bp({ takenAt: new Date(at.getTime() + 5_000).toISOString() }));
    const dup = await post(w.A, '/measurements', bp({ takenAt: new Date(at.getTime() + 40_000).toISOString() }));
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'ALREADY_ADDED', details: { measurementId: first.id } });
    expect((await post(w.A, '/measurements', bp({ takenAt: new Date(at.getTime() + 61_000).toISOString() }))).status).toBe(201);
    expect((await post(w.A, '/measurements', bp({ diastolic: '83', takenAt: new Date(at.getTime() + 40_000).toISOString() }))).status).toBe(201);
    expect((await post(w.A, '/measurements', bp({ takenAt: new Date(at.getTime() + 40_000).toISOString(), addAnyway: true }))).status).toBe(201);
    // Another patient's identical reading is never a duplicate.
    expect((await post(w.B, '/measurements', bp({ takenAt: new Date(at.getTime() + 40_000).toISOString() }))).status).toBe(201);
  });

  it('edits and deletes only the person own readings; a unit fix converts nothing (HM-01 12.2, 12.7)', async () => {
    const r = await addReading(w.A, weight('72.4', { unit: 'kg' }));
    // "Saved as lb by mistake": the number stays, the label is corrected.
    const lb = await sys(() => getPrismaClient().measurement.update({ where: { id: r.id }, data: { unit: 'lb' } }));
    expect(lb.unit).toBe('lb');
    const fixed = await patch(w.A, `/measurements/${r.id}`, { unit: 'kg' });
    expect(fixed.status).toBe(200);
    expect(fixed.body.data).toMatchObject({ value: '72.4', unit: 'kg' });
    const edited = await patch(w.A, `/measurements/${r.id}`, { value: '73.0', notes: 'morning', takenAt: ago(2 * MIN) });
    expect(edited.body.data).toMatchObject({ value: '73.0', notes: 'morning' });
    expect((await patch(w.A, `/measurements/${r.id}`, {})).status).toBe(400);
    expect((await patch(w.A, `/measurements/${r.id}`, { type: 'PULSE' })).status).toBe(400);
    expect((await patch(w.A, `/measurements/${r.id}`, { takenAt: new Date(Date.now() + 3600_000).toISOString() })).status).toBe(400);
    expect((await patch(w.A, `/measurements/${r.id}`, { value: '700' })).status).toBe(409);
    expect((await patch(w.A, `/measurements/${r.id}`, { value: '700', saveAnyway: true })).status).toBe(200);
    expect((await del(w.A, `/measurements/${r.id}`)).status).toBe(204);
    expect((await get(w.A, `/measurements/${r.id}`)).status).toBe(404);
    expect((await del(w.A, `/measurements/${r.id}`)).status).toBe(404);
    const row = (await sys(() => getPrismaClient().measurement.findUnique({ where: { id: r.id } })))!;
    expect(row.deletedAt).not.toBeNull();
    expect((await get(w.A, '/measurements')).body.data.types).toEqual([]);
  });

  it('"Use kg from now on?" sets the fixed unit when a unit is fixed on edit', async () => {
    const r = await addReading(w.A, { type: 'BLOOD_SUGAR', value: '100', unit: 'mg/dL', takenAt: ago(MIN) });
    expect((await get(w.A, '/patient/units')).body.data.bloodSugar).toBe('mg/dL');
    const f = await patch(w.A, `/measurements/${r.id}`, { unit: 'mmol/L', useUnitFromNowOn: true, saveAnyway: true });
    expect(f.status).toBe(200);
    expect((await get(w.A, '/patient/units')).body.data.bloodSugar).toBe('mmol/L');
  });
});

describe('units (H4, HM-01 11.3): fixed by the first reading, changed only on the Units screen', () => {
  it('the first reading sets the unit, a different unit is then refused, PUT changes it for new readings only', async () => {
    expect((await get(w.A, '/patient/units')).body.data).toEqual({ weight: null, bloodSugar: null, temperature: null });
    const old = await addReading(w.A, weight('72.4', { takenAt: ago(DAY) }));
    expect((await get(w.A, '/patient/units')).body.data.weight).toBe('kg');
    const refused = await post(w.A, '/measurements', weight('150', { unit: 'lb' }));
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields[0].path).toBe('unit');
    expect((await put(w.A, '/patient/units', {})).status).toBe(400);
    expect((await put(w.A, '/patient/units', { weight: 'stone' })).status).toBe(400);
    const changed = await put(w.A, '/patient/units', { weight: 'lb', temperature: '°C' });
    expect(changed.body.data).toEqual({ weight: 'lb', bloodSugar: null, temperature: '°C' });
    await addReading(w.A, weight('150', { unit: 'lb' }));
    // Past readings stay as entered: nothing was converted.
    expect((await get(w.A, `/measurements/${old.id}`)).body.data).toMatchObject({ value: '72.4', unit: 'kg' });
    const hist = (await get(w.A, '/measurements/history?type=WEIGHT&range=ALL')).body.data;
    expect(hist.units).toEqual(expect.arrayContaining([{ unit: 'kg', count: 1 }, { unit: 'lb', count: 1 }]));
    // Blood pressure, pulse and SpO2 have one unit each and no setting.
    expect((await put(w.A, '/patient/units', { bloodPressure: 'mmHg' })).status).toBe(400);
  });

  it('writes UNITS_UPDATED with the patient id only, and only when something changed', async () => {
    await put(w.A, '/patient/units', { weight: 'lb' });
    await put(w.A, '/patient/units', { weight: 'lb' });
    const rows = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: w.A.userId } }));
    expect(rows.map((r) => [r.action, r.resourceType, r.resourceId])).toEqual([['UNITS_UPDATED', 'HEALTH_PROFILE', w.A.patientProfileId]]);
  });
});

describe('summary by type and history by type and range (H1, H2)', () => {
  it('lists only types with data, in the approved order, with the latest reading and a count', async () => {
    expect((await get(w.A, '/measurements')).body.data.types).toEqual([]);
    await addReading(w.A, weight('72', { takenAt: ago(3 * DAY) }));
    await addReading(w.A, weight('72.5', { takenAt: ago(DAY) }));
    await addReading(w.A, bp({ pulse: '70', takenAt: ago(2 * DAY) }));
    await addReading(w.A, { type: 'SPO2', value: '98', unit: '%', takenAt: ago(DAY) });
    const s = (await get(w.A, '/measurements')).body.data;
    expect(s.types.map((t: any) => [t.type, t.count, t.latest.value])).toEqual([
      ['BLOOD_PRESSURE', 1, '128/82'],
      ['WEIGHT', 2, '72.5'],
      ['PULSE', 1, '70'],
      ['SPO2', 1, '98'],
    ]);
    expect((await get(w.A, '/measurements?x=1')).status).toBe(400);
    expect((await get(w.B, '/measurements')).body.data.types).toEqual([]);
  });

  it('the pulse typed with a blood pressure is saved once and also shows in Pulse history, "From BP reading" (11.4)', async () => {
    const b = await addReading(w.A, bp({ pulse: '76' }));
    await addReading(w.A, { type: 'PULSE', value: '64', unit: 'beats/min', takenAt: ago(DAY) });
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(2);
    const h = (await get(w.A, '/measurements/history?type=PULSE&range=ALL')).body.data;
    expect(h.count).toBe(2);
    expect(h.readings[0]).toMatchObject({ id: b.id, type: 'PULSE', value: '76', unit: 'beats/min', fromBloodPressure: true, canEdit: false });
    expect(h.readings[1]).toMatchObject({ type: 'PULSE', value: '64', fromBloodPressure: false });
    expect(h.units).toEqual([{ unit: 'beats/min', count: 2 }]);
    // Deleting the blood pressure reading removes its pulse from the history too.
    await del(w.A, `/measurements/${b.id}`);
    expect((await get(w.A, '/measurements/history?type=PULSE&range=ALL')).body.data.count).toBe(1);
  });

  it('filters by range, context and unit, pages newest first, and names the units present', async () => {
    for (const [d, v] of [[2, '70'], [40, '71'], [200, '72'], [400, '73']] as const) await addReading(w.A, weight(v, { takenAt: ago(d * DAY) }));
    const range = async (r: string) => (await get(w.A, `/measurements/history?type=WEIGHT&range=${r}`)).body.data;
    expect((await range('1M')).readings.map((x: any) => x.value)).toEqual(['70']);
    expect((await range('3M')).readings.map((x: any) => x.value)).toEqual(['70', '71']);
    expect((await range('1Y')).readings.map((x: any) => x.value)).toEqual(['70', '71', '72']);
    const all = await range('ALL');
    expect(all.readings.map((x: any) => x.value)).toEqual(['70', '71', '72', '73']);
    expect(all.latest.value).toBe('70');
    expect((await get(w.A, '/measurements/history?type=WEIGHT')).body.data.range).toBe('3M');
    const p1 = (await get(w.A, '/measurements/history?type=WEIGHT&range=ALL&limit=3')).body.data;
    expect(p1.readings.map((x: any) => x.value)).toEqual(['70', '71', '72']);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await get(w.A, `/measurements/history?type=WEIGHT&range=ALL&limit=3&cursor=${p1.nextCursor}`)).body.data;
    expect(p2.readings.map((x: any) => x.value)).toEqual(['73']);
    expect(p2.nextCursor).toBeNull();
    await addReading(w.A, { type: 'BLOOD_SUGAR', value: '95', unit: 'mg/dL', context: 'FASTING', takenAt: ago(DAY) });
    await addReading(w.A, { type: 'BLOOD_SUGAR', value: '140', unit: 'mg/dL', context: 'AFTER_MEAL', takenAt: ago(2 * DAY) });
    const fasting = (await get(w.A, '/measurements/history?type=BLOOD_SUGAR&range=1M&context=FASTING')).body.data;
    expect(fasting.readings.map((x: any) => x.value)).toEqual(['95']);
    expect((await get(w.A, '/measurements/history?type=NOPE')).status).toBe(400);
    expect((await get(w.A, '/measurements/history')).status).toBe(400);
    expect((await get(w.A, '/measurements/history?type=WEIGHT&cursor=@@@')).status).toBe(400);
    expect((await get(w.A, '/measurements/history?type=WEIGHT&other=1')).status).toBe(400);
    expect((await get(w.B, '/measurements/history?type=WEIGHT&range=ALL')).body.data.readings).toEqual([]);
  });
});

describe('POST /measurements/from-record: only checked vitals (D11, AT-HM-06)', () => {
  const consult = (over: Partial<RecordSpec> = {}, vitals: ItemSpec[] = [vitalItem('BP', '130/80', 'mmHg')]): RecordSpec => ({
    type: 'consultation',
    date: '2026-11-20',
    items: [detailsItem({ doctorName: 'Dr. Meera Testiyer', visitDate: '2026-11-20' }), ...vitals],
    ...over,
  });

  it('adds a checked vital as recorded by the record doctor, at the visit date, on the person tap only', async () => {
    const rec = await makeRecord(w.A, consult());
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(0);
    expect((await get(w.A, '/measurements')).body.data.types).toEqual([]);
    const r = await post(w.A, '/measurements/from-record', { itemId: rec.itemIds[1], type: 'BLOOD_PRESSURE', systolic: '130', diastolic: '80', unit: 'mmHg' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      type: 'BLOOD_PRESSURE', value: '130/80', unit: 'mmHg', source: 'DOCTOR_NOTE', recordedBy: 'Dr. Meera Testiyer',
      takenAt: '2026-11-20T12:00:00.000Z', timeKnown: false, sourceRecordId: rec.recordId, sourceItemId: rec.itemIds[1], canEdit: false,
    });
    // It is the person's reading now, shown in history; it is corrected on its record, not here.
    expect((await get(w.A, '/measurements')).body.data.types[0].latest.source).toBe('DOCTOR_NOTE');
    expect((await patch(w.A, `/measurements/${r.body.data.id}`, { notes: 'x' })).status).toBe(409);
    expect((await del(w.A, `/measurements/${r.body.data.id}`)).status).toBe(409);
    // Adding the same vital twice is refused unless the person insists.
    const again = await post(w.A, '/measurements/from-record', { itemId: rec.itemIds[1], type: 'BLOOD_PRESSURE', systolic: '130', diastolic: '80', unit: 'mmHg' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'ALREADY_ADDED', details: { measurementId: r.body.data.id } });
    // The type is the person's pick: a vital called "Pulse" is not mapped for them, and its own unit wording is kept.
    const pulse = await makeRecord(w.A, consult({}, [vitalItem('Pulse', '78', 'bpm')]));
    const p = await post(w.A, '/measurements/from-record', { itemId: pulse.itemIds[1], type: 'PULSE', value: '78', unit: 'bpm' });
    expect(p.status).toBe(201);
    expect(p.body.data).toMatchObject({ type: 'PULSE', value: '78', unit: 'bpm' });
  });

  it('refuses with 404 an unchecked or unable vital, a non-vital item, and a record that is not saved, deleted, restricted or a visit note', async () => {
    const base = { type: 'WEIGHT', value: '70', unit: 'kg' };
    const unchecked = await makeRecord(w.A, consult({}, [vitalItem('Weight', '70 kg', 'kg', 'needs_check'), vitalItem('Weight', '70', 'kg', 'unable_to_verify'), vitalItem('Weight', '70', 'kg', 'removed')]));
    for (const id of unchecked.itemIds.slice(1)) expect((await post(w.A, '/measurements/from-record', { itemId: id, ...base })).status, id).toBe(404);
    // The details card and a diagnosis are checked but not vitals.
    expect((await post(w.A, '/measurements/from-record', { itemId: unchecked.itemIds[0], ...base })).status).toBe(404);
    const other = await makeRecord(w.A, consult({}, [{ group: 'diagnosis', kind: 'diagnosis', fields: { text: 'Testmed diagnosis' } }]));
    expect((await post(w.A, '/measurements/from-record', { itemId: other.itemIds[1], ...base })).status).toBe(404);
    for (const spec of [{ saved: false }, { deleted: true }, { restricted: true }, { superseded: true }, { type: 'hospitalization' }]) {
      const rec = await makeRecord(w.A, consult(spec as Partial<RecordSpec>));
      expect((await post(w.A, '/measurements/from-record', { itemId: rec.itemIds[1], ...base })).status, JSON.stringify(spec)).toBe(404);
    }
    expect((await post(w.A, '/measurements/from-record', { itemId: 'not-a-uuid', ...base })).status).toBe(404);
    expect((await post(w.A, '/measurements/from-record', { itemId: crypto.randomUUID(), ...base })).status).toBe(404);
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(0);
  });

  it("another patient's vital is 404 for B, and B creates nothing (rule 4)", async () => {
    const rec = await makeRecord(w.A, consult());
    const r = await post(w.B, '/measurements/from-record', { itemId: rec.itemIds[1], type: 'BLOOD_PRESSURE', systolic: '130', diastolic: '80', unit: 'mmHg' });
    expect(r.status).toBe(404);
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(0);
  });

  it('never guesses the date or the doctor (rule 13): no checked visit date needs a time from the person; an unchecked doctor card gives none', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', date: null, items: [{ ...detailsItem({ doctorName: 'Dr. Unchecked' }), state: 'needs_check' }, vitalItem('Weight', '70', 'kg')] });
    const body = { itemId: rec.itemIds[1], type: 'WEIGHT', value: '70', unit: 'kg' };
    const none = await post(w.A, '/measurements/from-record', body);
    expect(none.status).toBe(400);
    expect(none.body.error.fields[0].path).toBe('takenAt');
    const given = await post(w.A, '/measurements/from-record', { ...body, takenAt: ago(DAY) });
    expect(given.status).toBe(201);
    expect(given.body.data).toMatchObject({ recordedBy: null, timeKnown: true });
  });

  it('applies the unusual-value check and a future visit date is 400', async () => {
    const rec = await makeRecord(w.A, consult({ date: '2999-01-01' }, [vitalItem('Weight', '700', 'kg')]));
    const future = await post(w.A, '/measurements/from-record', { itemId: rec.itemIds[1], type: 'WEIGHT', value: '70', unit: 'kg' });
    expect(future.status).toBe(400);
    const odd = await post(w.A, '/measurements/from-record', { itemId: rec.itemIds[1], type: 'WEIGHT', value: '700', unit: 'kg', takenAt: ago(DAY) });
    expect(odd.status).toBe(409);
    expect(odd.body.error.code).toBe('CHECK_THIS_NUMBER');
  });
});

describe('GET /measurements/lab: checked results only (D10, AT-HM-04, AT-HM-05, AT-HM-07)', () => {
  const lab = (items: ItemSpec[], over: Partial<RecordSpec> = {}): RecordSpec => ({
    type: 'laboratory_report', date: '2026-11-20', items: [detailsItem({ labName: 'Testmed Labs' }), ...items], ...over,
  });
  const tests = async (p: TestPatient) => (await get(p, '/measurements/lab')).body.data.tests as any[];

  it('lists the checked result with the lab own value, unit, range, flag, panel, lab and date as printed', async () => {
    const rec = await makeRecord(w.A, lab([labItem('HbA1c', '6.1')], { title: 'Testmed lab report' }));
    const t = await tests(w.A);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ groupKey: 'hba1c', name: 'HbA1c', panel: 'Glycosylated Haemoglobin (HbA1c)', count: 1, members: [] });
    expect(t[0].latest).toEqual({
      itemId: rec.itemIds[1], recordId: rec.recordId, recordTitle: 'Testmed lab report', testName: 'HbA1c', value: '6.1', unit: '%',
      referenceRange: '4.0 - 5.6', flag: 'H', panel: 'Glycosylated Haemoglobin (HbA1c)', labName: 'Testmed Labs', date: '2026-11-20',
    });
    expect(JSON.stringify(t)).not.toMatch(/\b(abnormal|normal|danger)\b/i);
    expect((await get(w.A, '/measurements/lab?x=1')).status).toBe(400);
  });

  it('leaves out an unchecked or unable result, and any result on a record that is unsaved, deleted, restricted, superseded or not a lab report', async () => {
    await makeRecord(w.A, lab([labItem('Unchecked test', '1', { state: 'needs_check' }), labItem('Unable test', '2', { state: 'unable_to_verify' }), labItem('Removed test', '3', { state: 'removed' }), labItem('Checked test', '4')]));
    for (const spec of [{ saved: false }, { deleted: true }, { restricted: true }, { superseded: true }, { type: 'consultation' }]) {
      await makeRecord(w.A, lab([labItem(`Hidden ${JSON.stringify(spec)}`, '9')], spec as Partial<RecordSpec>));
    }
    const text = JSON.stringify(await tests(w.A));
    expect(text).toContain('Checked test');
    for (const hidden of ['Unchecked test', 'Unable test', 'Removed test', 'Hidden']) expect(text).not.toContain(hidden);
    // Narrative and table items are not results.
    await makeRecord(w.A, lab([{ group: 'results', kind: 'narrative', fields: { title: 'Plain narrative', text: 'free text' } }]));
    expect(JSON.stringify(await tests(w.A))).not.toContain('Plain narrative');
  });

  it('a person edit wins over the read value and an unchecked edit shows nothing; the date is never the upload date (rule 13)', async () => {
    await makeRecord(w.A, lab([labItem('LDL', '130', { edited: { result: '128' } })], { date: null }));
    const t = await tests(w.A);
    expect(t[0].latest).toMatchObject({ testName: 'LDL', value: '128', date: null });
    await makeRecord(w.A, lab([labItem('TSH', '2.5', { fields: { testDate: '2026-09' } })], { date: '2026-11-01' }));
    expect((await tests(w.A)).find((x) => x.name === 'TSH').latest.date).toBe('2026-09');
  });

  it('joins only on the same printed name (case and spaces folded), keeps each result own printed name, newest first', async () => {
    await makeRecord(w.A, lab([labItem('HbA1c', '6.1')], { date: '2026-11-20' }));
    await makeRecord(w.A, lab([labItem('  HBA1C ', '5.9')], { date: '2026-05-02' }));
    await makeRecord(w.A, lab([labItem('Glycated Haemoglobin', '6.0', { fields: { referenceRange: '4.2 - 5.9' } })], { date: '2026-08-10' }));
    const t = await tests(w.A);
    expect(t.map((x) => [x.groupKey, x.count])).toEqual([['hba1c', 2], ['glycated haemoglobin', 1]]);
    expect(t[0].results.map((r: any) => [r.testName, r.date])).toEqual([['HbA1c', '2026-11-20'], ['  HBA1C ', '2026-05-02']].map(([n, d]) => [String(n).trim(), d]));
    expect(t[1].latest.referenceRange).toBe('4.2 - 5.9');
  });

  it('"Same test as..." joins by the person tap and Separate undoes it; a result is never edited here', async () => {
    await makeRecord(w.A, lab([labItem('HbA1c', '6.1')], { date: '2026-11-20' }));
    await makeRecord(w.A, lab([labItem('Glycated Haemoglobin', '6.0', { fields: { referenceRange: '4.2 - 5.9' } })], { date: '2026-08-10' }));
    expect(await tests(w.A)).toHaveLength(2);
    const joined = await post(w.A, '/measurements/lab/join', { groupKey: 'glycated haemoglobin', intoGroupKey: 'hba1c' });
    expect(joined.status).toBe(200);
    const t = joined.body.data.tests;
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ groupKey: 'hba1c', count: 2 });
    // Each result keeps its own printed name and its own lab range.
    expect(t[0].results.map((r: any) => [r.testName, r.referenceRange])).toEqual([['HbA1c', '4.0 - 5.6'], ['Glycated Haemoglobin', '4.2 - 5.9']]);
    expect(t[0].members.map((m: any) => m.testKey).sort()).toEqual(['glycated haemoglobin', 'hba1c']);
    expect((await post(w.A, '/measurements/lab/join', { groupKey: 'hba1c', intoGroupKey: 'hba1c' })).status).toBe(400);
    expect((await post(w.A, '/measurements/lab/join', { groupKey: 'nope', intoGroupKey: 'hba1c' })).status).toBe(404);
    const sep = await post(w.A, '/measurements/lab/separate', { groupKey: 'hba1c' });
    expect(sep.status).toBe(200);
    expect(sep.body.data.tests.map((x: any) => x.groupKey).sort()).toEqual(['glycated haemoglobin', 'hba1c']);
    expect((await post(w.A, '/measurements/lab/separate', { groupKey: 'hba1c' })).status).toBe(409);
    expect((await patch(w.A, '/measurements/lab', {})).status).toBe(404);
    const audit = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: w.A.userId }, orderBy: { createdAt: 'asc' } }));
    expect(audit.map((r) => r.action)).toEqual(['LAB_TESTS_JOINED', 'LAB_TESTS_SEPARATED']);
  });

  it("another patient's lab results and links are invisible and unreachable (rule 4)", async () => {
    await makeRecord(w.A, lab([labItem('HbA1c', '6.1')]));
    await makeRecord(w.A, lab([labItem('LDL', '100')]));
    expect(await tests(w.B)).toEqual([]);
    expect((await post(w.B, '/measurements/lab/join', { groupKey: 'ldl', intoGroupKey: 'hba1c' })).status).toBe(404);
    expect((await post(w.B, '/measurements/lab/separate', { groupKey: 'hba1c' })).status).toBe(404);
    await post(w.A, '/measurements/lab/join', { groupKey: 'ldl', intoGroupKey: 'hba1c' });
    // B has the same printed name on their own report: A's link does not touch it.
    await makeRecord(w.B, lab([labItem('HbA1c', '5.5'), labItem('LDL', '90')]));
    expect((await tests(w.B)).map((x) => x.groupKey).sort()).toEqual(['hba1c', 'ldl']);
  });
});

describe('the health profile: weight is a reading, and height and blood group keep history (D12, D13)', () => {
  it('PUT weight writes a reading (AT-PR3-01) and GET returns the latest reading in weightValue, weightUnit and weightTakenAt', async () => {
    expect((await get(w.A, '/patient/health-profile')).body.data).toMatchObject({ weightValue: null, weightUnit: null, weightTakenAt: null, weightKg: null });
    const r = await put(w.A, '/patient/health-profile', { weight: { value: 72.4, unit: 'kg' } });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ weightValue: 72.4, weightUnit: 'kg', weightKg: 72.4, weightSource: 'USER' });
    const reading = (await get(w.A, '/measurements')).body.data.types[0];
    expect(reading).toMatchObject({ type: 'WEIGHT', count: 1, latest: { value: '72.4', unit: 'kg', source: 'USER' } });
    expect(r.body.data.weightReadingId).toBe(reading.latest.id);
    expect(r.body.data.weightTakenAt).toBe(reading.latest.takenAt);
    expect((await get(w.A, '/patient/units')).body.data.weight).toBe('kg');
    // The old columns are not written any more.
    const profile = (await sys(() => getPrismaClient().healthProfile.findUnique({ where: { patientProfileId: w.A.patientProfileId } })))!;
    expect([profile.weightKg, profile.weightUnit]).toEqual([null, null]);
    // A new weight is a new reading; nothing is overwritten. Deleting the latest shows the previous (HM-01 11.2).
    await put(w.A, '/patient/health-profile', { weight: { value: 73, unit: 'kg' } });
    expect((await get(w.A, '/patient/health-profile')).body.data.weightValue).toBe(73);
    expect((await get(w.A, '/measurements/history?type=WEIGHT&range=ALL')).body.data.count).toBe(2);
    const latest = (await get(w.A, '/patient/health-profile')).body.data.weightReadingId;
    await del(w.A, `/measurements/${latest}`);
    expect((await get(w.A, '/patient/health-profile')).body.data).toMatchObject({ weightValue: 72.4, completeness: expect.anything() });
  });

  it('a later reading from Health Measurements, even a doctor one, becomes the profile weight; completeness follows the readings', async () => {
    expect((await get(w.A, '/patient/health-profile')).body.data.completeness.missing).toContain('weight');
    await addReading(w.A, weight('60', { takenAt: ago(60 * DAY) }));
    const doc = await makeRecord(w.A, { type: 'consultation', date: '2026-12-01', items: [detailsItem({ doctorName: 'Dr. Meera Testiyer' }), vitalItem('Weight', '61', 'kg')] });
    await post(w.A, '/measurements/from-record', { itemId: doc.itemIds[1], type: 'WEIGHT', value: '61', unit: 'kg' });
    const p = (await get(w.A, '/patient/health-profile')).body.data;
    expect(p).toMatchObject({ weightValue: 61, weightSource: 'DOCTOR_NOTE', weightRecordedBy: 'Dr. Meera Testiyer' });
    expect(p.completeness.missing).not.toContain('weight');
  });

  it('weight null changes nothing; an out-of-range weight is refused and saves nothing', async () => {
    await put(w.A, '/patient/health-profile', { weight: { value: 70, unit: 'kg' } });
    expect((await put(w.A, '/patient/health-profile', { weight: null })).body.data.weightValue).toBe(70);
    const bad = await put(w.A, '/patient/health-profile', { weight: { value: 400, unit: 'kg' }, bloodGroup: 'O_POS' });
    expect(bad.status).toBe(400);
    expect((await get(w.A, '/patient/health-profile')).body.data).toMatchObject({ weightValue: 70, bloodGroup: null });
    expect(await sys(() => getPrismaClient().measurement.count())).toBe(1);
  });

  it('keeps the change history of height and blood group for the "Last changed ... was ..." line (AT-PR3-06, PR-03 3)', async () => {
    const first = await put(w.A, '/patient/health-profile', { height: { value: 167, unit: 'cm' }, bloodGroup: 'O_POS' });
    // First set: nothing to say "was" about.
    expect(first.body.data.changes).toEqual({ height: null, bloodGroup: null });
    await put(w.A, '/patient/health-profile', { height: { value: 167, unit: 'cm' } });
    expect(await sys(() => getPrismaClient().healthProfileChange.count())).toBe(2);
    const second = await put(w.A, '/patient/health-profile', { height: { value: 66, unit: 'in' }, bloodGroup: 'B_POS' });
    expect(second.body.data.changes.height).toMatchObject({ previous: { value: 167, unit: 'cm' }, previousSource: 'USER' });
    expect(second.body.data.changes.bloodGroup).toMatchObject({ previous: { value: 'O_POS' }, previousSource: 'USER' });
    expect(new Date(second.body.data.changes.height.changedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const removed = await put(w.A, '/patient/health-profile', { height: null });
    expect(removed.body.data).toMatchObject({ heightValue: null, changes: { height: { previous: { value: 66, unit: 'in' } } } });
    expect((await get(w.B, '/patient/health-profile')).body.data.changes).toEqual({ height: null, bloodGroup: null });
  });
});

describe('implants: when it was taken out, and suggestions from hospital records (D16, PR-03 v1.2)', () => {
  const addImplant = async (p: TestPatient, body: Record<string, unknown> = {}) => {
    const r = await post(p, '/patient/implants', { name: 'Testmed stent', placedYear: 2019, placedMonth: 4, ...body });
    expect(r.status).toBe(201);
    return r.body.data as { id: string };
  };

  it('a TAKEN_OUT removal keeps an optional month and year, never guessed, refused for other reasons, the future and before it was put in', async () => {
    const i = await addImplant(w.A);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'OTHER', removedYear: 2022 })).status).toBe(400);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT', removedMonth: 3 })).status).toBe(400);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT', removedYear: new Date().getUTCFullYear() + 1 })).status).toBe(400);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT', removedYear: 2018 })).status).toBe(400);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT', removedYear: 2019, removedMonth: 3 })).status).toBe(400);
    expect((await get(w.A, '/patient/implants')).body.data.implants).toHaveLength(1);
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT', removedYear: 2022, removedMonth: 6 })).status).toBe(204);
    const removed = (await get(w.A, '/patient/implants')).body.data.removed[0];
    expect(removed).toMatchObject({ removalReason: 'TAKEN_OUT', removedYear: 2022, removedMonth: 6, source: 'USER' });
    expect((await post(w.A, `/patient/implants/${i.id}/restore`)).body.data).toMatchObject({ removalReason: null, removedYear: null, removedMonth: null });
    // The date is optional: "When?" can be left empty.
    expect((await del(w.A, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT' })).status).toBe(204);
    expect((await get(w.A, '/patient/implants')).body.data.removed[0]).toMatchObject({ removedYear: null, removedMonth: null });
    expect((await del(w.B, `/patient/implants/${i.id}`, { reason: 'TAKEN_OUT' })).status).toBe(404);
  });

  const hospital = (items: ItemSpec[], over: Partial<RecordSpec> = {}): RecordSpec => ({
    type: 'hospitalization',
    date: '2026-11-20',
    title: 'Testmed discharge',
    items: [detailsItem({ hospitalName: 'Testmed Hospital' }), ...items],
    ...over,
  });
  const note = (text: string, state = 'confirmed'): ItemSpec => ({ group: 'notes', kind: 'implant', state, fields: { text } });
  const procedure = (name: string, date: string): ItemSpec => ({ group: 'procedures', kind: 'procedure', fields: { name, date } });

  it('suggests only checked implant notes of saved hospital records, as written, and creates nothing by reading (AT-PR3-13, rule 10)', async () => {
    const rec = await makeRecord(w.A, hospital([note('DES to LAD, Testmed brand'), procedure('Angioplasty', '2026-11-18'), note('Unchecked stent', 'needs_check'), note('Unable stent', 'unable_to_verify')]));
    await makeRecord(w.A, hospital([note('Deleted stent')], { deleted: true }));
    await makeRecord(w.A, hospital([note('Unsaved stent')], { saved: false }));
    await makeRecord(w.A, hospital([note('Restricted stent')], { restricted: true }));
    await makeRecord(w.A, hospital([note('Old reading stent')], { superseded: true }));
    await makeRecord(w.A, { type: 'consultation', date: '2026-11-01', items: [note('Consultation stent')] });
    const r = await get(w.A, '/patient/implants/suggestions');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      count: 1,
      suggestions: [{ itemId: rec.itemIds[1], wording: 'DES to LAD, Testmed brand', record: { id: rec.recordId, title: 'Testmed discharge', documentDate: '2026-11-20', hospital: 'Testmed Hospital' }, procedures: [{ name: 'Angioplasty', date: '2026-11-18' }] }],
      dismissedCount: 0,
      dismissed: [],
    });
    expect(await sys(() => getPrismaClient().implant.count())).toBe(0);
    expect((await get(w.A, '/patient/implants/suggestions?x=1')).status).toBe(400);
    expect((await get(w.B, '/patient/implants/suggestions')).body.data.count).toBe(0);
  });

  it('Add makes the implant with source DOCUMENT, only what the body says (no place or date prefilled), then it is no longer suggested', async () => {
    const rec = await makeRecord(w.A, hospital([note('DES to LAD'), procedure('Angioplasty', '2026-11-18')]));
    const itemId = rec.itemIds[1];
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: '' })).status).toBe(400);
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: 'DES', placedYear: 2999 })).status).toBe(400);
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: 'DES', patientProfileId: w.B.patientProfileId })).status).toBe(400);
    const added = await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: 'DES to LAD', kind: 'STENT' });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ name: 'DES to LAD', kind: 'STENT', bodyLocation: null, placedYear: null, placedMonth: null, source: 'DOCUMENT', sourceRecordId: rec.recordId });
    expect((await get(w.A, '/patient/implants/suggestions')).body.data.count).toBe(0);
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: 'Again' })).status).toBe(404);
    // Removing the implant does not bring the same note back as a suggestion.
    await del(w.A, `/patient/implants/${added.body.data.id}`, { reason: 'ADDED_BY_MISTAKE' });
    expect((await get(w.A, '/patient/implants/suggestions')).body.data.count).toBe(0);
    expect((await get(w.A, '/patient/implants')).body.data.implants).toEqual([]);
  });

  it('"This Isn\'t an Implant" dismisses and can be restored; the note stays on the record', async () => {
    const rec = await makeRecord(w.A, hospital([note('Stent')]));
    const itemId = rec.itemIds[1];
    const d = await post(w.A, `/patient/implants/suggestions/${itemId}/dismiss`);
    expect(d.body.data).toEqual({ itemId, dismissed: true });
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/dismiss`)).status).toBe(200);
    const list = (await get(w.A, '/patient/implants/suggestions')).body.data;
    expect([list.count, list.dismissedCount, list.dismissed[0].itemId, list.dismissed[0].dismissedAt !== undefined]).toEqual([0, 1, itemId, true]);
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/add`, { name: 'Stent' })).status).toBe(404);
    expect((await post(w.A, `/patient/implants/suggestions/${itemId}/restore`)).body.data).toEqual({ itemId, dismissed: false });
    expect((await get(w.A, '/patient/implants/suggestions')).body.data.count).toBe(1);
    expect(await sys(() => getPrismaClient().recordReadingItem.count({ where: { id: itemId } }))).toBe(1);
    const audit = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: w.A.userId }, orderBy: { createdAt: 'asc' } }));
    expect(audit.map((r) => [r.action, r.resourceType, r.resourceId])).toEqual([
      ['IMPLANT_SUGGESTION_DISMISSED', 'HEALTH_RECORD_ITEM', itemId],
      ['IMPLANT_SUGGESTION_RESTORED', 'HEALTH_RECORD_ITEM', itemId],
    ]);
  });

  it("another patient's note, a missing id and a malformed id are all 404 (rule 4)", async () => {
    const rec = await makeRecord(w.A, hospital([note('Stent')]));
    const itemId = rec.itemIds[1];
    for (const id of [itemId!, crypto.randomUUID(), 'not-a-uuid']) {
      for (const [path, body] of [['add', { name: 'x' }], ['dismiss', {}], ['restore', {}]] as const) {
        expect((await post(w.B, `/patient/implants/suggestions/${id}/${path}`, body)).status, `${id} ${path}`).toBe(404);
      }
    }
    expect((await get(w.A, '/patient/implants/suggestions')).body.data.count).toBe(1);
  });
});

describe('GET /records/summary: the measurements row (D20)', () => {
  it('has counts and the latest entry type and date only, never a value, a result or a name', async () => {
    expect((await get(w.A, '/records/summary')).body.data.measurements).toEqual({ readings: 0, labResults: 0, latest: null });
    await addReading(w.A, weight('72.4', { takenAt: ago(3 * DAY), notes: 'Plantednote-Q' }));
    const b = await addReading(w.A, bp({ takenAt: ago(DAY) }));
    await makeRecord(w.A, { type: 'laboratory_report', date: '2026-11-20', items: [detailsItem({ labName: 'Testmed Labs' }), labItem('HbA1c', '6.1')] });
    await makeRecord(w.A, { type: 'laboratory_report', date: '2026-11-21', items: [labItem('Hidden', '6.1', { state: 'needs_check' })] });
    const m = (await get(w.A, '/records/summary')).body.data.measurements;
    expect(m).toEqual({ readings: 2, labResults: 1, latest: { type: 'BLOOD_PRESSURE', at: b.takenAt, timeKnown: true } });
    // The date is checked above; left out here so its digits (".128Z", ":56.1") never look like a value.
    const text = JSON.stringify({ ...m, latest: { ...m.latest, at: undefined } });
    for (const s of ['72.4', '128', '6.1', 'HbA1c', 'Testmed', 'Plantednote-Q', 'mmHg']) expect(text).not.toContain(s);
    // A newer checked lab result is the latest entry, dated at its day with no time.
    await makeRecord(w.A, { type: 'laboratory_report', date: new Date().toISOString().slice(0, 10), items: [labItem('LDL', '100')] });
    expect((await get(w.A, '/records/summary')).body.data.measurements.latest).toMatchObject({ type: 'LAB_RESULT', timeKnown: false });
    expect((await get(w.B, '/records/summary')).body.data.measurements).toEqual({ readings: 0, labResults: 0, latest: null });
  });
});

describe('rule 4: cross-patient and malformed ids are 404 on every reading route', () => {
  it('B cannot read, edit or delete A readings, and malformed ids are the same 404', async () => {
    const r = await addReading(w.A, weight('72'));
    for (const id of [r.id, crypto.randomUUID(), 'not-a-uuid']) {
      expect((await get(w.B, `/measurements/${id}`)).status, id).toBe(404);
      expect((await patch(w.B, `/measurements/${id}`, { notes: 'x' })).status, id).toBe(404);
      expect((await del(w.B, `/measurements/${id}`)).status, id).toBe(404);
    }
    expect((await get(w.A, `/measurements/${r.id}`)).body.data.notes).toBeNull();
    expect((await get(w.B, `/measurements/${r.id}`)).body).toEqual((await get(w.B, `/measurements/${crypto.randomUUID()}`)).body);
  });

  it('row-level security hides the new tables from another patient even without the access guard', async () => {
    const r = await addReading(w.A, weight('72'));
    await sys(() => getPrismaClient().labTestLink.create({ data: { patientProfileId: w.A.patientProfileId, testKey: 'a', joinedIntoKey: 'b' } }));
    await sys(() => getPrismaClient().healthProfileChange.create({ data: { patientProfileId: w.A.patientProfileId, field: 'HEIGHT', newValue: '1' } }));
    const prisma = getPrismaClient();
    expect(await asPatient(w.B, async () => await prisma.measurement.findMany())).toEqual([]);
    expect(await asPatient(w.B, async () => await prisma.labTestLink.findMany())).toEqual([]);
    expect(await asPatient(w.B, async () => await prisma.healthProfileChange.findMany())).toEqual([]);
    expect((await asPatient(w.A, async () => await prisma.measurement.findMany())).map((m) => m.id)).toEqual([r.id]);
    await expect(asPatient(w.B, async () => await prisma.measurement.create({ data: { patientProfileId: w.A.patientProfileId, type: 'WEIGHT', valueText: '1', unit: 'kg', takenAt: new Date() } }))).rejects.toThrow();
  });
});

describe('rule 10: nothing is created without the person POST, and AI output is never a reading', () => {
  it('reading every route, with lab reports, visit vitals and implant notes in the records, creates no reading, implant or link', async () => {
    await makeRecord(w.A, { type: 'laboratory_report', date: '2026-11-20', items: [labItem('HbA1c', '6.1')] });
    await makeRecord(w.A, { type: 'consultation', date: '2026-11-20', items: [vitalItem('BP', '130/80', 'mmHg')] });
    await makeRecord(w.A, { type: 'hospitalization', date: '2026-11-20', items: [{ group: 'notes', kind: 'implant', fields: { text: 'Stent' } }] });
    for (const url of ['/measurements', '/measurements/lab', '/measurements/history?type=BLOOD_PRESSURE&range=ALL', '/patient/units', '/patient/implants/suggestions', '/patient/implants', '/patient/health-profile', '/records/summary', '/records']) {
      expect((await get(w.A, url)).status, url).toBe(200);
    }
    const prisma = getPrismaClient();
    const counts = await sys(async () => [await prisma.measurement.count(), await prisma.implant.count(), await prisma.labTestLink.count(), await prisma.healthProfileChange.count(), await prisma.implantSuggestionDismissal.count()]);
    expect(counts).toEqual([0, 0, 0, 0, 0]);
  });
});

describe('rule 8: no values, units, names or notes in logs or audit', () => {
  const lines: string[] = [];
  let spies: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    lines.length = 0;
    const capture = (...args: unknown[]) => lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    spies = [
      vi.spyOn(console, 'log').mockImplementation(capture),
      vi.spyOn(console, 'info').mockImplementation(capture),
      vi.spyOn(console, 'warn').mockImplementation(capture),
      vi.spyOn(console, 'error').mockImplementation(capture),
      vi.spyOn(process.stdout, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
      vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
    ];
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));

  it('across create, flags, edit, delete, from-record, lab join, units, implants and a failing request', async () => {
    const PLANTED = ['Plantedmeasure-ZZZ', 'planted-value-8675309', 'plantedunit', 'planted-note-xyzzy', 'Dr. Plantedname Quillfeather', 'Planted Test Name', 'planted-implant-stent', '7.777', '9990.5'];
    const o = await addReading(w.A, { type: 'OTHER', otherName: PLANTED[0], value: PLANTED[1], unit: PLANTED[2], notes: PLANTED[3], takenAt: ago(MIN) });
    await post(w.A, '/measurements', weight('9990.5'));
    await post(w.A, '/measurements', weight('9990.5', { value: 'planted-bad-value-xyz' }));
    await patch(w.A, `/measurements/${o.id}`, { notes: PLANTED[3], value: PLANTED[1] });
    const vit = await makeRecord(w.A, { type: 'consultation', date: '2026-11-20', items: [detailsItem({ doctorName: PLANTED[4] }), vitalItem('Weight', '7.777', 'kg')] });
    await post(w.A, '/measurements/from-record', { itemId: vit.itemIds[1], type: 'WEIGHT', value: '7.777', unit: 'kg' });
    await makeRecord(w.A, { type: 'laboratory_report', date: '2026-11-20', items: [labItem(PLANTED[5]!, '7.777'), labItem('Other planted', '1')] });
    await get(w.A, '/measurements/lab');
    await post(w.A, '/measurements/lab/join', { groupKey: foldTestName(PLANTED[5]!), intoGroupKey: 'other planted' });
    await put(w.A, '/patient/units', { weight: 'lb' });
    const hosp = await makeRecord(w.A, { type: 'hospitalization', date: '2026-11-20', items: [{ group: 'notes', kind: 'implant', fields: { text: PLANTED[6]! } }] });
    await post(w.A, `/patient/implants/suggestions/${hosp.itemIds[0]}/add`, { name: PLANTED[6], notes: PLANTED[3] });
    await get(w.A, '/measurements/history?type=OTHER&range=ALL');
    await del(w.A, `/measurements/${o.id}`);
    const text = lines.join('\n');
    for (const p of PLANTED) expect(text, p).not.toContain(p);
    const audit = JSON.stringify(await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: w.A.userId } })));
    for (const p of PLANTED) expect(audit, p).not.toContain(p);
    const rows = await sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: w.A.userId } }));
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set(['MEASUREMENT_CREATED', 'MEASUREMENT_UPDATED', 'MEASUREMENT_DELETED', 'LAB_TESTS_JOINED', 'UNITS_UPDATED', 'IMPLANT_CREATED']));
    // Refused calls wrote none: the unusual weight, the invalid value.
    expect(rows.filter((r) => r.action === 'MEASUREMENT_CREATED')).toHaveLength(2);
  });
});

describe('migration 0013: the weight copy (D12)', () => {
  it('turns each profile weight into a first weight reading at the profile updated_at, as typed, in its unit', async () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../prisma/migrations/0013_measurements/migration.sql'), 'utf8');
    const start = sql.indexOf("SELECT set_config('app.rls_bypass'");
    expect(start).toBeGreaterThan(0);
    const statements = sql.slice(start).split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    const base = getBasePrismaClient();
    const cases: Array<[TestPatient, string, string, string, string]> = [
      [w.A, '58.9670081', 'lb', '130', 'lb'],
      [w.B, '72.4', 'kg', '72.4', 'kg'],
    ];
    const when = new Date('2026-12-03T09:30:00.000Z');
    const bypass = () => base.$executeRaw`SELECT set_config('app.rls_bypass', 'on', true)`;
    for (const [p, kg, unit] of cases) {
      await base.$transaction([bypass(), base.$executeRaw`INSERT INTO health_profiles (patient_profile_id, weight_kg, weight_unit, updated_at) VALUES (${p.patientProfileId}::uuid, ${kg}::numeric, ${unit}, ${when})`]);
    }
    // A profile with no weight gets nothing.
    const c = await (await import('./support/db.js')).createPatient({ fullName: 'Asha Test Third' });
    await base.$transaction([bypass(), base.$executeRaw`INSERT INTO health_profiles (patient_profile_id, height_cm, height_unit, updated_at) VALUES (${c.patientProfileId}::uuid, 170, 'cm', ${when})`]);
    await base.$transaction([...statements.map((s) => base.$executeRawUnsafe(s))]);
    const rows = await sys(() => getPrismaClient().measurement.findMany({ orderBy: { valueText: 'asc' } }));
    expect(rows.map((r) => [r.patientProfileId, r.type, r.valueText, r.unit, r.source, r.takenAt.toISOString()])).toEqual(
      [[w.B.patientProfileId, 'WEIGHT', '72.4', 'kg', 'USER', when.toISOString()], [w.A.patientProfileId, 'WEIGHT', '130', 'lb', 'USER', when.toISOString()]].sort((x, y) => String(x[2]).localeCompare(String(y[2]))),
    );
    const profiles = await sys(() => getPrismaClient().healthProfile.findMany({ orderBy: { patientProfileId: 'asc' } }));
    const unitOf = (id: string) => profiles.find((p) => p.patientProfileId === id)?.unitWeight ?? null;
    expect([unitOf(w.A.patientProfileId), unitOf(w.B.patientProfileId), unitOf(c.patientProfileId)]).toEqual(['lb', 'kg', null]);
    // Nothing was dropped: the old columns still hold what they held.
    expect(profiles.find((p) => p.patientProfileId === w.A.patientProfileId)?.weightKg?.toString()).toBe('58.9670081');
  });
});
