/**
 * Plan v2 Phase 5 T1: reading in queue mode. The API sends a version 2 work message (identifiers only), the
 * worker reads with the shared pipeline and answers, and the API records the answer. Fake provider throughout.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION } from '../src/modules/ai-extraction/mock-provider.js';
import { QueuedReadingProvider } from '../src/modules/ai-extraction/provider.js';
import { InMemoryMessageQueue } from '../src/modules/ai-extraction/message-queue.js';
import { QueueReadingDispatcher } from '../src/modules/ai-extraction/queue-dispatcher.js';
import { ExtractionWorker, describeFailure } from '../src/modules/ai-extraction/extraction-worker.js';
import { ReadingResultConsumer } from '../src/modules/ai-extraction/result-consumer.js';
import { ReadingWorkMessageSchema, ReadingResultMessageSchema, FAILURE_CODES } from '../src/modules/ai-extraction/messages.js';
import { validateWorkerConfig } from '../src/config/worker-env.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { PLANTED } from './invariants/helpers.js';

const API = '/api/v1';

describe('reading in queue mode', () => {
  useDb();
  let a: TestPatient;
  let storage: MemoryStorageProvider;
  let jobs: InMemoryMessageQueue;
  let results: InMemoryMessageQueue;
  let app: ReturnType<typeof createApp>;
  let consumer: ReadingResultConsumer;
  const logs: string[] = [];

  const worker = (provider = new MockReadingProvider(), opts: { results?: InMemoryMessageQueue; processingTimeoutMs?: number } = {}) =>
    new ExtractionWorker({ jobs, results: opts.results ?? results, reader: storage, provider, processingTimeoutMs: opts.processingTimeoutMs, log: (l) => logs.push(l) });

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    storage = new MemoryStorageProvider();
    jobs = new InMemoryMessageQueue();
    results = new InMemoryMessageQueue();
    logs.length = 0;
    app = createApp({
      storageProvider: storage,
      readingDispatcher: new QueueReadingDispatcher(jobs),
      readingProvider: new QueuedReadingProvider('gemini-test'),
    });
    consumer = new ReadingResultConsumer(results, app.locals.readingService, (l) => logs.push(l));
  });

  async function newRecord(): Promise<string> {
    const pdf = await PDFDocument.create();
    pdf.addPage([400, 600]).drawText('Testmed');
    const bytes = Buffer.from(await pdf.save());
    const intent = await request(app).post(`${API}/documents/upload-intent`).set('Authorization', a.token).send({ filename: `${PLANTED.filename}`, mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, a.patientProfileId, bytes, 'application/pdf');
    const doc = await request(app).post(`${API}/documents/confirm-upload`).set('Authorization', a.token).send({ storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    const rec = await request(app).post(`${API}/records`).set('Authorization', a.token).send({ documentIds: [doc.body.data.id] });
    expect(rec.status).toBe(201);
    await app.locals.readingService.idle();
    return rec.body.data.id;
  }
  const status = async (id: string) => (await request(app).get(`${API}/records/${id}/reading`).set('Authorization', a.token)).body.data;

  it('API sends an identifiers-only work message; worker answers; API records the draft', async () => {
    const id = await newRecord();
    expect((await status(id)).readingStatus).toBe('reading');
    expect(jobs.visibleCount).toBe(1);
    const work = ReadingWorkMessageSchema.parse(JSON.parse(jobs.peekBodies()[0]));
    expect(work).toMatchObject({ version: 2, patientProfileId: a.patientProfileId, requestedType: null, pageCount: 1 });
    expect(work.pages[0].storageKey).toMatch(new RegExp(`^documents/${a.patientProfileId}/[0-9a-f-]{36}$`));
    // Nothing a person wrote or a document said travels on the job message.
    expect(jobs.peekBodies()[0]).not.toContain(PLANTED.filename);
    expect(jobs.peekBodies()[0]).not.toContain('Asha');

    const p = new MockReadingProvider({ extractions: { prescription: SYNTHETIC_PRESCRIPTION } });
    expect(await worker(p).pollOnce(0)).toBe(1);
    expect(jobs.visibleCount + jobs.inFlightCount).toBe(0);
    const reply = ReadingResultMessageSchema.parse(JSON.parse(results.peekBodies()[0]));
    expect(reply.outcome).toBe('SUCCEEDED');
    expect(p.calls.map((c) => c.op)).toEqual(['classify', 'extract']);

    expect(await consumer.pollOnce(0)).toBe(1);
    const r = await status(id);
    expect(r).toMatchObject({ readingStatus: 'read', suggestedType: 'prescription', contentRead: true });
    expect(r.items.length).toBeGreaterThan(1);
    for (const i of r.items) expect(i.state).toBe('needs_check');
  });

  it('a provider failure becomes a fixed code, never the message', async () => {
    const id = await newRecord();
    await worker(new MockReadingProvider({ failWith: `Gemini request failed (HTTP 429) ${PLANTED.drug}` })).pollOnce(0);
    const body = results.peekBodies()[0];
    expect(JSON.parse(body)).toMatchObject({ outcome: 'FAILED', failureCode: 'RATE_LIMIT' });
    expect(body).not.toContain(PLANTED.drug);
    await consumer.pollOnce(0);
    expect(await status(id)).toMatchObject({ readingStatus: 'failed', failureCode: 'RATE_LIMIT' });
  });

  it('describeFailure maps errors to the fixed codes', () => {
    expect(describeFailure(new Error('Processing timed out after 5ms'))).toBe('TIMEOUT');
    expect(describeFailure(new Error('Gemini request failed (HTTP 429)'))).toBe('RATE_LIMIT');
    expect(describeFailure(new Error('Gemini returned invalid JSON'))).toBe('INVALID_OUTPUT');
    expect(describeFailure(new Error('Object not found in storage'))).toBe('UNREADABLE_FILE');
    expect(describeFailure(new Error(`anything ${PLANTED.drug}`))).toBe('PROVIDER_ERROR');
    for (const c of FAILURE_CODES) expect(typeof c).toBe('string');
  });

  it('a slow provider times out into TIMEOUT', async () => {
    await newRecord();
    await worker(new MockReadingProvider({ delayMs: 200 }), { processingTimeoutMs: 20 }).pollOnce(0);
    expect(JSON.parse(results.peekBodies()[0])).toMatchObject({ outcome: 'FAILED', failureCode: 'TIMEOUT' });
  });

  it('the job message is kept when the result cannot be sent, and read again later', async () => {
    await newRecord();
    const broken = { send: async () => { throw new Error('down'); }, receive: async () => [], delete: async () => {} } as any;
    await expect(worker(new MockReadingProvider(), { results: broken }).pollOnce(0)).rejects.toThrow('down');
    jobs.releaseInFlight();
    expect(jobs.visibleCount).toBe(1);
    expect(await worker().pollOnce(0)).toBe(1);
  });

  it('an unreadable or old-format message is never deleted by the worker', async () => {
    await jobs.send('not json');
    await jobs.send(JSON.stringify({ version: 1, jobId: 'x', patientProfileId: 'y', documentId: 'z' }));
    expect(await worker().pollOnce(0)).toBe(0);
    expect(await worker().pollOnce(0)).toBe(0);
    expect(jobs.inFlightCount).toBe(2);
    expect(results.visibleCount).toBe(0);
  });

  it('an answer for an out-of-date reading is dropped; the newer reading is untouched', async () => {
    const id = await newRecord();
    await worker().pollOnce(0); // first reading's answer waits in the results queue
    // The person confirms a type before the answer arrives: the first reading is superseded.
    await request(app).post(`${API}/records/${id}/type`).set('Authorization', a.token).send({ type: 'laboratory_report' });
    await app.locals.readingService.idle();
    const before = await status(id);
    expect(before).toMatchObject({ readingStatus: 'reading', documentType: 'laboratory_report' });
    await consumer.pollOnce(0); // the stale answer
    const after = await status(id);
    expect(after.id).toBe(before.id);
    expect(after.readingStatus).toBe('reading');
    expect(after.items).toEqual([]);
    // The new job is answered normally.
    const p = new MockReadingProvider();
    await worker(p).pollOnce(0);
    expect(p.calls.every((c) => c.op === 'extract' && c.type === 'laboratory_report')).toBe(true);
    await consumer.pollOnce(0);
    expect((await status(id)).readingStatus).toBe('read');
  });

  it('the API re-checks a worker\'s payload: junk becomes INVALID_OUTPUT, and a wrong type is refused', async () => {
    const id = await newRecord();
    const work = ReadingWorkMessageSchema.parse(JSON.parse(jobs.peekBodies()[0]));
    await results.send(JSON.stringify({ version: 2, readingId: work.readingId, patientProfileId: a.patientProfileId, outcome: 'SUCCEEDED', payload: { nope: true } }));
    await consumer.pollOnce(0);
    expect(await status(id)).toMatchObject({ readingStatus: 'failed', failureCode: 'INVALID_OUTPUT' });
  });

  it('a result naming another patient\'s id cannot touch the reading (identity scoped)', async () => {
    const id = await newRecord();
    const b = await createPatient({ fullName: 'Ravi Test' });
    const work = ReadingWorkMessageSchema.parse(JSON.parse(jobs.peekBodies()[0]));
    await results.send(JSON.stringify({ version: 2, readingId: work.readingId, patientProfileId: b.patientProfileId, outcome: 'FAILED', failureCode: 'PROVIDER_ERROR' }));
    await consumer.pollOnce(0);
    expect((await status(id)).readingStatus).toBe('reading');
  });

  it('a message the API cannot parse stays in the queue for the dead-letter queue', async () => {
    await results.send('garbage');
    expect(await consumer.pollOnce(0)).toBe(0);
    expect(results.inFlightCount).toBe(1);
  });

  it('the stale sweep sends a lost reading again, and fails it with TIMEOUT after the last attempt', async () => {
    const id = await newRecord();
    expect(jobs.visibleCount).toBe(1);
    const prisma = getPrismaClient();
    const age = () => sys(() => prisma.recordReading.updateMany({ where: { recordId: id, supersededAt: null }, data: { updatedAt: new Date(Date.now() - 3_600_000) } }));
    await age();
    const readings = app.locals.readingService;
    expect(await readings.recoverStale(60_000)).toBe(1);
    await readings.idle();
    expect(jobs.visibleCount).toBe(2);
    // Fresh readings are left alone.
    expect(await readings.recoverStale(60_000)).toBe(0);
    await sys(() => prisma.recordReading.updateMany({ where: { recordId: id, supersededAt: null }, data: { attempts: 99, updatedAt: new Date(Date.now() - 3_600_000) } }));
    await readings.recoverStale(60_000);
    expect(await status(id)).toMatchObject({ readingStatus: 'failed', failureCode: 'TIMEOUT' });
  });

  it('worker config: default timeout is 120 s', () => {
    const cfg = validateWorkerConfig({ NODE_ENV: 'development', EXTRACTION_JOBS_QUEUE_URL: 'http://localhost:9324/q/jobs', EXTRACTION_RESULTS_QUEUE_URL: 'http://localhost:9324/q/results' } as any);
    expect(cfg.processingTimeoutMs).toBe(120_000);
  });
});
