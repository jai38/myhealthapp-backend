import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { originLock, secretsMatch } from '../src/middleware/origin-lock.js';
import { clientIp } from '../src/modules/phone-auth/routes.js';
import { validateProductionConfig } from '../src/config/env.js';
import { validateWorkerConfig } from '../src/config/worker-env.js';

const SECRET = 'synthetic-origin-secret-value';
const appWith = (secret?: string) => {
  const a = express();
  a.use(originLock(secret));
  a.get('/healthz', (_q, r) => void r.json({ ok: true }));
  a.get('/api/v1/thing', (_q, r) => void r.json({ ok: true }));
  return a;
};

describe('origin lock', () => {
  it('404s without or with a wrong header, serves with the right one', async () => {
    const app = appWith(SECRET);
    expect((await request(app).get('/api/v1/thing')).status).toBe(404);
    expect((await request(app).get('/api/v1/thing').set('x-origin-verify', 'wrong')).status).toBe(404);
    expect((await request(app).get('/api/v1/thing').set('x-origin-verify', SECRET + 'x')).status).toBe(404);
    expect((await request(app).get('/api/v1/thing').set('x-origin-verify', '')).status).toBe(404);
    expect((await request(app).get('/api/v1/thing').set('x-origin-verify', SECRET)).status).toBe(200);
  });
  it('keeps /healthz open and is off when the secret is unset', async () => {
    expect((await request(appWith(SECRET)).get('/healthz')).status).toBe(200);
    expect((await request(appWith(undefined)).get('/api/v1/thing')).status).toBe(200);
    expect((await request(appWith('  ')).get('/api/v1/thing')).status).toBe(200);
  });
  it('compares safely when lengths differ', () => {
    expect(secretsMatch('a', 'abcdef')).toBe(false);
    expect(secretsMatch(undefined, 'abcdef')).toBe(false);
    expect(secretsMatch('abcdef', 'abcdef')).toBe(true);
  });
});

describe('clientIp and trust-proxy hops', () => {
  const req = (xff: string | undefined) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: '10.0.0.9' } }) as any;
  it('takes the last entry with 1 hop and the one before it with 2', () => {
    const h = '203.0.113.7, 198.51.100.1, 10.1.1.1';
    expect(clientIp(req(h), 1)).toBe('10.1.1.1');
    expect(clientIp(req('198.51.100.1, 203.0.113.7'), 2)).toBe('198.51.100.1');
    expect(clientIp(req('203.0.113.7'), 2)).toBe('203.0.113.7');
    expect(clientIp(req(undefined), 1)).toBe('10.0.0.9');
  });
});

describe('production config: edge', () => {
  const base = {
    NODE_ENV: 'production', API_PREFIX: '/api/v1', DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
    AUTH_PROVIDER: 'node-internal', JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars', JWT_EXPIRES_IN: '15m',
    CLIENT_URL: 'https://api.example.org', EXTRACTION_MODE: 'inline', AI_EXTRACTION_PROVIDER: 'auto', AI_PROVIDER: 'gemini', AI_PROVIDER_APPROVED: false,
  } as any;
  const penv = { STORAGE_BUCKET: 'bucket-name' };
  it('fails when EDGE_ENABLED is true and the secret is missing', () => {
    expect(() => validateProductionConfig({ ...base, EDGE_ENABLED: true }, penv)).toThrow(/ORIGIN_VERIFY_SECRET/);
    expect(() => validateProductionConfig({ ...base, EDGE_ENABLED: true, ORIGIN_VERIFY_SECRET: '  ' }, penv)).toThrow(/ORIGIN_VERIFY_SECRET/);
    expect(() => validateProductionConfig({ ...base, EDGE_ENABLED: true, ORIGIN_VERIFY_SECRET: SECRET }, penv)).not.toThrow();
    expect(() => validateProductionConfig({ ...base, EDGE_ENABLED: false }, penv)).not.toThrow();
  });
});

describe('production config: vertex', () => {
  const base = {
    NODE_ENV: 'production', API_PREFIX: '/api/v1', DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
    AUTH_PROVIDER: 'node-internal', JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars', JWT_EXPIRES_IN: '15m',
    CLIENT_URL: 'https://api.example.org', EXTRACTION_MODE: 'inline', AI_EXTRACTION_PROVIDER: 'auto', AI_PROVIDER: 'vertex', AI_PROVIDER_APPROVED: true,
    VERTEX_PROJECT_ID: 'synthetic-project', VERTEX_LOCATION: 'asia-south1',
    VERTEX_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'service_account', client_email: 'x@synthetic.iam.gserviceaccount.com', private_key: 'synthetic' }),
  } as any;
  const penv = { STORAGE_BUCKET: 'bucket-name' };
  it('accepts a full Mumbai setup', () => expect(() => validateProductionConfig(base, penv)).not.toThrow());
  it.each([
    ['VERTEX_PROJECT_ID', { VERTEX_PROJECT_ID: '' }],
    ['VERTEX_SERVICE_ACCOUNT_JSON', { VERTEX_SERVICE_ACCOUNT_JSON: '' }],
    ['VERTEX_SERVICE_ACCOUNT_JSON', { VERTEX_SERVICE_ACCOUNT_JSON: 'not json' }],
    ['VERTEX_SERVICE_ACCOUNT_JSON', { VERTEX_SERVICE_ACCOUNT_JSON: 'REPLACE_ME_BY_OWNER' }],
    ['VERTEX_LOCATION', { VERTEX_LOCATION: 'us-central1' }],
  ])('refuses a bad setup (%s)', (name, patch) => {
    expect(() => validateProductionConfig({ ...base, ...patch }, penv)).toThrow(new RegExp(name));
  });
  it('error text never contains the credential', () => {
    try { validateProductionConfig({ ...base, VERTEX_SERVICE_ACCOUNT_JSON: '{"private_key":"SECRETVALUE"' }, penv); } catch (e) { expect(String(e)).not.toContain('SECRETVALUE'); }
  });
  it('worker config follows the same rules', () => {
    const w = {
      NODE_ENV: 'production', EXTRACTION_JOBS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/1/jobs', EXTRACTION_RESULTS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/1/results',
      STORAGE_BUCKET: 'b', AI_PROVIDER_APPROVED: 'true', AI_PROVIDER: 'vertex', VERTEX_PROJECT_ID: 'p', VERTEX_LOCATION: 'asia-south1', VERTEX_SERVICE_ACCOUNT_JSON: base.VERTEX_SERVICE_ACCOUNT_JSON,
    };
    expect(validateWorkerConfig(w).aiProvider).toBe('vertex');
    expect(() => validateWorkerConfig({ ...w, VERTEX_LOCATION: 'europe-west1' })).toThrow(/VERTEX_LOCATION/);
    expect(() => validateWorkerConfig({ ...w, VERTEX_SERVICE_ACCOUNT_JSON: '' })).toThrow(/VERTEX_SERVICE_ACCOUNT_JSON/);
  });
});
