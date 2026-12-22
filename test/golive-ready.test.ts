import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { validateProductionConfig, jobConfig } from '../src/config/env.js';
import { createAuthRouter } from '../src/modules/auth/routes.js';
import { MockAuthProviderAdapter } from '../src/modules/auth/auth-adapter.js';
import { assertSchemaResetAllowed, resetSchema, resetStatements, SchemaResetRefused } from '../src/scripts/reset-schema.js';

const prodConfig = {
  PORT: 4000,
  NODE_ENV: 'production',
  API_PREFIX: '/api/v1',
  DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
  AUTH_PROVIDER: 'node-internal',
  JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
  JWT_EXPIRES_IN: '15m',
  CLIENT_URL: 'https://api.example.org',
  EXTRACTION_MODE: 'inline',
  AI_EXTRACTION_PROVIDER: 'auto',
  AI_PROVIDER_APPROVED: false,
  DEPLOYMENT_ENV: 'prod',
  CLIENT_IP_HEADER: 'x-client-ip',
} as any;
const storage = { STORAGE_BUCKET: 'bucket-name' };

describe('T6-01: schema reset guard', () => {
  const dev = { target: 'dev', deploymentEnv: 'dev', databaseUrl: 'postgresql://u:p@db.internal:5432/app?schema=dev' };
  const prod = { target: 'prod', deploymentEnv: 'prod', databaseUrl: 'postgresql://u:p@db.internal:5432/app' };

  it('accepts dev on schema dev and prod on public', () => {
    expect(assertSchemaResetAllowed(dev).schema).toBe('dev');
    expect(assertSchemaResetAllowed(prod).schema).toBe('public');
    expect(assertSchemaResetAllowed({ ...prod, databaseUrl: prod.databaseUrl + '?schema=public' }).schema).toBe('public');
  });

  it.each([
    ['no target', { ...dev, target: undefined }],
    ['unknown target', { ...dev, target: 'staging' }],
    ['dev target with env prod', { ...dev, deploymentEnv: 'prod' }],
    ['dev target with env unset', { ...dev, deploymentEnv: undefined }],
    ['dev target on public', { ...dev, databaseUrl: 'postgresql://u:p@db/app?schema=public' }],
    ['dev target with no schema', { ...dev, databaseUrl: 'postgresql://u:p@db/app' }],
    ['dev target on a lookalike schema', { ...dev, databaseUrl: 'postgresql://u:p@db/app?schema=dev2' }],
    ['no database url', { ...dev, databaseUrl: undefined }],
    ['garbage url', { ...dev, databaseUrl: 'not a url' }],
    ['non-postgres url', { ...dev, databaseUrl: 'mysql://u:p@db/app?schema=dev' }],
    ['prod target with env dev', { ...prod, deploymentEnv: 'dev' }],
    ['prod target on schema dev', { ...prod, databaseUrl: 'postgresql://u:p@db/app?schema=dev' }],
    ['prod target on a dev host', { ...prod, databaseUrl: 'postgresql://u:p@myhealth-v1-dev.abc.rds.amazonaws.com/app' }],
  ])('refuses: %s', (_name, input) => {
    expect(() => assertSchemaResetAllowed(input as any)).toThrow(SchemaResetRefused);
  });

  it('never builds a statement for a schema other than dev or public', () => {
    expect(resetStatements('dev')).toEqual(['DROP SCHEMA IF EXISTS "dev" CASCADE', 'CREATE SCHEMA "dev"']);
    expect(() => resetStatements('x"; DROP SCHEMA public')).toThrow(SchemaResetRefused);
  });

  it('refuses without running anything when the live connection is on another schema', async () => {
    const prisma = { $queryRawUnsafe: vi.fn().mockResolvedValue([{ s: 'public' }]), $executeRawUnsafe: vi.fn() };
    await expect(resetSchema(prisma as any, dev)).rejects.toThrow(SchemaResetRefused);
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('runs exactly the two dev statements when everything agrees', async () => {
    const prisma = { $queryRawUnsafe: vi.fn().mockResolvedValue([{ s: 'dev' }]), $executeRawUnsafe: vi.fn().mockResolvedValue(0) };
    await resetSchema(prisma as any, dev);
    expect(prisma.$executeRawUnsafe.mock.calls.map((c) => c[0])).toEqual(resetStatements('dev'));
  });

  it('the workflows no longer use DROP OWNED, and the prod reset is gated', () => {
    for (const f of ['deploy-aws.yml', 'deploy-aws-dev.yml']) {
      const text = readFileSync(`.github/workflows/${f}`, 'utf8');
      expect(text).not.toMatch(/echo .{0,3}DROP OWNED BY CURRENT_USER/);
      expect(text).toContain('reset-schema.js');
    }
    const prodWf = readFileSync('.github/workflows/deploy-aws.yml', 'utf8');
    expect(prodWf).toContain('RESET-PROD-DATA');
    expect(prodWf).toContain('vars.PROD_LIVE');
  });
});

describe('T6-03: email sign-in', () => {
  const mount = (emailSignIn?: boolean) => {
    const app = express();
    app.use(express.json());
    app.use('/auth', createAuthRouter(new MockAuthProviderAdapter(), undefined, { emailSignIn }));
    return app;
  };
  it.each(['/auth/signup', '/auth/login'])('%s answers 404 when email sign-in is off', async (p) => {
    const res = await request(mount(false)).post(p).send({ email: 'a@seed.ayoreni.test', password: 'whatever123' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
  it('/refresh and /logout stay mounted when it is off', async () => {
    const res = await request(mount(false)).post('/auth/refresh').send({});
    expect(res.status).not.toBe(404);
  });
  it('the routes exist when it is on (validation answers, not 404)', async () => {
    const res = await request(mount(true)).post('/auth/login').send({});
    expect(res.status).toBe(400);
  });
  it('production config refuses EMAIL_AUTH_ENABLED=true and accepts false or unset', () => {
    expect(() => validateProductionConfig({ ...prodConfig, EMAIL_AUTH_ENABLED: true }, storage)).toThrow(/EMAIL_AUTH_ENABLED/);
    expect(() => validateProductionConfig({ ...prodConfig, EMAIL_AUTH_ENABLED: false }, storage)).not.toThrow();
    expect(() => validateProductionConfig(prodConfig, storage)).not.toThrow();
  });
});

describe('T6-14: purge entrypoint with edge settings present', () => {
  it('the API config with EDGE_ENABLED and no origin secret is refused, the job config is not', () => {
    const cfg = { ...prodConfig, EDGE_ENABLED: true };
    expect(() => validateProductionConfig(cfg, storage)).toThrow(/ORIGIN_VERIFY_SECRET/);
    expect(() => validateProductionConfig(jobConfig(cfg), storage)).not.toThrow();
  });
  it('the job config still enforces every other rule', () => {
    expect(() => validateProductionConfig(jobConfig({ ...prodConfig, EDGE_ENABLED: true, AUTH_PROVIDER: 'mock' }), storage)).toThrow(/AUTH_PROVIDER/);
  });
});
