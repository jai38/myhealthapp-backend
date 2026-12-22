/**
 * T5-03: a condition merged into another one comes back to life when the kept condition is removed and later purged.
 *
 * Merge A into K: A keeps its row with merged_into_id = K (hidden). The person then removes K ("Ruled out"). Thirty days
 * later the retention sweep deletes K; the foreign key sets A.merged_into_id to NULL, so A is an active condition again:
 * in the Conditions list, on the emergency card and in the export summary. FAILS on main at 9b671c8.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { sweepDeleted } from '../../src/modules/account/retention-sweep.js';
import { createPatient, sys, useDb, type TestPatient } from '../support/db.js';

const API = '/api/v1';
const DAY = 86_400_000;

describe('T5-03 merged condition and the 30-day sweep', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    app = createApp({});
  });
  const post = (url: string, body: object = {}) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const get = (url: string) => request(app).get(`${API}${url}`).set('Authorization', a.token);

  it('a removed condition does not bring its merged duplicate back after the purge', async () => {
    const kept = await post('/conditions', { nameAsTyped: 'Testcondition', status: 'CURRENT', certainty: 'CONFIRMED' });
    expect(kept.status, JSON.stringify(kept.body)).toBe(201);
    const dup = await post('/conditions', { nameAsTyped: 'Testcondition two', status: 'CURRENT', certainty: 'CONFIRMED' });
    expect(dup.status, JSON.stringify(dup.body)).toBe(201);
    const merge = await post(`/conditions/${dup.body.data.id}/merge`, { intoId: kept.body.data.id });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    const removed = await post(`/conditions/${kept.body.data.id}/remove`, { reason: 'RULED_OUT' });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await get('/conditions')).body.data.current).toHaveLength(0);

    const out = await sweepDeleted({ prisma: getPrismaClient(), deleteObject: async () => undefined, now: () => new Date(Date.now() + 31 * DAY) });
    expect(out.itemsPurged).toBe(1);

    const after = await get('/conditions');
    const active = after.body.data.current;
    expect(active, 'the merged-away duplicate is active again').toHaveLength(0);
    const card = await get('/patient/emergency-card');
    expect(card.body.data.conditions.items).toHaveLength(0);
    const rows = await sys(() => getPrismaClient().condition.findMany({ where: { patientProfileId: a.patientProfileId, deletedAt: null, mergedIntoId: null } }));
    expect(rows).toHaveLength(0);
  });
});
