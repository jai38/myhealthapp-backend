import { describe, it, expect } from 'vitest';
import { validateProductionConfig } from '../src/config/env.js';
import { resolveS3ClientConfig } from '../src/modules/storage/storage-keys.js';
import { resolveDatabaseUrl } from '../src/modules/persistence/database.js';

const goodConfig = {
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
} as any;

const goodStorage = { STORAGE_BUCKET: 'bucket-name' };

describe('production config guard: storage', () => {
  it('accepts AWS S3 with no endpoint and no keys (task role)', () => {
    expect(() => validateProductionConfig(goodConfig, goodStorage)).not.toThrow();
  });

  it('still accepts a remote https S3-compatible endpoint with real keys', () => {
    expect(() =>
      validateProductionConfig(goodConfig, {
        ...goodStorage,
        STORAGE_ENDPOINT: 'https://storage.example.org/s3',
        STORAGE_ACCESS_KEY: 'real-access-key',
        STORAGE_SECRET_KEY: 'real-secret-key',
      }),
    ).not.toThrow();
  });

  it.each([
    'http://localhost:9000',
    'https://localhost:9000',
    'https://127.0.0.1:9000',
    'http://0.0.0.0:9000',
    'http://storage.example.org',
  ])('rejects the local or plain-http endpoint %s', (endpoint) => {
    expect(() =>
      validateProductionConfig(goodConfig, {
        ...goodStorage,
        STORAGE_ENDPOINT: endpoint,
        STORAGE_ACCESS_KEY: 'real-access-key',
        STORAGE_SECRET_KEY: 'real-secret-key',
      }),
    ).toThrow(/STORAGE_ENDPOINT must be a remote https URL/);
  });

  it('rejects the default development keys', () => {
    expect(() =>
      validateProductionConfig(goodConfig, {
        ...goodStorage,
        STORAGE_ACCESS_KEY: 'minioadmin',
        STORAGE_SECRET_KEY: 'minioadminpassword',
      }),
    ).toThrow(/default development credentials/);
  });

  it('rejects one key without the other', () => {
    expect(() =>
      validateProductionConfig(goodConfig, { ...goodStorage, STORAGE_ACCESS_KEY: 'only-one' }),
    ).toThrow(/must be set together/);
  });

  it('requires keys when a custom endpoint is set', () => {
    expect(() =>
      validateProductionConfig(goodConfig, { ...goodStorage, STORAGE_ENDPOINT: 'https://storage.example.org/s3' }),
    ).toThrow(/credentials are required/);
  });

  it('requires a bucket', () => {
    expect(() => validateProductionConfig(goodConfig, {})).toThrow(/STORAGE_BUCKET is required/);
  });

  it('keeps refusing memory storage in production', () => {
    expect(() => validateProductionConfig(goodConfig, { STORAGE_PROVIDER: 'memory' })).toThrow(/STORAGE_PROVIDER cannot be set to "memory"/);
  });
});

describe('production config guard: queues', () => {
  it('requires real SQS queue URLs in queue mode', () => {
    expect(() => validateProductionConfig({ ...goodConfig, EXTRACTION_MODE: 'sqs' }, goodStorage)).toThrow(
      /EXTRACTION_JOBS_QUEUE_URL must be an https Amazon SQS queue URL/,
    );
    expect(() =>
      validateProductionConfig(
        {
          ...goodConfig,
          EXTRACTION_MODE: 'sqs',
          EXTRACTION_JOBS_QUEUE_URL: 'http://localhost:9324/jobs',
          EXTRACTION_RESULTS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/123456789012/results',
        },
        goodStorage,
      ),
    ).toThrow(/EXTRACTION_JOBS_QUEUE_URL/);
    expect(() =>
      validateProductionConfig(
        {
          ...goodConfig,
          EXTRACTION_MODE: 'sqs',
          EXTRACTION_JOBS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/123456789012/jobs',
          EXTRACTION_RESULTS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/123456789012/results',
        },
        goodStorage,
      ),
    ).not.toThrow();
  });

  it('keeps the existing database, secret and mock-auth refusals', () => {
    expect(() => validateProductionConfig({ ...goodConfig, AUTH_PROVIDER: 'mock' }, goodStorage)).toThrow(/Mock or any other provider is refused/);
    expect(() =>
      validateProductionConfig({ ...goodConfig, DATABASE_URL: 'postgresql://a:b@localhost:5432/db' }, goodStorage),
    ).toThrow(/DATABASE_URL/);
    expect(() => validateProductionConfig({ ...goodConfig, JWT_SECRET: 'short' }, goodStorage)).toThrow(/JWT_SECRET/);
  });

  it('H2: production accepts only node-internal sign-in, whatever else is configured', () => {
    for (const provider of ['supabase', 'mock', 'anything-else']) {
      expect(() => validateProductionConfig({ ...goodConfig, AUTH_PROVIDER: provider }, goodStorage)).toThrow(/AUTH_PROVIDER must be "node-internal"/);
    }
  });

  it('H2: a task running in AWS refuses to start when NODE_ENV is not production', () => {
    for (const nodeEnv of ['development', 'test']) {
      for (const marker of [{ ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/x' }, { DEPLOYMENT_ENV: 'prod' }, { DEPLOYMENT_ENV: 'dev' }, { AWS_EXECUTION_ENV: 'AWS_ECS_FARGATE' }]) {
        expect(() => validateProductionConfig({ ...goodConfig, NODE_ENV: nodeEnv, AUTH_PROVIDER: 'mock' }, { ...goodStorage, ...marker })).toThrow(/NODE_ENV must be "production"/);
      }
    }
    // Local runs (no AWS marker, or DEPLOYMENT_ENV=local) are unaffected.
    expect(() => validateProductionConfig({ ...goodConfig, NODE_ENV: 'development', AUTH_PROVIDER: 'mock' }, { DEPLOYMENT_ENV: 'local' })).not.toThrow();
  });

  it('H2: the mock sign-in adapter cannot be built in production', async () => {
    const { MockAuthProviderAdapter } = await import('../src/modules/auth/auth-adapter.js');
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => new MockAuthProviderAdapter()).toThrow(/production/);
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it('keeps requiring the AI approval flag for Gemini', () => {
    expect(() =>
      validateProductionConfig({ ...goodConfig, AI_EXTRACTION_PROVIDER: 'gemini' }, goodStorage),
    ).toThrow(/AI_PROVIDER_APPROVED/);
  });
});

describe('S3 client configuration', () => {
  it('uses real AWS with the task role in production when no endpoint or keys are set', () => {
    const { clientConfig, bucket } = resolveS3ClientConfig(undefined, {
      NODE_ENV: 'production',
      STORAGE_BUCKET: 'bucket-name',
      STORAGE_REGION: 'ap-south-1',
    });
    expect(bucket).toBe('bucket-name');
    expect(clientConfig.endpoint).toBeUndefined();
    expect(clientConfig.forcePathStyle).toBeUndefined();
    expect(clientConfig.credentials).toBeUndefined();
    expect(clientConfig.region).toBe('ap-south-1');
  });

  it('keeps the local MinIO defaults outside production', () => {
    const { clientConfig } = resolveS3ClientConfig(undefined, { NODE_ENV: 'development' });
    expect(clientConfig.endpoint).toBe('http://localhost:9000');
    expect(clientConfig.forcePathStyle).toBe(true);
    expect(clientConfig.credentials).toEqual({ accessKeyId: 'minioadmin', secretAccessKey: 'minioadminpassword' });
    expect(clientConfig.region).toBe('us-east-1');
  });

  it('honours an explicit endpoint and keys in production', () => {
    const { clientConfig } = resolveS3ClientConfig(undefined, {
      NODE_ENV: 'production',
      STORAGE_ENDPOINT: 'https://storage.example.org/s3',
      STORAGE_ACCESS_KEY: 'a',
      STORAGE_SECRET_KEY: 'b',
    });
    expect(clientConfig.endpoint).toBe('https://storage.example.org/s3');
    expect(clientConfig.forcePathStyle).toBe(true);
    expect(clientConfig.credentials).toEqual({ accessKeyId: 'a', secretAccessKey: 'b' });
  });
});

describe('database connection limit', () => {
  const url = 'postgresql://u:p@host:5432/db?schema=public';

  it('defaults to 5 connections per task in production', () => {
    expect(resolveDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: url })).toBe(`${url}&connection_limit=5`);
  });

  it('uses DB_CONNECTION_LIMIT when set', () => {
    expect(resolveDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: url, DB_CONNECTION_LIMIT: '3' })).toBe(
      `${url}&connection_limit=3`,
    );
  });

  it('adds the first query parameter with a question mark', () => {
    expect(resolveDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@h/db' })).toBe(
      'postgresql://u:p@h/db?connection_limit=5',
    );
  });

  it('leaves a limit already present in the URL alone', () => {
    const withLimit = `${url}&connection_limit=9`;
    expect(resolveDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: withLimit })).toBe(withLimit);
  });

  it('changes nothing for local and test runs unless a limit is set', () => {
    expect(resolveDatabaseUrl({ NODE_ENV: 'test', DATABASE_URL: url })).toBeUndefined();
    expect(resolveDatabaseUrl({ NODE_ENV: 'development', DATABASE_URL: url })).toBeUndefined();
    expect(resolveDatabaseUrl({ NODE_ENV: 'production' })).toBeUndefined();
  });
});
