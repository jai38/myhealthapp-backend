import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asPatient, sys, useDb, type TestPatient } from './support/db.js';
import { buildWorld, type World } from './invariants/helpers.js';
import { suspectedByWording, fold } from '../src/modules/conditions/rules.js';

// Plan v2 Phase 9 T1: medical conditions (R-CON-01) and the first cut of GET /records/summary.
// Synthetic data only ("Asha Test", "Testmed ...").

const API = '/api/v1';
const NAME_A = 'Testmed condition Alpha';

useDb();

interface ItemSpec {
  group?: string;
  kind?: string;
  state?: string;
  text: string;
  label?: string;
  source?: 'read' | 'edited';
  userText?: string;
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

/** A saved record with a finished reading, written straight to the database. Returns the record and item ids. */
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
      data: {
        recordId: rec.id,
        patientProfileId: p.patientProfileId,
        requestedByUserId: p.userId,
        status: 'read',
        extractedType: spec.type,
        supersededAt: spec.superseded ? new Date() : null,
      },
    });
    const itemIds: string[] = [];
    let pos = 0;
    const defaultGroup = spec.type === 'hospitalization' ? 'diagnoses' : 'diagnosis';
    for (const it of spec.items) {
      const item = await prisma.recordReadingItem.create({
        data: {
          readingId: reading.id,
          recordId: rec.id,
          patientProfileId: p.patientProfileId,
          groupKey: it.group ?? defaultGroup,
          kind: it.kind ?? 'diagnosis',
          position: pos++,
          state: it.state ?? 'confirmed',
        },
      });
      await prisma.recordReadingField.create({
        data: {
          itemId: item.id,
          recordId: rec.id,
          patientProfileId: p.patientProfileId,
          key: 'text',
          readValue: it.text,
          userValue: it.userText ?? null,
          source: it.source ?? 'read',
        },
      });
      if (it.label) {
        await prisma.recordReadingField.create({
          data: { itemId: item.id, recordId: rec.id, patientProfileId: p.patientProfileId, key: 'label', readValue: it.label, source: 'read' },
        });
      }
      itemIds.push(item.id);
    }
    return { recordId: rec.id, itemIds };
  });
}

let w: World;
beforeEach(async () => {
  w = await buildWorld();
});

const get = (p: TestPatient, path: string) => request(w.app).get(`${API}${path}`).set('Authorization', p.token);
const post = (p: TestPatient, path: string, body: unknown = {}) => request(w.app).post(`${API}${path}`).set('Authorization', p.token).send(body as object);
const patch = (p: TestPatient, path: string, body: unknown) => request(w.app).patch(`${API}${path}`).set('Authorization', p.token).send(body as object);
const del = (p: TestPatient, path: string) => request(w.app).delete(`${API}${path}`).set('Authorization', p.token);

const body = (over: Record<string, unknown> = {}) => ({ nameAsTyped: NAME_A, status: 'CURRENT', certainty: 'CONFIRMED', ...over });
async function addCondition(p: TestPatient, over: Record<string, unknown> = {}) {
  const r = await post(p, '/conditions', body(over));
  expect(r.status).toBe(201);
  return r.body.data as { id: string; [k: string]: any };
}
async function course(p: TestPatient, name = 'Testmed A 500 mg') {
  const r = await post(p, '/courses', { kind: 'medicine', nameAsWritten: name, schedule: { times: ['08:00'] } });
  expect(r.status).toBe(201);
  return r.body.data.id as string;
}

describe('rules', () => {
  it('the Suspected wording rule is fixed (D7)', () => {
    for (const s of ['? Dengue', '?Dengue', 'R/O TB', 'r/o TB', 'Rule out TB', 'rule-out TB', 'Provisional: asthma', 'Suspected asthma', 'Query PCOS']) {
      expect(suspectedByWording(s), s).toBe(true);
    }
    for (const s of ['HTN', 'Type 2 diabetes', 'Rule of thumb', 'Queryable', 'Provisionally fine', 'Hypertension, R/O TB']) {
      expect(suspectedByWording(s), s).toBe(false);
    }
    expect(suspectedByWording('Asthma', 'Provisional')).toBe(true);
    expect(suspectedByWording('Asthma', 'Final')).toBe(false);
    expect(fold('  High  BLOOD pressure ')).toBe('high blood pressure');
  });
});

describe('conditions: create, edit, remove, restore', () => {
  it('creates only on the person POST, keeps the words as typed, and never prefills Since (rules 10, 12, 13)', async () => {
    await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }] });
    expect((await get(w.A, '/conditions')).body.data.current).toEqual([]);
    expect((await get(w.A, '/conditions/suggestions')).status).toBe(200);
    expect((await get(w.A, '/records/summary')).status).toBe(200);
    expect(await sys(() => getPrismaClient().condition.count())).toBe(0);

    const c = await addCondition(w.A, { nameAsTyped: '  High   BP (my words) ', matchedName: 'High blood pressure' });
    expect(c.nameAsTyped).toBe('High   BP (my words)');
    expect(c.matchedName).toBe('High blood pressure');
    expect(c.since).toBeNull();
    expect(c.until).toBeNull();
    expect(c.source).toBe('ADDED_BY_YOU');
    expect(c.history.map((h: any) => h.code)).toEqual(['ADDED']);
  });

  it('409 CONDITION_ALREADY_LISTED unless addAnyway, matched without case or spacing', async () => {
    const first = await addCondition(w.A);
    const dup = await post(w.A, '/conditions', body({ nameAsTyped: '  testmed  CONDITION alpha' }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONDITION_ALREADY_LISTED');
    expect(dup.body.error.details.conditionId).toBe(first.id);
    const again = await post(w.A, '/conditions', body({ addAnyway: true, status: 'PAST' }));
    expect(again.status).toBe(201);
    expect((await get(w.A, '/conditions')).body.data.current).toHaveLength(1);
    expect((await get(w.A, '/conditions')).body.data.past).toHaveLength(1);
    // Another patient's list does not count.
    expect((await post(w.B, '/conditions', body())).status).toBe(201);
  });

  it('validates dates and keys: unknown keys including patientProfileId are 400', async () => {
    const bad = async (over: Record<string, unknown>, path?: string) => {
      const r = await post(w.A, '/conditions', body(over));
      expect(r.status, JSON.stringify(over)).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
      if (path) expect(r.body.error.fields.map((f: any) => f.path)).toContain(path);
    };
    await bad({ patientProfileId: w.B.patientProfileId });
    await bad({ surprise: 1 });
    await bad({ nameAsTyped: '   ' });
    await bad({ status: 'NOW' });
    await bad({ certainty: undefined });
    await bad({ since: { year: 2999 } }, 'since.year');
    await bad({ since: { month: 3 } });
    await bad({ since: { year: 2020, month: 13 } });
    await bad({ until: { year: 2021 } }, 'until');
    await bad({ status: 'PAST', since: { year: 2020 }, until: { year: 2019 } }, 'until');
    await bad({ status: 'PAST', since: { year: 2020, month: 6 }, until: { year: 2020, month: 5 } }, 'until');
    const ok = await post(w.A, '/conditions', body({ status: 'PAST', since: { year: 2019, month: 3 }, until: { year: 2020 }, notes: '' }));
    expect(ok.status).toBe(201);
    expect(ok.body.data.since).toEqual({ year: 2019, month: 3 });
    expect(ok.body.data.until).toEqual({ year: 2020, month: null });
    expect(ok.body.data.notes).toBeNull();
    for (const [method, path] of [['patch', '/conditions/X'], ['post', '/conditions/X/remove'], ['post', '/conditions/X/restore'], ['post', '/conditions/X/records']] as const) {
      const r = await (request(w.A ? w.app : w.app) as any)[method](`${API}${path.replace('X', ok.body.data.id)}`).set('Authorization', w.A.token).send({ patientProfileId: w.B.patientProfileId, recordId: ok.body.data.id });
      expect(r.status, path).toBe(400);
    }
  });

  it('edits, marks past, clears the end when it moves off Past, and logs codes in History', async () => {
    const c = await addCondition(w.A);
    const past = await patch(w.A, `/conditions/${c.id}`, { status: 'PAST', until: { year: 2020, month: 2 } });
    expect(past.status).toBe(200);
    expect(past.body.data.status).toBe('PAST');
    expect(past.body.data.until).toEqual({ year: 2020, month: 2 });
    const back = await patch(w.A, `/conditions/${c.id}`, { status: 'CURRENT', notes: 'Testmed note' });
    expect(back.body.data.until).toBeNull();
    expect(back.body.data.notes).toBe('Testmed note');
    expect((await patch(w.A, `/conditions/${c.id}`, { until: { year: 2020 } })).status).toBe(400);
    expect((await patch(w.A, `/conditions/${c.id}`, {})).status).toBe(400);
    const codes = back.body.data.history.map((h: any) => h.code);
    expect(codes).toEqual(['ADDED', 'MARKED_PAST', 'EDITED', 'MARKED_CURRENT', 'EDITED']);
  });

  it('Private conditions are marked everywhere the person sees them', async () => {
    const c = await addCondition(w.A, { isPrivate: true });
    expect(c.isPrivate).toBe(true);
    const list = await get(w.A, '/conditions');
    expect(list.body.data.current[0].isPrivate).toBe(true);
    const off = await patch(w.A, `/conditions/${c.id}`, { isPrivate: false });
    expect(off.body.data.history.map((h: any) => h.code)).toContain('MADE_PUBLIC');
  });

  it('removes with a reason, keeps links, and restores with links and history (AT-CON-10)', async () => {
    const rec = await makeRecord(w.A, { type: 'laboratory_report', date: '2026-01-02', items: [] });
    const c = await addCondition(w.A);
    await post(w.A, `/conditions/${c.id}/records`, { recordId: rec.recordId });
    const rm = await post(w.A, `/conditions/${c.id}/remove`, { reason: 'RULED_OUT' });
    expect(rm.status).toBe(200);
    expect(rm.body.data.removed).toBe(true);
    const list = (await get(w.A, '/conditions')).body.data;
    expect(list.current).toEqual([]);
    expect(list.removed.map((r: any) => [r.id, r.removalReason])).toEqual([[c.id, 'RULED_OUT']]);
    expect((await patch(w.A, `/conditions/${c.id}`, { notes: 'x' })).status).toBe(404);
    expect((await post(w.A, `/conditions/${c.id}/remove`)).status).toBe(404);
    const back = await post(w.A, `/conditions/${c.id}/restore`);
    expect(back.status).toBe(200);
    expect(back.body.data.removed).toBe(false);
    expect(back.body.data.records.map((r: any) => r.id)).toEqual([rec.recordId]);
    expect(back.body.data.history.map((h: any) => h.code)).toEqual(['ADDED', 'RECORD_LINKED', 'REMOVED', 'RESTORED']);
    expect((await post(w.A, `/conditions/${c.id}/restore`)).status).toBe(404);
  });

  it('Not sure rows sit with Current and the list is sorted by name', async () => {
    await addCondition(w.A, { nameAsTyped: 'Zeta', status: 'NOT_SURE' });
    await addCondition(w.A, { nameAsTyped: 'alpha' });
    await addCondition(w.A, { nameAsTyped: 'Old one', status: 'PAST' });
    const l = (await get(w.A, '/conditions')).body.data;
    expect(l.current.map((r: any) => r.nameAsTyped)).toEqual(['alpha', 'Zeta']);
    expect(l.current[1].status).toBe('NOT_SURE');
    expect(l.past.map((r: any) => r.nameAsTyped)).toEqual(['Old one']);
  });
});

describe('links', () => {
  it('links and unlinks a record and a course; unlinking never deletes the record (AT-CON-07)', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }], title: 'Visit note' });
    const c = await addCondition(w.A);
    const cid = await course(w.A);
    const l1 = await post(w.A, `/conditions/${c.id}/records`, { recordId: rec.recordId });
    expect(l1.body.data.records[0]).toMatchObject({ id: rec.recordId, title: 'Visit note', documentDate: '2026-10-12', documentType: 'consultation' });
    expect(l1.body.data.firstMentioned).toBe('2026-10-12');
    expect(l1.body.data.recordCount).toBe(1);
    await post(w.A, `/conditions/${c.id}/records`, { recordId: rec.recordId });
    expect((await get(w.A, `/conditions/${c.id}`)).body.data.history.filter((h: any) => h.code === 'RECORD_LINKED')).toHaveLength(1);
    const lc = await post(w.A, `/conditions/${c.id}/courses`, { courseId: cid });
    expect(lc.body.data.courses).toEqual([{ id: cid, nameAsWritten: 'Testmed A 500 mg', status: 'ACTIVE' }]);
    expect((await del(w.A, `/conditions/${c.id}/courses/${cid}`)).body.data.courses).toEqual([]);
    expect((await del(w.A, `/conditions/${c.id}/courses/${cid}`)).status).toBe(404);

    // Link the suggestion's wording, then unlink the record: the wording leaves and the suggestion is back.
    expect((await post(w.A, `/conditions/suggestions/${rec.itemIds[0]}/link`, { conditionId: c.id })).body.data.wordings).toHaveLength(1);
    expect((await get(w.A, '/conditions/suggestions')).body.data.count).toBe(0);
    const un = await del(w.A, `/conditions/${c.id}/records/${rec.recordId}`);
    expect(un.body.data.records).toEqual([]);
    expect(un.body.data.wordings).toEqual([]);
    expect(await sys(() => getPrismaClient().healthRecord.count({ where: { id: rec.recordId } }))).toBe(1);
    expect((await get(w.A, '/conditions/suggestions')).body.data.count).toBe(1);
  });

  it('only a saved, not-deleted, not-restricted record of the person can be linked', async () => {
    const c = await addCondition(w.A);
    for (const spec of [
      { type: 'consultation', saved: false, items: [] },
      { type: 'consultation', deleted: true, items: [] },
      { type: 'genetic_report', restricted: true, items: [] },
    ] as RecordSpec[]) {
      const r = await makeRecord(w.A, spec);
      expect((await post(w.A, `/conditions/${c.id}/records`, { recordId: r.recordId })).status).toBe(404);
    }
  });

  it('a deleted linked record leaves the list and comes back on restore of the record', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [] });
    const c = await addCondition(w.A);
    await post(w.A, `/conditions/${c.id}/records`, { recordId: rec.recordId });
    await sys(() => getPrismaClient().healthRecord.update({ where: { id: rec.recordId }, data: { deletedAt: new Date() } }));
    expect((await get(w.A, `/conditions/${c.id}`)).body.data.records).toEqual([]);
    await sys(() => getPrismaClient().healthRecord.update({ where: { id: rec.recordId }, data: { deletedAt: null } }));
    expect((await get(w.A, `/conditions/${c.id}`)).body.data.records).toHaveLength(1);
  });
});

describe('suggestions (R-CON-01 section 5, D7)', () => {
  it('comes from checked diagnosis items of consultation and hospitalization records, grouped by record, as written (AT-CON-01)', async () => {
    const visit = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', title: 'Visit note', items: [{ text: 'HTN' }, { text: 'T2DM' }] });
    const stay = await makeRecord(w.A, { type: 'hospitalization', date: '2026-12-01', items: [{ text: 'Pneumonia', label: 'Final' }, { text: 'Query asthma', label: 'Provisional' }] });
    const r = await get(w.A, '/conditions/suggestions');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.count).toBe(4);
    // Newest first: the stay (1 Dec) before the visit (12 Oct).
    expect(d.groups.map((g: any) => g.record.id)).toEqual([stay.recordId, visit.recordId]);
    expect(d.groups[1].record).toMatchObject({ title: 'Visit note', documentType: 'consultation', documentDate: '2026-10-12' });
    expect(d.groups[1].suggestions.map((s: any) => s.wording)).toEqual(['HTN', 'T2DM']);
    expect(d.groups[1].suggestions[0]).toMatchObject({ itemId: visit.itemIds[0], suggestedCertainty: 'CONFIRMED', oftenMeans: [], matchingConditionId: null, firstMentioned: '2026-10-12' });
    expect(d.groups[0].suggestions.map((s: any) => s.suggestedCertainty)).toEqual(['CONFIRMED', 'SUSPECTED']);
    // A label of provisional alone also makes it Suspected.
    const lab = await makeRecord(w.A, { type: 'hospitalization', date: '2026-12-02', items: [{ text: 'Asthma', label: 'Provisional' }] });
    const again = (await get(w.A, '/conditions/suggestions')).body.data.groups.find((g: any) => g.record.id === lab.recordId);
    expect(again.suggestions[0].suggestedCertainty).toBe('SUSPECTED');
    expect(d.groups[0].suggestions[0].wording).toBe('Pneumonia');
  });

  it('never comes from an unchecked item, a lab, imaging, genetic, prescription or other record, or a deleted one (AT-CON-09)', async () => {
    await makeRecord(w.A, { type: 'consultation', items: [{ text: 'Needs check', state: 'needs_check' }, { text: 'Unable', state: 'unable_to_verify' }, { text: 'Removed', state: 'removed' }] });
    for (const type of ['laboratory_report', 'imaging_report', 'genetic_report', 'other_document', 'vaccination', 'medical_bill', 'prescription']) {
      await makeRecord(w.A, { type, items: [{ text: `From ${type}`, group: type === 'prescription' ? 'diagnoses_notes' : 'diagnosis' }] });
    }
    await makeRecord(w.A, { type: 'consultation', deleted: true, items: [{ text: 'Deleted record' }] });
    await makeRecord(w.A, { type: 'consultation', saved: false, items: [{ text: 'Unsaved record' }] });
    await makeRecord(w.A, { type: 'hospitalization', restricted: true, items: [{ text: 'Restricted record' }] });
    await makeRecord(w.A, { type: 'consultation', superseded: true, items: [{ text: 'Old reading' }] });
    // Right group name on the wrong type: a consultation has no "diagnoses" group.
    await makeRecord(w.A, { type: 'consultation', items: [{ text: 'Wrong group', group: 'diagnoses' }] });
    await makeRecord(w.A, { type: 'consultation', items: [{ text: 'Wrong kind', kind: 'note' }] });
    const d = (await get(w.A, '/conditions/suggestions')).body.data;
    expect(d.count).toBe(0);
    expect(d.groups).toEqual([]);
    expect((await get(w.A, '/conditions')).body.data.toReview).toBe(0);
  });

  it('uses the checked value: an edited wording, and nothing for a "not on document" item', async () => {
    const r = await makeRecord(w.A, {
      type: 'consultation',
      items: [{ text: 'HTM', state: 'edited', source: 'edited', userText: 'HTN' }, { text: 'x', state: 'not_on_document', source: 'edited' }],
    });
    const d = (await get(w.A, '/conditions/suggestions')).body.data;
    expect(d.groups[0].suggestions.map((s: any) => [s.itemId, s.wording])).toEqual([[r.itemIds[0], 'HTN']]);
  });

  it('is isolated per patient', async () => {
    await makeRecord(w.A, { type: 'consultation', items: [{ text: 'Testmed A only' }] });
    expect((await get(w.B, '/conditions/suggestions')).body.data.count).toBe(0);
    expect((await get(w.B, '/conditions')).body.data.toReview).toBe(0);
  });

  it('Add as Condition is the person POST: Since and How sure are only what they sent, wording and record are kept (AT-CON-02, 11)', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'k/c/o HTN' }] });
    const item = rec.itemIds[0]!;
    // Missing required fields: nothing is created.
    expect((await post(w.A, `/conditions/suggestions/${item}/add`, { nameAsTyped: 'High blood pressure' })).status).toBe(400);
    expect(await sys(() => getPrismaClient().condition.count())).toBe(0);
    const add = await post(w.A, `/conditions/suggestions/${item}/add`, { nameAsTyped: 'High blood pressure', status: 'CURRENT', certainty: 'CONFIRMED' });
    expect(add.status).toBe(201);
    const c = add.body.data;
    expect(c.source).toBe('DOCUMENT');
    expect(c.sourceRecordId).toBe(rec.recordId);
    expect(c.since).toBeNull();
    expect(c.until).toBeNull();
    expect(c.firstMentioned).toBe('2026-10-12');
    expect(c.wordings.map((x: any) => x.wording)).toEqual(['k/c/o HTN']);
    expect(c.records.map((x: any) => x.id)).toEqual([rec.recordId]);
    expect((await get(w.A, '/conditions/suggestions')).body.data.count).toBe(0);
    // The same item cannot be added twice.
    expect((await post(w.A, `/conditions/suggestions/${item}/add`, { nameAsTyped: 'Again', status: 'CURRENT', certainty: 'CONFIRMED' })).status).toBe(404);
  });

  it('leads with the existing condition when the wording matches its name (AT-CON-17)', async () => {
    const c = await addCondition(w.A, { nameAsTyped: 'Asthma' });
    await makeRecord(w.A, { type: 'consultation', items: [{ text: ' asthma ' }, { text: 'Gout' }] });
    const s = (await get(w.A, '/conditions/suggestions')).body.data.groups[0].suggestions;
    expect(s.map((x: any) => x.matchingConditionId)).toEqual([c.id, null]);
  });

  it('Not a Condition moves to Dismissed, restorable, record unchanged; None Are Conditions dismisses the group (AT-CON-03, 14)', async () => {
    const rec = await makeRecord(w.A, { type: 'hospitalization', date: '2026-12-01', items: [{ text: 'A1' }, { text: 'A2' }, { text: 'A3' }] });
    const other = await makeRecord(w.A, { type: 'consultation', items: [{ text: 'B1' }] });
    const [i1] = rec.itemIds;
    const dis = await post(w.A, `/conditions/suggestions/${i1}/dismiss`);
    expect(dis.body.data).toEqual({ itemId: i1, dismissed: true });
    expect((await post(w.A, `/conditions/suggestions/${i1}/dismiss`)).status).toBe(200);
    let d = (await get(w.A, '/conditions/suggestions')).body.data;
    expect(d.count).toBe(3);
    expect(d.dismissedCount).toBe(1);
    expect(d.dismissed[0].suggestions[0].wording).toBe('A1');
    expect(d.dismissed[0].suggestions[0].dismissedAt).toBeTruthy();
    expect((await post(w.A, `/conditions/suggestions/${i1}/restore`)).body.data.dismissed).toBe(false);
    expect((await get(w.A, '/conditions/suggestions')).body.data.count).toBe(4);
    const all = await post(w.A, '/conditions/suggestions/dismiss-all', { recordId: rec.recordId });
    expect(all.body.data).toEqual({ recordId: rec.recordId, dismissed: 3 });
    d = (await get(w.A, '/conditions/suggestions')).body.data;
    expect(d.groups.map((g: any) => g.record.id)).toEqual([other.recordId]);
    expect(d.dismissedCount).toBe(3);
    expect((await post(w.A, '/conditions/suggestions/dismiss-all', { recordId: rec.recordId })).body.data.dismissed).toBe(0);
    expect(await sys(() => getPrismaClient().recordReadingItem.count({ where: { recordId: rec.recordId } }))).toBe(3);
  });

  it('a suggestion that is not one (unchecked item, lab item, another patient) is 404 on every action', async () => {
    const unchecked = await makeRecord(w.A, { type: 'consultation', items: [{ text: 'U', state: 'needs_check' }] });
    const lab = await makeRecord(w.A, { type: 'laboratory_report', items: [{ text: 'L' }] });
    const mine = await makeRecord(w.A, { type: 'consultation', items: [{ text: 'M' }] });
    const c = await addCondition(w.A);
    const bc = await addCondition(w.B, { nameAsTyped: 'B condition' });
    for (const item of [unchecked.itemIds[0], lab.itemIds[0]]) {
      for (const [path, b] of [
        ['link', { conditionId: c.id }],
        ['add', body({ nameAsTyped: 'New' })],
        ['dismiss', {}],
        ['restore', {}],
      ] as const) {
        expect((await post(w.A, `/conditions/suggestions/${item}/${path}`, b)).status, `${item} ${path}`).toBe(404);
      }
    }
    // B cannot act on A's real suggestion, and A cannot link to B's condition.
    expect((await post(w.B, `/conditions/suggestions/${mine.itemIds[0]}/dismiss`)).status).toBe(404);
    expect((await post(w.B, `/conditions/suggestions/${mine.itemIds[0]}/link`, { conditionId: bc.id })).status).toBe(404);
    expect((await post(w.A, `/conditions/suggestions/${mine.itemIds[0]}/link`, { conditionId: bc.id })).status).toBe(404);
    expect((await post(w.B, '/conditions/suggestions/dismiss-all', { recordId: mine.recordId })).status).toBe(404);
    expect(await sys(() => getPrismaClient().conditionWording.count())).toBe(0);
  });

  it('the first mentioned date is the earliest record date that mentions the wording, never a Since', async () => {
    await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }] });
    await makeRecord(w.A, { type: 'hospitalization', date: '2024-03-04', items: [{ text: ' htn ' }] });
    await makeRecord(w.A, { type: 'consultation', date: null, items: [{ text: 'HTN' }] });
    await makeRecord(w.A, { type: 'consultation', date: '2020-01-01', items: [{ text: 'HTN', state: 'needs_check' }] });
    const r = await get(w.A, '/conditions/first-mentioned?wording=Htn');
    expect(r.body.data).toEqual({ firstMentioned: '2024-03-04', recordCount: 3 });
    expect((await get(w.A, '/conditions/first-mentioned?wording=Gout')).body.data).toEqual({ firstMentioned: null, recordCount: 0 });
    expect((await get(w.A, '/conditions/first-mentioned')).status).toBe(400);
    expect((await get(w.B, '/conditions/first-mentioned?wording=HTN')).body.data.recordCount).toBe(0);
  });

  it('the reviewed lists ship empty: Often means and Different records are always empty lists', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', items: [{ text: 'HTN' }, { text: 'Type 2 diabetes' }] });
    const c = await addCondition(w.A);
    await post(w.A, `/conditions/suggestions/${rec.itemIds[0]}/link`, { conditionId: c.id });
    const d = (await post(w.A, `/conditions/suggestions/${rec.itemIds[1]}/link`, { conditionId: c.id })).body.data;
    expect(d.differentRecords).toEqual([]);
    expect(d.wordings.map((x: any) => x.oftenMeans)).toEqual([[], []]);
    expect((await get(w.A, '/conditions/suggestions')).body.data.groups).toEqual([]);
  });
});

describe('merge and undo merge (AT-CON-05, 13)', () => {
  async function setup() {
    const r1 = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }] });
    const r2 = await makeRecord(w.A, { type: 'hospitalization', date: '2026-12-01', items: [{ text: 'Hypertension' }] });
    const shared = await makeRecord(w.A, { type: 'laboratory_report', date: '2026-11-01', items: [] });
    const k = await addCondition(w.A, { nameAsTyped: 'High blood pressure' });
    const a = await addCondition(w.A, { nameAsTyped: 'Hypertension' });
    await post(w.A, `/conditions/suggestions/${r1.itemIds[0]}/link`, { conditionId: k.id });
    await post(w.A, `/conditions/suggestions/${r2.itemIds[0]}/link`, { conditionId: a.id });
    await post(w.A, `/conditions/${k.id}/records`, { recordId: shared.recordId });
    await post(w.A, `/conditions/${a.id}/records`, { recordId: shared.recordId });
    const c1 = await course(w.A, 'Testmed K');
    const c2 = await course(w.A, 'Testmed A');
    await post(w.A, `/conditions/${k.id}/courses`, { courseId: c1 });
    await post(w.A, `/conditions/${a.id}/courses`, { courseId: c1 });
    await post(w.A, `/conditions/${a.id}/courses`, { courseId: c2 });
    return { k: k.id as string, a: a.id as string, r1, r2, shared, c1, c2 };
  }
  const shape = (d: any) => ({
    certainty: d.certainty,
    isPrivate: d.isPrivate,
    wordings: d.wordings.map((x: any) => x.wording).sort(),
    records: d.records.map((x: any) => x.id).sort(),
    courses: d.courses.map((x: any) => x.id).sort(),
    historyCodes: d.history.map((h: any) => h.code),
  });

  it('merges wordings, links and history into the kept condition and undo restores both exactly', async () => {
    const s = await setup();
    const kBefore = (await get(w.A, `/conditions/${s.k}`)).body.data;
    const aBefore = (await get(w.A, `/conditions/${s.a}`)).body.data;
    const m = await post(w.A, `/conditions/${s.a}/merge`, { intoId: s.k });
    expect(m.status).toBe(200);
    const merged = m.body.data;
    expect(merged.id).toBe(s.k);
    expect(merged.nameAsTyped).toBe('High blood pressure');
    expect(merged.wordings.map((x: any) => x.wording).sort()).toEqual(['HTN', 'Hypertension']);
    expect(merged.records.map((x: any) => x.id).sort()).toEqual([s.r1.recordId, s.r2.recordId, s.shared.recordId].sort());
    expect(merged.courses.map((x: any) => x.id).sort()).toEqual([s.c1, s.c2].sort());
    expect(merged.history.at(-1)).toMatchObject({ code: 'MERGED', relatedCondition: { id: s.a, nameAsTyped: 'Hypertension' } });
    expect(merged.merges).toHaveLength(1);
    // The merged-away condition leaves the list and is a 404 on its own id.
    expect((await get(w.A, '/conditions')).body.data.current.map((r: any) => r.id)).toEqual([s.k]);
    expect((await get(w.A, `/conditions/${s.a}`)).status).toBe(404);
    expect((await post(w.A, `/conditions/${s.a}/merge`, { intoId: s.k })).status).toBe(404);

    const undo = await post(w.A, `/conditions/${s.k}/merges/${merged.merges[0].id}/undo`);
    expect(undo.status).toBe(200);
    const kAfter = (await get(w.A, `/conditions/${s.k}`)).body.data;
    const aAfter = (await get(w.A, `/conditions/${s.a}`)).body.data;
    expect(shape(kAfter)).toEqual({ ...shape(kBefore), historyCodes: [...shape(kBefore).historyCodes, 'MERGED', 'MERGE_UNDONE'] });
    expect(shape(aAfter)).toEqual({ ...shape(aBefore), historyCodes: [...shape(aBefore).historyCodes, 'MERGED_INTO', 'MERGE_UNDONE'] });
    expect(kAfter.merges).toEqual([]);
    // The link ids and dates survived exactly.
    expect(aAfter.records.map((r: any) => [r.id, r.linkedAt]).sort()).toEqual(aBefore.records.map((r: any) => [r.id, r.linkedAt]).sort());
    // And the same undo cannot be used twice.
    expect((await post(w.A, `/conditions/${s.k}/merges/${merged.merges[0].id}/undo`)).status).toBe(404);
    expect((await get(w.A, '/conditions')).body.data.current).toHaveLength(2);
  });

  it('asks which How sure to keep when they differ, and keeps both in History (AT-CON-13)', async () => {
    const k = await addCondition(w.A, { nameAsTyped: 'Diabetes', certainty: 'CONFIRMED' });
    const a = await addCondition(w.A, { nameAsTyped: 'Type 2 diabetes?', certainty: 'SUSPECTED' });
    const ask = await post(w.A, `/conditions/${a.id}/merge`, { intoId: k.id });
    expect(ask.status).toBe(409);
    expect(ask.body.error.code).toBe('CERTAINTY_CHOICE_REQUIRED');
    expect((await get(w.A, '/conditions')).body.data.current).toHaveLength(2);
    const m = await post(w.A, `/conditions/${a.id}/merge`, { intoId: k.id, keepCertainty: 'SUSPECTED' });
    expect(m.status).toBe(200);
    expect(m.body.data.certainty).toBe('SUSPECTED');
    expect(m.body.data.history.at(-1).extra).toEqual({ keptCertainty: 'SUSPECTED', otherCertainties: ['CONFIRMED', 'SUSPECTED'] });
    const undo = await post(w.A, `/conditions/${k.id}/merges/${m.body.data.merges[0].id}/undo`);
    expect(undo.body.data.certainty).toBe('CONFIRMED');
    expect((await get(w.A, `/conditions/${a.id}`)).body.data.certainty).toBe('SUSPECTED');
  });

  it('a Private condition stays private after a merge; edits after the merge stay on the kept one (v1.2)', async () => {
    const k = await addCondition(w.A, { nameAsTyped: 'Kept' });
    const a = await addCondition(w.A, { nameAsTyped: 'Gone', isPrivate: true });
    const m = (await post(w.A, `/conditions/${a.id}/merge`, { intoId: k.id })).body.data;
    expect(m.isPrivate).toBe(true);
    await patch(w.A, `/conditions/${k.id}`, { isPrivate: false });
    await patch(w.A, `/conditions/${k.id}`, { isPrivate: true, notes: 'Testmed later edit' });
    const undo = (await post(w.A, `/conditions/${k.id}/merges/${m.merges[0].id}/undo`)).body.data;
    expect(undo.isPrivate).toBe(true); // the person set it again after the merge: that edit stays
    expect(undo.notes).toBe('Testmed later edit');
    expect(undo.history.map((h: any) => h.code)).toContain('EDITS_KEPT_AFTER_UNMERGE');
  });

  it('cannot merge into itself, a removed condition, or undo when the kept one was merged on', async () => {
    const c = await addCondition(w.A, { nameAsTyped: 'One' });
    const d = await addCondition(w.A, { nameAsTyped: 'Two' });
    const e = await addCondition(w.A, { nameAsTyped: 'Three' });
    expect((await post(w.A, `/conditions/${c.id}/merge`, { intoId: c.id })).status).toBe(400);
    await post(w.A, `/conditions/${d.id}/remove`);
    expect((await post(w.A, `/conditions/${c.id}/merge`, { intoId: d.id })).status).toBe(404);
    const m1 = (await post(w.A, `/conditions/${c.id}/merge`, { intoId: e.id })).body.data;
    // Now merge the kept one into another: the first merge can no longer be undone.
    const f = await addCondition(w.A, { nameAsTyped: 'Four' });
    await post(w.A, `/conditions/${e.id}/merge`, { intoId: f.id });
    const undo = await post(w.A, `/conditions/${e.id}/merges/${m1.merges[0].id}/undo`);
    expect(undo.status).toBe(409);
    expect(undo.body.error.code).toBe('MERGE_CANNOT_BE_UNDONE');
    const f2 = (await get(w.A, `/conditions/${f.id}`)).body.data;
    expect(f2.merges).toHaveLength(1);
  });
});

describe('GET /records/summary (first cut, D1, D20)', () => {
  it('counts documents, conditions and returns the 3 newest saved records, from checked values only', async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 11, n));
    const mk = async (title: string, n: number, extra: Record<string, unknown> = {}) =>
      sys(() =>
        getPrismaClient().healthRecord.create({
          data: { patientProfileId: w.A.patientProfileId, title, documentType: 'consultation', savedAt: day(n), documentDate: n === 2 ? null : day(n), ...extra },
        }),
      );
    await mk('Oldest', 1);
    await mk('Second', 2);
    await mk('Third', 3);
    await mk('Newest', 4);
    await mk('Restricted secret', 5, { isRestricted: true, documentType: 'genetic_report' });
    await mk('Draft', 6, { savedAt: null });
    await mk('Deleted', 7, { deletedAt: new Date() });
    await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }, { text: 'Unchecked', state: 'needs_check' }] });
    await sys(() => getPrismaClient().healthRecord.updateMany({ where: { title: null, patientProfileId: w.A.patientProfileId }, data: { savedAt: day(1) } }));
    await addCondition(w.A, { nameAsTyped: 'Cur', status: 'CURRENT' });
    await addCondition(w.A, { nameAsTyped: 'Cur2', status: 'CURRENT' });
    await addCondition(w.A, { nameAsTyped: 'NS', status: 'NOT_SURE' });
    await addCondition(w.A, { nameAsTyped: 'Pst', status: 'PAST' });
    const gone = await addCondition(w.A, { nameAsTyped: 'Removed one' });
    await post(w.A, `/conditions/${gone.id}/remove`);

    const r = await get(w.A, '/records/summary');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.documents).toEqual({ count: 6, unsaved: 1 });
    expect(d.conditions).toEqual({ current: 2, notSure: 1, past: 1, toReview: 1 });
    expect(d.recent.map((x: any) => x.title)).toEqual(['Restricted record', 'Newest', 'Third']);
    expect(d.recent[0]).toMatchObject({ isRestricted: true, documentDate: null });
    expect(d.recent[1]).toMatchObject({ documentType: 'consultation', documentDate: '2026-12-04' });
    // No condition name, wording or note anywhere in the summary.
    const text = JSON.stringify(d);
    for (const s of ['Cur2', 'HTN', 'Removed one', 'secret']) expect(text).not.toContain(s);
    expect((await get(w.A, '/records/summary?x=1')).status).toBe(400);
    expect((await get(w.B, '/records/summary')).body.data).toEqual({ documents: { count: 0, unsaved: 0 }, conditions: { current: 0, notSure: 0, past: 0, toReview: 0 }, measurements: { readings: 0, labResults: 0, latest: null }, timeline: { count: 0, latest: null }, recent: [] });
  });
});

describe('rule 4: cross-patient and malformed ids are 404 on every route and link target', () => {
  it('B gets 404 for A condition, record, course and item ids; A cannot link B ids', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: 'HTN' }] });
    const aCond = await addCondition(w.A);
    const aCourse = await course(w.A);
    const bCond = await addCondition(w.B, { nameAsTyped: 'B own' });
    const bRec = await makeRecord(w.B, { type: 'consultation', items: [{ text: 'B wording' }] });
    const bCourse = await course(w.B, 'Testmed B');
    await post(w.A, `/conditions/${aCond.id}/records`, { recordId: rec.recordId });
    await post(w.A, `/conditions/${aCond.id}/courses`, { courseId: aCourse });
    const id = aCond.id;
    const none = '00000000-0000-4000-8000-000000000000';
    const results: Array<[string, number]> = [];
    const hit = async (label: string, r: Promise<request.Response>) => results.push([label, (await r).status]);
    // B against A's condition on every :id route.
    await hit('get', get(w.B, `/conditions/${id}`));
    await hit('patch', patch(w.B, `/conditions/${id}`, { notes: 'x' }));
    await hit('remove', post(w.B, `/conditions/${id}/remove`));
    await hit('restore', post(w.B, `/conditions/${id}/restore`));
    await hit('link record (A record)', post(w.B, `/conditions/${id}/records`, { recordId: rec.recordId }));
    await hit('link record (B record)', post(w.B, `/conditions/${id}/records`, { recordId: bRec.recordId }));
    await hit('unlink record', del(w.B, `/conditions/${id}/records/${rec.recordId}`));
    await hit('link course', post(w.B, `/conditions/${id}/courses`, { courseId: aCourse }));
    await hit('unlink course', del(w.B, `/conditions/${id}/courses/${aCourse}`));
    await hit('merge (id)', post(w.B, `/conditions/${id}/merge`, { intoId: bCond.id }));
    await hit('merge (into)', post(w.B, `/conditions/${bCond.id}/merge`, { intoId: id }));
    await hit('undo', post(w.B, `/conditions/${id}/merges/${none}/undo`));
    // A against B's ids as link targets.
    await hit('A links B record', post(w.A, `/conditions/${id}/records`, { recordId: bRec.recordId }));
    await hit('A links B course', post(w.A, `/conditions/${id}/courses`, { courseId: bCourse }));
    await hit('A merges into B condition', post(w.A, `/conditions/${id}/merge`, { intoId: bCond.id }));
    await hit('A merges B condition', post(w.A, `/conditions/${bCond.id}/merge`, { intoId: id }));
    await hit('A suggestion link to B condition', post(w.A, `/conditions/suggestions/${rec.itemIds[0]}/link`, { conditionId: bCond.id }));
    await hit('A dismisses B item', post(w.A, `/conditions/suggestions/${bRec.itemIds[0]}/dismiss`));
    await hit('A dismiss-all B record', post(w.A, '/conditions/suggestions/dismiss-all', { recordId: bRec.recordId }));
    // Malformed ids.
    for (const bad of ['not-a-uuid', '123', 'summary-x']) {
      await hit(`bad id ${bad}`, get(w.A, `/conditions/${bad}`));
      await hit(`bad record ${bad}`, del(w.A, `/conditions/${id}/records/${bad}`));
      await hit(`bad course ${bad}`, del(w.A, `/conditions/${id}/courses/${bad}`));
      await hit(`bad item ${bad}`, post(w.A, `/conditions/suggestions/${bad}/dismiss`));
      await hit(`bad merge ${bad}`, post(w.A, `/conditions/${id}/merges/${bad}/undo`));
    }
    await hit('missing', get(w.A, `/conditions/${none}`));
    expect(results.filter(([, s]) => s !== 404)).toEqual([]);
    // Nothing of A's changed.
    const d = (await get(w.A, `/conditions/${id}`)).body.data;
    expect(d.notes).toBeNull();
    expect(d.removed).toBe(false);
    expect(d.records).toHaveLength(1);
    expect(d.courses).toHaveLength(1);
    // The error body is the same for a foreign id and a missing one.
    const foreign = await get(w.B, `/conditions/${id}`);
    const missing = await get(w.B, `/conditions/${none}`);
    expect(foreign.body).toEqual(missing.body);
  });

  it('the identity is the token: a client patientProfileId is refused on every body route', async () => {
    const c = await addCondition(w.A);
    const r = await post(w.A, '/conditions/suggestions/dismiss-all', { recordId: c.id, patientProfileId: w.B.patientProfileId });
    expect(r.status).toBe(400);
    const m = await post(w.A, `/conditions/${c.id}/merge`, { intoId: c.id, patientProfileId: w.B.patientProfileId });
    expect(m.status).toBe(400);
    expect((await post(w.A, `/conditions/suggestions/${c.id}/dismiss`, { patientProfileId: w.B.patientProfileId })).status).toBe(400);
    expect((await post(w.A, `/conditions/${c.id}/courses`, { courseId: c.id, patientProfileId: w.B.patientProfileId })).status).toBe(400);
    expect((await post(w.A, `/conditions/suggestions/${c.id}/link`, { conditionId: c.id, patientProfileId: w.B.patientProfileId })).status).toBe(400);
  });
});

describe('rule 8: no names in audit rows or logs', () => {
  it('audit holds codes and ids only', async () => {
    const NAME = 'Plantedname-ZYXWV-condition';
    const NOTE = 'planted-note-ZYXWV';
    const WORD = 'Plantedword-ZYXWV-wording';
    const lines: string[] = [];
    const orig = { log: console.log, err: console.error, out: process.stdout.write.bind(process.stdout), eout: process.stderr.write.bind(process.stderr) };
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    console.error = (...a: unknown[]) => void lines.push(a.join(' '));
    (process.stdout as any).write = (c: any, ...r: any[]) => (lines.push(String(c)), orig.out(c, ...r));
    (process.stderr as any).write = (c: any, ...r: any[]) => (lines.push(String(c)), orig.eout(c, ...r));
    try {
      const rec = await makeRecord(w.A, { type: 'consultation', date: '2026-10-12', items: [{ text: WORD }, { text: `${WORD}-2` }, { text: `${WORD}-3` }] });
      const c = await addCondition(w.A, { nameAsTyped: NAME, notes: NOTE });
      const d = await addCondition(w.A, { nameAsTyped: `${NAME}-2` });
      await patch(w.A, `/conditions/${c.id}`, { notes: NOTE + '2', nameAsTyped: NAME + 'x', isPrivate: true });
      await post(w.A, `/conditions/suggestions/${rec.itemIds[0]}/link`, { conditionId: c.id });
      await post(w.A, `/conditions/suggestions/${rec.itemIds[1]}/add`, { nameAsTyped: `${NAME}-3`, status: 'CURRENT', certainty: 'CONFIRMED' });
      await post(w.A, `/conditions/suggestions/${rec.itemIds[2]}/dismiss`);
      await post(w.A, `/conditions/suggestions/${rec.itemIds[2]}/restore`);
      await post(w.A, '/conditions/suggestions/dismiss-all', { recordId: rec.recordId });
      await post(w.A, `/conditions/${c.id}/records`, { recordId: rec.recordId });
      await del(w.A, `/conditions/${c.id}/records/${rec.recordId}`);
      const m = (await post(w.A, `/conditions/${d.id}/merge`, { intoId: c.id })).body.data;
      await post(w.A, `/conditions/${c.id}/merges/${m.merges[0].id}/undo`);
      await post(w.A, `/conditions/${c.id}/remove`, { reason: 'OTHER' });
      await post(w.A, `/conditions/${c.id}/restore`);
      await post(w.A, '/conditions', { nameAsTyped: NAME, patientProfileId: 'x' }); // failure path with the name in the payload
      await post(w.A, '/conditions', body({ nameAsTyped: NAME + 'x' })); // 409 path
    } finally {
      console.log = orig.log; console.error = orig.err;
      (process.stdout as any).write = orig.out; (process.stderr as any).write = orig.eout;
    }
    const rows = await sys(() => getPrismaClient().auditEvent.findMany({ where: { userId: w.A.userId } }));
    const conditionRows = rows.filter((r) => r.action.startsWith('CONDITION_'));
    expect(conditionRows.length).toBeGreaterThan(12);
    expect(new Set(conditionRows.map((r) => r.action))).toEqual(
      new Set(['CONDITION_CREATED', 'CONDITION_UPDATED', 'CONDITION_SUGGESTION_LINKED', 'CONDITION_SUGGESTION_ADDED', 'CONDITION_SUGGESTION_DISMISSED', 'CONDITION_SUGGESTION_RESTORED', 'CONDITION_SUGGESTIONS_DISMISSED_ALL', 'CONDITION_RECORD_UNLINKED', 'CONDITION_MERGED', 'CONDITION_MERGE_UNDONE', 'CONDITION_REMOVED', 'CONDITION_RESTORED']),
    );
    const dump = JSON.stringify(rows);
    for (const secret of [NAME, NOTE, WORD]) {
      expect(dump).not.toContain(secret);
      expect(lines.filter((l) => l.includes(secret))).toEqual([]);
    }
    // History rows hold codes and ids, not names or notes either.
    const hist = JSON.stringify(await sys(() => getPrismaClient().conditionHistory.findMany()));
    for (const secret of [NAME, NOTE, WORD]) expect(hist).not.toContain(secret);
  });
});

describe('row-level security on the new tables', () => {
  it('a patient scope sees only its own rows; no scope sees none', async () => {
    const rec = await makeRecord(w.A, { type: 'consultation', items: [{ text: 'HTN' }, { text: 'Gout' }] });
    const k = await addCondition(w.A, { nameAsTyped: 'K' });
    const a = await addCondition(w.A, { nameAsTyped: 'A' });
    await post(w.A, `/conditions/suggestions/${rec.itemIds[0]}/link`, { conditionId: k.id });
    await post(w.A, `/conditions/suggestions/${rec.itemIds[1]}/dismiss`);
    await post(w.A, `/conditions/${k.id}/courses`, { courseId: await course(w.A) });
    await post(w.A, `/conditions/${a.id}/merge`, { intoId: k.id });
    const prisma = getPrismaClient();
    const count = (p: TestPatient | null) => {
      const f = async () => ({
        conditions: await prisma.condition.count(),
        wordings: await prisma.conditionWording.count(),
        recordLinks: await prisma.conditionRecordLink.count(),
        courseLinks: await prisma.conditionCourseLink.count(),
        history: await prisma.conditionHistory.count(),
        dismissals: await prisma.conditionSuggestionDismissal.count(),
        merges: await prisma.conditionMerge.count(),
      });
      return p ? asPatient(p, f) : f();
    };
    const mine = await count(w.A);
    expect(Object.values(mine).every((n) => n > 0)).toBe(true);
    expect(Object.values(await count(w.B)).every((n) => n === 0)).toBe(true);
    expect(Object.values(await count(null)).every((n) => n === 0)).toBe(true);
    // A write for another patient is refused by the policy.
    await expect(
      asPatient(w.B, () => prisma.condition.create({ data: { patientProfileId: w.A.patientProfileId, nameAsTyped: 'x', status: 'CURRENT', certainty: 'CONFIRMED' } })),
    ).rejects.toThrow();
  });
});
