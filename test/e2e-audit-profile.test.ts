import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sys, useDb } from './support/db.js';
import { API, buildFamilyWorld, nextPhone } from './support/family-world.js';

/** Regressions for the December end-to-end run: Activity (T07-09 follow-up) and caching (T15-01). Synthetic data only. */

describe('a manager’s actions reach the owner’s Activity', () => {
  useDb();

  it('records, conditions, readings, allergies, implants and the Emergency card, and nobody else’s Activity', async () => {
    const w = buildFamilyWorld();
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const ravi = await w.signIn(nextPhone(), { name: 'Ravi Test' });
    await w.link(asha, mom, 'FULL');
    const record = await sys(() => getPrismaClient().healthRecord.create({ data: { patientProfileId: mom.pid } }));

    const as = async (method: 'post' | 'put' | 'patch', url: string, body: unknown, status: number) => {
      const res = await w.api(method, `${API}${url}`, asha, body, mom.pid);
      expect(res.status, `${method} ${url} ${JSON.stringify(res.body)}`).toBe(status);
    };
    await as('patch', `/records/${record.id}`, { title: 'Synthetic title' }, 200);
    await as('post', '/conditions', { nameAsTyped: 'Testcond', status: 'CURRENT', certainty: 'CONFIRMED' }, 201);
    await as('post', '/measurements', { type: 'PULSE', value: 70, unit: 'beats/min', takenAt: '2026-12-18T08:00:00Z' }, 201);
    await as('post', '/patient/allergies', { allergenAsTyped: 'Latex' }, 201);
    await as('post', '/patient/implants', { name: 'Stent' }, 201);
    await as('post', '/patient/emergency-card/reviewed', {}, 200);

    const expected = ['HEALTH_RECORD_RENAMED', 'CONDITION_CREATED', 'MEASUREMENT_CREATED', 'ALLERGY_CREATED', 'IMPLANT_CREATED', 'EMERGENCY_CARD_REVIEWED'];
    const activity = async (who: typeof mom) => (await w.api('get', `${API}/family/access/activity?limit=100`, who)).body.data as Array<{ actorId: string; action: string }>;
    const owners = (await activity(mom)).filter((r) => r.actorId === asha.userId).map((r) => r.action);
    expect(owners).toEqual(expect.arrayContaining(expected));
    for (const other of [ravi, asha]) {
      expect((await activity(other)).map((r) => r.action).filter((a) => expected.includes(a))).toEqual([]);
    }
    // Ids and codes only (rule 8).
    const rows = JSON.stringify(await sys(() => getPrismaClient().auditEvent.findMany()));
    for (const word of ['Testcond', 'Latex', 'Stent', 'Synthetic title']) expect(rows).not.toContain(word);
  });
});

describe('API replies are never cached (T15-01)', () => {
  it('sets no-store on token, link and error replies', async () => {
    const app = createApp();
    for (const [method, url] of [
      ['post', '/auth/otp/verify'],
      ['post', '/auth/second-factor'],
      ['post', '/auth/refresh'],
      ['post', '/documents/upload-intent'],
      ['get', '/documents/00000000-0000-0000-0000-000000000000/signed-url'],
      ['get', '/records/00000000-0000-0000-0000-000000000000/pages/00000000-0000-0000-0000-000000000000/render'],
    ] as const) {
      const res = await request(app)[method](`${API}${url}`);
      expect(res.headers['cache-control'], url).toBe('no-store');
      expect(res.headers.pragma, url).toBe('no-cache');
    }
  });
});
