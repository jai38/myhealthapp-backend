/**
 * T7-04: one scoped transaction for a group of queries (inOneScope). Isolation must be what it was with a transaction per
 * query: each request sees only its own patient, however requests overlap, and nothing is left on a pooled connection.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { getBasePrismaClient, getPrismaClient, inOneScope, runTransaction } from '../src/modules/persistence/database.js';
import { runAsPatient, runAsSystem } from '../src/modules/persistence/patient-context.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const later = () => new Promise((r) => setTimeout(r, Math.random() * 10));

describe('T7-04: scope set once per group of queries', () => {
  useDb();
  let a: TestPatient;
  let b: TestPatient;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Nila Test' });
    for (const [p, name] of [[a, 'Testmed A'], [b, 'Testmed B']] as const) {
      await sys(() => getPrismaClient().course.create({ data: { patientProfileId: p.patientProfileId, kind: 'medicine', nameAsWritten: name } }));
      await sys(() =>
        getPrismaClient().measurement.create({
          data: { patientProfileId: p.patientProfileId, type: 'WEIGHT', valueText: p === a ? '61' : '72', unit: 'kg', takenAt: new Date('2026-12-01T06:00:00Z') },
        }),
      );
    }
  });

  /** What the guard does for a request, then a group of unfiltered reads with gaps between them. */
  const readAll = (p: TestPatient) =>
    runAsPatient(
      p.patientProfileId,
      () =>
        inOneScope(getPrismaClient(), async () => {
          const prisma = getPrismaClient();
          const first = await prisma.course.findMany();
          await later();
          const [second, profiles] = await Promise.all([prisma.course.findMany(), prisma.patientProfile.findMany()]);
          return [...first, ...second].map((c) => c.nameAsWritten).concat(profiles.map((x) => x.fullName));
        }),
      p.userId,
    );

  it('overlapping groups for two patients each see only their own rows', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? readAll(b) : readAll(a))));
    results.forEach((names, i) => {
      expect(new Set(names)).toEqual(new Set(i % 2 ? ['Testmed B', 'Nila Test'] : ['Testmed A', 'Asha Test']));
    });
    // Nothing stayed on the pooled connections: a query with no context sees no patient rows.
    const bare = await Promise.all(Array.from({ length: 10 }, () => getBasePrismaClient().course.findMany()));
    expect(bare.flat()).toEqual([]);
  });

  it('another scope opened inside a group never runs on the group\'s transaction', async () => {
    await runAsPatient(a.patientProfileId, () =>
      inOneScope(getPrismaClient(), async () => {
        const prisma = getPrismaClient();
        const other = await runAsPatient(b.patientProfileId, async () => await prisma.course.findMany(), b.userId);
        expect(other.map((c) => c.nameAsWritten)).toEqual(['Testmed B']);
        const all = await runAsSystem(async () => await prisma.course.findMany());
        expect(all).toHaveLength(2);
        expect((await prisma.course.findMany()).map((c) => c.nameAsWritten)).toEqual(['Testmed A']);
        // A write transaction inside joins the group, with the same scope.
        const inside = await runTransaction(prisma, (tx) => tx.course.findMany());
        expect(inside.map((c) => c.nameAsWritten)).toEqual(['Testmed A']);
      }),
      a.userId,
    );
  });

  it('refuses a patient and user pair that are not linked, before anything runs', async () => {
    let ran = false;
    await expect(
      runAsPatient(b.patientProfileId, () => inOneScope(getPrismaClient(), async () => { ran = true; }), a.userId),
    ).rejects.toThrow(/app_set_scope_denied/);
    expect(ran).toBe(false);
  });

  it('a group with no context sees nothing', async () => {
    expect(await inOneScope(getPrismaClient(), async () => await getPrismaClient().course.findMany())).toEqual([]);
  });

  it('concurrent requests from two users never see each other, on every grouped route', async () => {
    const app = createApp();
    const paths = ['/today', '/courses', '/notifications', '/records/summary', '/measurements', '/measurements/history?type=WEIGHT&range=ALL'];
    const calls = paths.flatMap((path) =>
      [a, b, a, b].map(async (p) => ({ p, path, res: await request(app).get(`/api/v1${path}`).set('Authorization', p.token) })),
    );
    for (const { p, path, res } of await Promise.all(calls)) {
      expect(res.status, path).toBe(200);
      const body = JSON.stringify(res.body);
      expect(body, path).not.toContain(p === a ? 'Testmed B' : 'Testmed A');
      expect(body, path).not.toContain(p === a ? b.patientProfileId : a.patientProfileId);
      if (path === '/measurements') expect(res.body.data.types.map((t: any) => t.latest.value)).toEqual([p === a ? '61' : '72']);
      if (path === '/courses') expect(res.body.data.counts.history).toBe(1);
    }
    const [theirs] = await sys(() => getPrismaClient().course.findMany({ where: { patientProfileId: b.patientProfileId } }));
    expect((await request(app).get(`/api/v1/courses/${theirs!.id}`).set('Authorization', a.token)).status).toBe(404);
  });

  it('GET /measurements: the latest pulse may be the one typed with a blood pressure', async () => {
    const app = createApp();
    const add = (data: { type: string; valueText: string; unit: string; takenAt: Date; pulseText?: string }) =>
      sys(() => getPrismaClient().measurement.create({ data: { patientProfileId: a.patientProfileId, ...data } }));
    await add({ type: 'PULSE', valueText: '70', unit: 'beats/min', takenAt: new Date('2026-12-02T06:00:00Z') });
    await add({ type: 'BLOOD_PRESSURE', valueText: '120/80', pulseText: '82', unit: 'mmHg', takenAt: new Date('2026-12-03T06:00:00Z') });
    await add({ type: 'BLOOD_PRESSURE', valueText: '118/76', unit: 'mmHg', takenAt: new Date('2026-12-04T06:00:00Z') });
    const res = await request(app).get('/api/v1/measurements').set('Authorization', a.token);
    const by = Object.fromEntries(res.body.data.types.map((t: any) => [t.type, [t.count, t.latest.value]]));
    expect(by).toEqual({ BLOOD_PRESSURE: [2, '118/76'], PULSE: [2, '82'], WEIGHT: [1, '61'] });
  });

  it('the bell tidies old items at most once an hour, not on every poll', async () => {
    let now = new Date();
    const app = createApp({ now: () => now });
    const old = () =>
      sys(() =>
        getPrismaClient().notification.create({
          data: { patientProfileId: a.patientProfileId, type: 'account_restored', groupKind: 'updates', dedupeKey: `old:${Math.random()}`, createdAt: new Date(now.getTime() - 100 * 86_400_000) },
        }),
      );
    const count = () => sys(() => getPrismaClient().notification.count({ where: { patientProfileId: a.patientProfileId } }));
    const poll = () => request(app).get('/api/v1/notifications').set('Authorization', a.token).expect(200);
    await old();
    await poll();
    expect(await count()).toBe(0);
    await old();
    const res = await poll();
    expect(await count()).toBe(1);
    expect(res.body.data.updates).toEqual([]); // still not shown
    now = new Date(now.getTime() + 3_600_001);
    await poll();
    expect(await count()).toBe(0);
  });
});
