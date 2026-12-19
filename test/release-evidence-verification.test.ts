/**
 * Release-review evidence for V01 (verification gates). Everything runs through the real HTTP routes and the real
 * reading rules, with the fake reading provider. Synthetic data only ("Asha Test", "Testmed A 500 mg").
 *
 * What these add to reading.test.ts, reconcile.test.ts, measurements.test.ts and emergency-card.test.ts:
 *  - bulk confirm, end to end: unclear and unable values are skipped, and only what it confirmed reaches trends;
 *  - bulk confirm leaves lab-flagged and critical-note values for one-by-one review (decision V01-a);
 *  - an edit after a check reopens the item and takes it out of trends again;
 *  - a track decision on an unchecked medicine line makes no course and no reminder;
 *  - re-reading: what is kept and what is dropped, and that nothing is silently lost;
 *  - "Not mine" takes the record out of every feature that reads records.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION } from '../src/modules/ai-extraction/mock-provider.js';
import { sys, useDb } from './support/db.js';
import { API, buildWorld, uploadDocument, type World } from './invariants/helpers.js';
import type { ReadingService } from '../src/modules/records/reading-service.js';

useDb();

const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });
const resultItem = (name: string, result: string, extra: Record<string, unknown> = {}, flag?: string, critical?: string) => ({
  group: 'results', kind: 'result', section: 'Haematology', page: 1, box: null, line: `${name} ${result}`,
  fields: {
    testName: f(name),
    result: f(result, extra),
    unit: f('g/dL'),
    ...(flag ? { flag: f(flag) } : {}),
    ...(critical ? { criticalNote: f(critical) } : {}),
  },
});
const LAB = {
  sections: { results: 'found' },
  items: [
    { group: 'details', kind: 'details', page: 1, box: null, line: 'Testlab', fields: { labName: f('Testlab'), nameOnDocument: f('Asha Test'), collectedDate: f('12/10/2026', { value: '2026-10-12' }) } },
    resultItem('Clear test', '13.0'),
    resultItem('Smudged test', '1?.2', { unclear: true }),
    resultItem('Flagged low test', '9.1', {}, 'L'),
    resultItem('Critical test', '4.0', {}, 'LL', 'Critical value, call doctor'),
  ],
};

describe('V01: bulk confirm, trends, reopen and re-read', () => {
  let w: World;
  let provider: MockReadingProvider;
  const idle = () => (w.app.locals.readingService as ReadingService).idle();
  const get = (url: string, token = w.A.token) => request(w.app).get(`${API}${url}`).set('Authorization', token);
  const post = (url: string, body: object = {}, token = w.A.token) => request(w.app).post(`${API}${url}`).set('Authorization', token).send(body);
  const patch = (url: string, body: object) => request(w.app).patch(`${API}${url}`).set('Authorization', w.A.token).send(body);

  beforeEach(async () => {
    provider = new MockReadingProvider({ extractions: { laboratory_report: LAB, prescription: SYNTHETIC_PRESCRIPTION } });
    w = await buildWorld(provider);
  });

  async function newRecord(type: 'laboratory_report' | 'prescription'): Promise<string> {
    const { documentId } = await uploadDocument(w, w.A, `${type}.pdf`);
    const rec = await post('/records', { documentIds: [documentId] });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    await idle();
    const typed = await post(`/records/${rec.body.data.id}/type`, { type });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    await idle();
    return rec.body.data.id;
  }
  const items = async (id: string) => (await get(`/records/${id}/reading`)).body.data.items as any[];
  const byName = (list: any[], name: string) => list.find((i) => i.fields.some((x: any) => x.key === 'testName' && x.value === name || x.asWritten === name));
  const labNames = async (): Promise<string[]> => (await get('/measurements/lab')).body.data.tests.map((t: any) => t.name);

  it('bulk confirm skips an unclear value, confirms the clear ones, and only the confirmed reach lab trends (rules 10, 13)', async () => {
    const id = await newRecord('laboratory_report');
    const before = await items(id);
    expect(before.every((i) => i.state === 'needs_check')).toBe(true);
    expect(await labNames()).toEqual([]);

    const res = await post(`/records/${id}/reading/groups/results/confirm`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const smudged = byName(before, 'Smudged test');
    expect(res.body.data.skippedItemIds).toContain(smudged.id);
    expect(res.body.data.confirmedItemIds).not.toContain(smudged.id);

    // Save, then look where trends read from.
    expect((await post(`/records/${id}/save`, { nameDecision: 'mine' })).status).toBe(200);
    const names = await labNames();
    expect(names).toContain('Clear test');
    expect(names).not.toContain('Smudged test');
    // The skipped item is still waiting for the person, and the record is not "verified".
    const after = await items(id);
    expect(byName(after, 'Smudged test').state).toBe('needs_check');
    expect((await get(`/records/${id}`)).body.data.verificationStatus).not.toBe('verified');
  });

  it('bulk confirm leaves an item marked "unable to verify" alone', async () => {
    const id = await newRecord('laboratory_report');
    const clear = byName(await items(id), 'Clear test');
    expect((await post(`/records/${id}/reading/items/${clear.id}/unable`, { fields: ['result'] })).status).toBe(200);
    const res = await post(`/records/${id}/reading/groups/results/confirm`);
    expect(res.body.data.skippedItemIds).toContain(clear.id);
    expect(byName(await items(id), 'Clear test').state).toBe('unable_to_verify');
    await post(`/records/${id}/save`, { nameDecision: 'mine' });
    expect(await labNames()).not.toContain('Clear test');
  });

  // Decision V01-a: flagged (H, L, HH, LL, any abnormal flag) and critical-note values are confirmed one by one.
  it('bulk confirm does not confirm a lab-flagged value', async () => {
    const id = await newRecord('laboratory_report');
    const list = await items(id);
    const flagged = byName(list, 'Flagged low test');
    const res = await post(`/records/${id}/reading/groups/results/confirm`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.skippedItemIds).toContain(flagged.id);
    expect(res.body.data.confirmedItemIds).not.toContain(flagged.id);
    expect(byName(await items(id), 'Flagged low test').state).toBe('needs_check');
  });

  it('bulk confirm does not confirm a critical note, and skips exactly the unclear, flagged and critical ones', async () => {
    const id = await newRecord('laboratory_report');
    const list = await items(id);
    const res = await post(`/records/${id}/reading/groups/results/confirm`);
    const critical = byName(list, 'Critical test');
    expect(res.body.data.skippedItemIds).toContain(critical.id);
    expect(res.body.data.confirmedItemIds).not.toContain(critical.id);
    expect(byName(await items(id), 'Critical test').state).toBe('needs_check');
    expect([...res.body.data.skippedItemIds].sort()).toEqual(
      [byName(list, 'Smudged test').id, byName(list, 'Flagged low test').id, critical.id].sort(),
    );
  });

  it('bulk confirm still confirms a clear, unflagged value', async () => {
    const id = await newRecord('laboratory_report');
    const list = await items(id);
    const res = await post(`/records/${id}/reading/groups/results/confirm`);
    expect(res.body.data.confirmedItemIds).toContain(byName(list, 'Clear test').id);
    expect(byName(await items(id), 'Clear test').state).toBe('confirmed');
  });

  it('a flagged or critical value can still be confirmed one by one', async () => {
    const id = await newRecord('laboratory_report');
    await post(`/records/${id}/reading/groups/results/confirm`);
    const list = await items(id);
    for (const name of ['Flagged low test', 'Critical test']) {
      const item = byName(list, name);
      const one = await post(`/records/${id}/reading/items/${item.id}/confirm`);
      expect(one.status, JSON.stringify(one.body)).toBe(200);
      expect(byName(await items(id), name).state).toBe('confirmed');
    }
  });

  it('a medicine group has no bulk confirm at all: each medicine is checked one by one', async () => {
    const id = await newRecord('prescription');
    const res = await post(`/records/${id}/reading/groups/medicines/confirm`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('GROUP_CONFIRM_NOT_ALLOWED');
    for (const i of (await items(id)).filter((x) => x.group === 'medicines')) expect(i.state).toBe('needs_check');
  });

  it('editing a checked result reopens it and takes it out of lab trends until it is checked again', async () => {
    const id = await newRecord('laboratory_report');
    await post(`/records/${id}/reading/groups/results/confirm`);
    await post(`/records/${id}/save`, { nameDecision: 'mine' });
    expect(await labNames()).toContain('Clear test');

    const clear = byName(await items(id), 'Clear test');
    const edit = await patch(`/records/${id}/reading/items/${clear.id}`, { fields: { result: '14.5' } });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body.data.state).toBe('needs_check');
    expect(await labNames()).not.toContain('Clear test');

    expect((await post(`/records/${id}/reading/items/${clear.id}/confirm`)).status).toBe(200);
    const lab = (await get('/measurements/lab')).body.data.tests.find((t: any) => t.name === 'Clear test');
    expect(lab.latest.value).toBe('14.5');
  });

  it('a track decision on a medicine that was never checked is refused: no course, no schedule, no reminder, no dose', async () => {
    const id = await newRecord('prescription');
    expect((await post(`/records/${id}/save`, { nameDecision: 'mine' })).status).toBe(200);
    const data = (await get(`/records/${id}/reconcile`)).body.data;
    expect(data.medicines).toEqual([]);
    const notReady = data.notReady.filter((l: any) => l.name === 'Testmed A');
    expect(notReady).toHaveLength(1);
    expect(notReady[0].allowedDecisions).toEqual(['record_only', 'decide_later']);

    const attempt = await post(`/records/${id}/reconcile/confirm`, {
      idempotencyKey: 'v01-unchecked-track-0001',
      decisions: [{ lineId: notReady[0].lineId, decision: 'track', basis: notReady[0].basis, currentUse: 'yes', schedule: { times: ['09:00'], remindersOn: true } }],
    });
    expect(JSON.stringify(attempt.body.data?.results ?? attempt.body)).not.toMatch(/"status":"applied"/);
    const counts = await sys(async () => {
      const p = getPrismaClient();
      return { courses: await p.course.count(), versions: await p.scheduleVersion.count(), intakes: await p.intakeEntry.count(), notes: await p.notification.count({ where: { type: { in: ['course_ended'] } } }) };
    });
    expect(counts).toEqual({ courses: 0, versions: 0, intakes: 0, notes: 0 });
    expect((await get('/courses')).body.data.counts).toEqual({ scheduled: 0, paused: 0, history: 0 });
    expect(JSON.stringify((await get('/patient/emergency-card')).body.data)).not.toContain('Testmed');
  });

  describe('re-reading (RX-VER-06, "Read Again")', () => {
    it('is refused while checked or corrected items exist, and the corrections are untouched by the refusal', async () => {
      const id = await newRecord('laboratory_report');
      const clear = byName(await items(id), 'Clear test');
      expect((await patch(`/records/${id}/reading/items/${clear.id}`, { fields: { result: '14.5' } })).status).toBe(200);
      const callsBefore = provider.calls.length;
      const refused = await post(`/records/${id}/read`);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('READING_HAS_CHECKED_ITEMS');
      expect(provider.calls).toHaveLength(callsBefore);
      const kept = byName(await items(id), 'Clear test');
      expect(kept.fields.find((x: any) => x.key === 'result')).toMatchObject({ userValue: '14.5', value: '14.5', source: 'edited' });
    });

    /**
     * CURRENT BEHAVIOUR, pinned: when the person agrees to discard, the new reading starts from scratch, every item needs a
     * check again, and the earlier corrections are NOT carried over or compared (the review's "create a comparison, keep
     * corrections, highlight changes" is not built). The old reading and its field history stay in the database, superseded,
     * so nothing is destroyed. Whether to build a merge is a decision for the lead (see the evidence report).
     */
    it('PINNED, decision needed: with "discard", corrections are not carried into the new reading, but the old reading is kept superseded', async () => {
      const id = await newRecord('laboratory_report');
      const clear = byName(await items(id), 'Clear test');
      await patch(`/records/${id}/reading/items/${clear.id}`, { fields: { result: '14.5' } });
      const again = await post(`/records/${id}/read`, { discardChecked: true });
      expect(again.status).toBe(202);
      await idle();
      const fresh = await items(id);
      expect(fresh.every((i) => i.state === 'needs_check')).toBe(true);
      expect(byName(fresh, 'Clear test').fields.find((x: any) => x.key === 'result')).toMatchObject({ source: 'read', value: '13.0' });

      const old = await sys(() => getPrismaClient().recordReading.findMany({ where: { recordId: id, supersededAt: { not: null } }, include: { items: { include: { fields: true } } } }));
      expect(old.length).toBeGreaterThanOrEqual(1);
      const oldField = old.flatMap((r) => r.items).flatMap((i) => i.fields).find((x) => x.userValue === '14.5');
      expect(oldField).toMatchObject({ source: 'edited', userValue: '14.5' });
    });

    it('a re-read result is a draft again: it reaches no trend until checked', async () => {
      const id = await newRecord('laboratory_report');
      await post(`/records/${id}/reading/groups/results/confirm`);
      await post(`/records/${id}/save`, { nameDecision: 'mine' });
      expect(await labNames()).toContain('Clear test');
      expect((await post(`/records/${id}/read`, { discardChecked: true })).status).toBe(202);
      await idle();
      expect(await labNames()).toEqual([]);
    });
  });

  describe('"Not mine" (wrong person)', () => {
    it('takes the record out of every feature that reads records, and cannot be reached or saved afterwards', async () => {
      const id = await newRecord('laboratory_report');
      await post(`/records/${id}/reading/groups/results/confirm`);
      await post(`/records/${id}/save`, { nameDecision: 'mine' });
      expect(await labNames()).toContain('Clear test');
      const summaryBefore = (await get('/records/summary')).body.data;

      expect((await post(`/records/${id}/not-mine`)).status).toBe(204);

      expect(await labNames()).toEqual([]);
      expect((await get('/records')).body.data).toEqual([]);
      const summaryAfter = (await get('/records/summary')).body.data;
      expect(JSON.stringify(summaryAfter)).not.toBe(JSON.stringify(summaryBefore));
      expect(JSON.stringify(summaryAfter)).not.toContain(id);
      for (const url of [`/records/${id}`, `/records/${id}/reading`, `/records/${id}/reconcile`, `/records/${id}/tasks`, `/records/${id}/links`]) {
        expect((await get(url)).status, url).toBe(404);
      }
      expect((await post(`/records/${id}/save`, { nameDecision: 'mine' })).status).toBe(404);
      expect((await post(`/records/${id}/reading/groups/results/confirm`)).status).toBe(404);
      expect((await post(`/records/${id}/not-mine`)).status).toBe(404);
    });

    it('is the owner only: another patient gets 404 and the record stays', async () => {
      const id = await newRecord('laboratory_report');
      expect((await post(`/records/${id}/not-mine`, {}, w.B.token)).status).toBe(404);
      expect((await get(`/records/${id}`)).status).toBe(200);
    });

    it('a name that is not the profile name cannot be saved without the person saying "mine"', async () => {
      provider.config.extractions = { laboratory_report: { ...LAB, items: [{ ...LAB.items[0], fields: { ...(LAB.items[0] as any).fields, nameOnDocument: f('Mr. Someone Else') } }, ...LAB.items.slice(1)] } };
      const id = await newRecord('laboratory_report');
      const first = await post(`/records/${id}/save`);
      expect(first.body.data).toMatchObject({ saved: false, reason: 'needs_decision', nameMismatch: true });
      // Nothing from an unsaved, mismatched record reaches trends.
      expect(await labNames()).toEqual([]);
      expect((await post(`/records/${id}/not-mine`)).status).toBe(204);
    });
  });
});
