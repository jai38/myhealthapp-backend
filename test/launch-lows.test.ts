import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { validateProductionConfig } from '../src/config/env.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { createPatient, useDb, type TestPatient } from './support/db.js';

// December 2026 backend review, Low findings L4 (CORS "*" in production) and L5 (upload-intent filename).

const API = '/api/v1';
const prod = {
  PORT: 4000, NODE_ENV: 'production', API_PREFIX: '/api/v1', AUTH_PROVIDER: 'node-internal', JWT_EXPIRES_IN: '15m', EXTRACTION_MODE: 'inline', AI_EXTRACTION_PROVIDER: 'auto', AI_PROVIDER_APPROVED: false,
  DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
  JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
} as any;

describe('L4: CLIENT_URL "*" is refused in production', () => {
  it('accepts a real origin and refuses "*"', () => {
    expect(() => validateProductionConfig({ ...prod, CLIENT_URL: 'https://app.example.org' }, { STORAGE_BUCKET: 'b' })).not.toThrow();
    expect(() => validateProductionConfig({ ...prod, CLIENT_URL: '*' }, { STORAGE_BUCKET: 'b' })).toThrow(/CLIENT_URL/);
    expect(() => validateProductionConfig({ ...prod, CLIENT_URL: ' * ' }, { STORAGE_BUCKET: 'b' })).toThrow(/CLIENT_URL/);
  });
});

describe('L5: upload-intent filename', () => {
  useDb();
  let A: TestPatient;
  const send = (body: object) => request(createApp({ storageProvider: new MemoryStorageProvider() })).post(`${API}/documents/upload-intent`).set('Authorization', A.token).send(body);
  beforeEach(async () => {
    A = await createPatient();
  });
  it('refuses a non-text, empty or over-long filename', async () => {
    for (const filename of [{ a: 1 }, 123, ['x.pdf'], '', '   ', 'a'.repeat(256)]) {
      const r = await send({ filename, mimeType: 'application/pdf', fileSizeBytes: 100 });
      expect(r.status, JSON.stringify(filename)).toBe(400);
    }
    expect((await send({ filename: 'x.pdf', mimeType: { t: 1 }, fileSizeBytes: 100 })).status).toBe(400);
  });
  it('accepts a normal one, and strips control characters before storing it', async () => {
    expect((await send({ filename: 'a'.repeat(255), mimeType: 'application/pdf', fileSizeBytes: 100 })).status).toBe(200);
    const r = await send({ filename: 'te\u0000st\r\n.pdf', mimeType: 'application/pdf', fileSizeBytes: 100 });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('\\u0000');
  });
});
