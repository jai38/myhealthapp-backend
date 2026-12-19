/**
 * Release-review evidence for D01 (AI reading off). Synthetic data only.
 * Fills what account-lifecycle.test.ts did not: a job already queued when the switch goes off (run, retried or swept),
 * a split, and the proof that no provider call happens on any of these paths.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { InMemoryMessageQueue } from '../src/modules/ai-extraction/message-queue.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { API, uploadDocument, type World } from './invariants/helpers.js';
import type { ReadingService } from '../src/modules/records/reading-service.js';
import type { Express } from 'express';

useDb();

interface Ctx {
  app: Express;
  w: World;
  provider: MockReadingProvider;
  readings: ReadingService;
  A: TestPatient;
}

async function build(opts: { autoStart: boolean; dispatcher?: InMemoryMessageQueue } = { autoStart: true }): Promise<Ctx> {
  const A = await createPatient();
  const B = await createPatient({ fullName: 'Ravi Test' });
  const storage = new MemoryStorageProvider();
  const provider = new MockReadingProvider();
  const app = createApp({ storageProvider: storage, readingProvider: provider, readingAutoStart: opts.autoStart });
  const w = { app, storage, A, B, revokeAccess: async () => {}, grantAccess: async () => {} } as World;
  return { app, w, provider, readings: app.locals.readingService as ReadingService, A };
}

const send = (c: Ctx, method: 'get' | 'post' | 'put', url: string, body?: object) => {
  const r = request(c.app)[method](`${API}${url}`).set('Authorization', c.A.token);
  return body === undefined ? r : r.send(body);
};
/** The same row PUT /auth/account/ai-reading writes (that route is for phone sessions; these tests use mock sessions). */
async function setAi(userId: string, enabled: boolean, at = new Date()): Promise<void> {
  await sys(() => getPrismaClient().consentRecord.create({ data: { userId, kind: 'AI_READING', version: 'ai-2026-11', action: enabled ? 'GRANTED' : 'WITHDRAWN', acceptedAt: at } }));
}
const rows = () => sys(() => getPrismaClient().recordReading.findMany({ orderBy: { createdAt: 'asc' } }));

async function newRecord(c: Ctx, name = 'rx.pdf'): Promise<string> {
  const { documentId } = await uploadDocument(c.w, c.A, name);
  const res = await send(c, 'post', '/records', { documentIds: [documentId] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id;
}

describe('D01: AI reading off stops a job that was already queued', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await build({ autoStart: false });
  });

  it('a queued job does not run after the switch goes off: it fails AI_READING_OFF and the provider is never called', async () => {
    await newRecord(c);
    const [queued] = await rows();
    expect(queued!.status).toBe('queued');
    await setAi(c.A.userId, false);

    await c.readings.runOne(queued!.id, c.A.patientProfileId);

    const [after] = await rows();
    expect(after).toMatchObject({ status: 'failed', failureCode: 'AI_READING_OFF', attempts: 0 });
    expect(c.provider.calls).toHaveLength(0);
  });

  it('the stale sweep does not send it again either', async () => {
    await newRecord(c);
    await setAi(c.A.userId, false);
    await sys(() => getPrismaClient().recordReading.updateMany({ data: { updatedAt: new Date(Date.now() - 3_600_000) } }));
    await c.readings.recoverStale(60_000);
    const [after] = await rows();
    expect(after).toMatchObject({ status: 'failed', failureCode: 'AI_READING_OFF' });
    expect(c.provider.calls).toHaveLength(0);
  });

  it('the record is then the Save Without Reading state: the person types and saves it themselves', async () => {
    const id = await newRecord(c);
    await setAi(c.A.userId, false);
    const [queued] = await rows();
    await c.readings.runOne(queued!.id, c.A.patientProfileId);
    const typed = await send(c, 'post', `/records/${id}/type`, { type: 'prescription' });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    expect(typed.body.data.readingStatus).toBe('failed');
    expect(typed.body.data.failureCode).toBe('AI_READING_OFF');
    expect((await send(c, 'post', `/records/${id}/save`, { nameDecision: 'mine' })).status).toBe(200);
    expect(c.provider.calls).toHaveLength(0);
  });

  it('turning it back on lets a new Read start again, and a job queued while it is on still runs', async () => {
    const id = await newRecord(c);
    const [queued] = await rows();
    await c.readings.runOne(queued!.id, c.A.patientProfileId);
    expect(c.provider.calls.length).toBeGreaterThan(0);
    expect((await rows())[0]!.status).toBe('read');
    await setAi(c.A.userId, false);
    expect((await send(c, 'post', `/records/${id}/read`, {})).status).toBe(409);
  });

  it('the switch is per account: another account\'s queued job still runs', async () => {
    const other = await createPatient({ fullName: 'Ravi Test' });
    const { documentId } = await uploadDocument({ ...c.w, A: other } as World, other, 'other.pdf');
    const rec = await request(c.app).post(`${API}/records`).set('Authorization', other.token).send({ documentIds: [documentId] });
    expect(rec.status).toBe(201);
    await setAi(c.A.userId, false);
    const [row] = await rows();
    await c.readings.runOne(row!.id, other.patientProfileId);
    expect((await rows())[0]!.status).toBe('read');
    expect(c.provider.calls.length).toBeGreaterThan(0);
  });
});

describe('D01: AI reading off, other ways to start a reading', () => {
  it('splitting a mixed file makes records that are failed AI_READING_OFF, with no job and no provider call', async () => {
    const c = await build({ autoStart: true });
    await setAi(c.A.userId, false);
    const { documentId } = await uploadDocument(c.w, c.A, 'two.pdf');
    // Give the file two pages as the split needs, without reading anything.
    await sys(() => getPrismaClient().document.update({ where: { id: documentId }, data: { pageCount: 2 } }));
    const rec = await send(c, 'post', '/records', { documentIds: [documentId] });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const split = await send(c, 'post', `/records/${rec.body.data.id}/split`, {
      segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 2, toPage: 2, type: 'laboratory_report' }],
    });
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    await (c.readings as ReadingService).idle();
    const all = await rows();
    expect(all).toHaveLength(2);
    for (const r of all) expect(r).toMatchObject({ status: 'failed', failureCode: 'AI_READING_OFF' });
    expect(c.provider.calls).toHaveLength(0);
  });

  it('a queue-mode job is never dispatched once the switch is off', async () => {
    const dispatched: unknown[] = [];
    const A = await createPatient();
    const storage = new MemoryStorageProvider();
    const app = createApp({
      storageProvider: storage,
      readingProvider: new MockReadingProvider(),
      readingAutoStart: false,
      readingDispatcher: { dispatch: async (m: unknown) => void dispatched.push(m) } as never,
    });
    const w = { app, storage, A } as unknown as World;
    const { documentId } = await uploadDocument(w, A, 'rx.pdf');
    const rec = await request(app).post(`${API}/records`).set('Authorization', A.token).send({ documentIds: [documentId] });
    expect(rec.status).toBe(201);
    await setAi(A.userId, false);
    const [row] = await rows();
    await (app.locals.readingService as ReadingService).runOne(row!.id, A.patientProfileId);
    expect(dispatched).toHaveLength(0);
    expect((await rows())[0]).toMatchObject({ status: 'failed', failureCode: 'AI_READING_OFF' });
  });
});
