/** End-to-end findings T14-01 (unknown body keys) and T14-02 (per-account write limit). */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createWriteLimiter } from '../src/middleware/write-limit.js';
import { envSchema } from '../src/config/env.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { createPatient, useDb } from './support/db.js';

describe('T14-01: unknown body keys are refused', () => {
  useDb();
  const id = () => crypto.randomUUID();
  const device = { installId: id(), name: 'Test phone', platform: 'android' };

  const publicBodies: [string, Record<string, unknown>][] = [
    ['/auth/otp/request', { phone: '+919900000001', installId: id(), termsVersion: '2026-11-terms-privacy-v1' }],
    ['/auth/otp/verify', { requestId: id(), code: '123456', device }],
    ['/auth/second-factor', { secondFactorToken: 't', recoveryCode: 'r' }],
    ['/auth/recover/start', { phone: '+919900000001', recoveryCode: 'r', installId: id() }],
    ['/auth/recover/request', { recoveryToken: 't', newPhone: '+919900000002', installId: id() }],
    ['/auth/recover/confirm', { recoveryToken: 't', requestId: id(), code: '123456', device }],
    ['/auth/refresh', { refreshToken: 'x' }],
    ['/auth/login', { email: 'asha@seed.ayoreni.test', password: 'password123' }],
    ['/auth/signup', { email: 'asha@seed.ayoreni.test', password: 'password123', termsVersion: 'v', healthDataConsentVersion: 'v' }],
  ];

  const unknownKey = (res: { status: number; body: any }) => {
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body.error.fields)).toContain('zzz');
  };

  it.each(publicBodies)('%s', async (path, body) => {
    unknownKey(await request(createApp()).post(`/api/v1${path}`).send({ ...body, zzz: 1 }));
  });

  it('refuses an unknown key inside device', async () => {
    unknownKey(await request(createApp()).post('/api/v1/auth/otp/verify').send({ requestId: id(), code: '123456', device: { ...device, zzz: 1 } }));
  });

  it('upload routes', async () => {
    const { token, patientProfileId } = await createPatient();
    const app = createApp({ storageProvider: new MemoryStorageProvider() });
    const post = (path: string, body: object) => request(app).post(`/api/v1/documents/${path}`).set('Authorization', token).send(body);
    unknownKey(await post('upload-intent', { filename: 'a.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, zzz: 1 }));
    unknownKey(await post('upload-intent', { filename: 'a.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, patientProfileId, zzz: 1 }));
    unknownKey(await post('confirm-upload', { storageKey: `documents/${patientProfileId}/${id()}`, zzz: 1 }));
  });
});

describe('T14-02: per-account write limit', () => {
  useDb();

  it('answers 429 with retryAfterSeconds, per account, and leaves reads alone', async () => {
    const a = await createPatient();
    const b = await createPatient();
    const app = createApp({ writeLimits: { writes: 2, doseWrites: 3 } });
    const write = (token: string, path = '/measurements') => request(app).post(`/api/v1${path}`).set('Authorization', token).send({});

    for (let i = 0; i < 2; i++) expect((await write(a.token)).status).toBe(400);
    const limited = await write(a.token);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(limited.headers['retry-after']).toBe(String(limited.body.error.details.retryAfterSeconds));

    expect((await request(app).get('/api/v1/measurements').set('Authorization', a.token)).status).not.toBe(429);
    expect((await write(b.token)).status).not.toBe(429);

    // Dose recording has its own count, so a full write count never blocks it.
    const dose = `/courses/${crypto.randomUUID()}/intakes`;
    for (let i = 0; i < 3; i++) expect((await write(a.token, dose)).status).not.toBe(429);
    expect((await write(a.token, dose)).status).toBe(429);
  });

  it('starts a new count after a minute', () => {
    let now = 0;
    const app = express();
    app.use((req, _res, next) => {
      req.authContext = { userId: 'u', patientProfileId: 'p' };
      next();
    }, createWriteLimiter({ writes: 1, doseWrites: 1 }, () => now));
    app.post('/x', (_req, res) => void res.sendStatus(204));
    return (async () => {
      expect((await request(app).post('/x')).status).toBe(204);
      expect((await request(app).post('/x')).status).toBe(429);
      now = 60_000;
      expect((await request(app).post('/x')).status).toBe(204);
    })();
  });

  it('has safe defaults and refuses a limit set too low', () => {
    const parsed = envSchema.parse({});
    expect(parsed.WRITE_LIMIT_PER_MINUTE).toBe(120);
    expect(parsed.DOSE_WRITE_LIMIT_PER_MINUTE).toBe(600);
    expect(envSchema.safeParse({ WRITE_LIMIT_PER_MINUTE: '1' }).success).toBe(false);
  });
});
