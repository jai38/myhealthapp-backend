/**
 * Regression: app_set_scope (SECURITY DEFINER, pinned search_path) must look in the schema the tables live in.
 * Dev runs with `?schema=dev`; 0021 pinned the function to `public`, so on dev every patient-scoped request was refused
 * (Today showed its error state). Migrates a throwaway database into a non-public schema and checks the scope works.
 * Synthetic rows only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { adminUrl, urlFor } from './support/db-config.js';

const DB = 'ayoreni_test_scope_schema';

describe('app_set_scope in a non-public schema (dev)', () => {
  let admin: PrismaClient;
  let db: PrismaClient;
  const user = crypto.randomUUID();
  const other = crypto.randomUUID();
  const patient = crypto.randomUUID();

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: adminUrl() });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${DB}"`);
    const url = `${urlFor(adminUrl(), DB)}?schema=dev`;
    execFileSync(path.resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: url }, stdio: ['ignore', 'ignore', 'inherit'] });
    db = new PrismaClient({ datasourceUrl: url });
    await db.$executeRaw`SELECT set_config('app.rls_bypass', 'on', false)`;
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
    await admin?.$disconnect();
  });

  it('pins the function to the migrated schema, not to public', async () => {
    const [row] = await db.$queryRaw<{ proconfig: string[] | null; schema: string }[]>`SELECT p.proconfig, n.nspname AS schema FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = 'app_set_scope'`;
    expect(row!.schema).toBe('dev');
    expect(row!.proconfig).toContain('search_path=pg_catalog, dev');
  });

  it('lets an owner into their own profile and still refuses another user (the rule is not loosened)', async () => {
    await db.$transaction([
      db.$executeRaw`SELECT set_config('app.rls_bypass', 'on', true)`,
      db.$executeRaw`INSERT INTO users (id, phone_e164, auth_provider, is_verified, updated_at) VALUES (${user}::uuid, '+919999900001', 'PHONE', true, now()), (${other}::uuid, '+919999900002', 'PHONE', true, now())`,
      db.$executeRaw`INSERT INTO patient_profiles (id, user_id, full_name, updated_at) VALUES (${patient}::uuid, ${user}::uuid, 'Asha Test', now())`,
      db.$executeRaw`INSERT INTO patient_access (id, user_id, patient_profile_id, role) VALUES (gen_random_uuid(), ${user}::uuid, ${patient}::uuid, 'OWNER')`,
    ]);
    await expect(db.$executeRaw`SELECT app_set_scope(${patient}, ${user}, 'off')`).resolves.toBeDefined();
    await expect(db.$executeRaw`SELECT app_set_scope(${patient}, ${other}, 'off')`).rejects.toThrow(/app_set_scope_denied/);
  });
});
