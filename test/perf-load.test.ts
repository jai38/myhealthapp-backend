/** T7-01, T7-06, T7-07: uploads under load, exports with a missing file, and a full server answering 503. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import { Prisma } from '@prisma/client';
import { createApp } from '../src/app.js';
import { createAuthMiddleware } from '../src/middleware/auth.js';
import { ServiceBusyError } from '../src/middleware/busy.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { Gate } from '../src/modules/documents/confirm-gate.js';
import { buildExportZip } from '../src/modules/account/export/builder.js';
import { MemoryExportStore, exportKey } from '../src/modules/account/export/export-store.js';
import { collectExport } from '../src/modules/account/export/collect.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { parserConcurrency, validateDocumentContent } from '../src/modules/storage/file-parser-validator.js';
import { createPatient, useDb, type TestPatient } from './support/db.js';

const pdf = async () => {
  const d = await PDFDocument.create();
  d.addPage([400, 600]);
  return Buffer.from(await d.save());
};
const busyError = () => new Prisma.PrismaClientKnownRequestError('timed out', { code: 'P2028', clientVersion: 'test' });

describe('T7-01: confirming uploads', () => {
  useDb();
  let patient: TestPatient;
  let storage: MemoryStorageProvider;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    parserConcurrency.reset();
    patient = await createPatient();
    storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage });
  });

  async function upload(buffer: Buffer): Promise<string> {
    const res = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', patient.token)
      .send({ filename: 'a.pdf', mimeType: 'application/pdf', fileSizeBytes: buffer.length })
      .expect(200);
    await storage.putObjectDirect(res.body.data.storageKey, buffer);
    return res.body.data.storageKey;
  }
  const confirm = (storageKey: string) =>
    request(app).post('/api/v1/documents/confirm-upload').set('Authorization', patient.token).send({ storageKey, mimeType: 'application/pdf' });

  it('20 confirms at once all succeed', async () => {
    const file = await pdf();
    const keys: string[] = [];
    for (let i = 0; i < 20; i += 1) keys.push(await upload(file));
    const results = await Promise.all(keys.map((k) => confirm(k)));
    expect(results.map((r) => r.status)).toEqual(keys.map(() => 201));
    expect(results[0]!.body.data.sha256Checksum).toBe(crypto.createHash('sha256').update(file).digest('hex'));
  });

  it('a busy parser answers 503 with Retry-After and leaves the upload to be confirmed again', async () => {
    const key = await upload(await pdf());
    const { maxConcurrent, maxQueue } = parserConcurrency;
    parserConcurrency.maxConcurrent = 0;
    parserConcurrency.maxQueue = 0;
    try {
      const res = await confirm(key);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('BUSY');
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      Object.assign(parserConcurrency, { maxConcurrent, maxQueue });
    }
    await confirm(key).expect(201);
  });

  it('a parse that runs out of time is not accepted, is retryable, and the next file still parses', async () => {
    const file = await pdf();
    const hung = await validateDocumentContent(file, 'application/pdf', 100, { _simulateHang: true });
    expect(hung).toMatchObject({ isValid: false, retryable: true });
    expect(await validateDocumentContent(file, 'application/pdf')).toMatchObject({ isValid: true, pageCount: 1 });
    const bad = await validateDocumentContent(Buffer.from('%PDF-corrupted'), 'application/pdf');
    expect(bad.isValid).toBe(false);
    expect(bad.retryable).toBeUndefined();
  });

  it('the gate runs a few at a time and refuses past its queue', async () => {
    const gate = new Gate(1, 1, 50);
    let release!: () => void;
    const first = gate.run(() => new Promise<void>((r) => (release = r)));
    const second = gate.run(async () => 'second');
    await expect(gate.run(async () => 'third')).rejects.toBeInstanceOf(ServiceBusyError);
    release();
    await first;
    await expect(second).resolves.toBe('second');
    // Waiting too long is busy too, and the place is not lost.
    const slow = gate.run(() => new Promise<void>((r) => (release = r)));
    await expect(gate.run(async () => 'late')).rejects.toBeInstanceOf(ServiceBusyError);
    release();
    await slow;
    await expect(gate.run(async () => 'after')).resolves.toBe('after');
  });
});

describe('T7-07: a full server says 503, never 500 or 401', () => {
  it('maps Prisma pool timeouts to 503 BUSY with Retry-After', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.get('/x', (_q, _s, next) => next(busyError()));
    app.use(errorHandler);
    const res = await request(app).get('/x');
    expect([res.status, res.body.error.code, res.headers['retry-after']]).toEqual([503, 'BUSY', '2']);
    log.mockRestore();
  });

  it('a pool timeout while checking the token is 503, so the app does not sign the person out', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.get('/x', createAuthMiddleware(undefined, async () => Promise.reject(busyError())), (_q, s) => void s.end());
    app.use(errorHandler);
    await request(app).get('/x').set('Authorization', 'Bearer anything').expect(503);
    log.mockRestore();
  });
});

describe('T7-06: an export whose stored file is missing', () => {
  useDb();

  it('fails the stream instead of stopping the process', async () => {
    const p = await createPatient();
    const data = await collectExport(getPrismaClient(), { userId: p.userId, patientProfileId: p.patientProfileId, includeGenetic: false, now: new Date() });
    data.files.push({ folder: 'record-1', name: 'page-1.png', storageKey: `documents/${p.patientProfileId}/${crypto.randomUUID()}` } as (typeof data.files)[number]);
    const zip = buildExportZip(data, async () => {
      throw new Error('Document not found in storage');
    });
    await expect(new MemoryExportStore().put(exportKey(p.patientProfileId, crypto.randomUUID()), p.patientProfileId, zip)).rejects.toThrow('Document not found');
  });
});
