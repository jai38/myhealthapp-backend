/**
 * Runs once per `vitest run`. Builds one migrated template database owned by the non-bypass test role,
 * then clones it for each worker, so no test file shares rows with another.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  RLS_PROOF_DB,
  TEMPLATE_DB,
  TEST_ROLE,
  TEST_WORKERS,
  WORKER_DB_PREFIX,
  adminUrl,
  assertLocal,
  urlFor,
} from './db-config.js';

/** A hash of the migration files, so a template built from the same migrations can be reused. */
function migrationsHash(): string {
  const dir = path.resolve('prisma/migrations');
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    hash.update(name);
    hash.update(fs.statSync(file).isDirectory() ? fs.readFileSync(path.join(file, 'migration.sql')) : fs.readFileSync(file));
  }
  return hash.digest('hex');
}

export default async function setup(): Promise<void> {
  const admin = adminUrl();
  assertLocal(admin);
  const password = crypto.randomBytes(12).toString('hex');
  process.env.TEST_BASE_DATABASE_URL = admin;
  process.env.TEST_ROLE_PASSWORD = password;

  const prisma = new PrismaClient({ datasourceUrl: admin });
  try {
    await prisma.$executeRawUnsafe(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN CREATE ROLE ${TEST_ROLE} LOGIN; END IF; END $$`,
    );
    await prisma.$executeRawUnsafe(`ALTER ROLE ${TEST_ROLE} WITH LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    // Throwaway data: don't wait for the WAL flush on every commit.
    await prisma.$executeRawUnsafe(`ALTER ROLE ${TEST_ROLE} SET synchronous_commit = off`);

    // The migrated template is kept between runs and rebuilt only when the migrations change.
    const wanted = migrationsHash();
    const [template] = await prisma.$queryRawUnsafe<{ comment: string | null }[]>(
      `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = '${TEMPLATE_DB}'`,
    );
    const stale = await prisma.$queryRawUnsafe<{ datname: string }[]>(
      `SELECT datname FROM pg_database WHERE datname = '${RLS_PROOF_DB}' OR datname LIKE '${WORKER_DB_PREFIX}%'`,
    );
    for (const { datname } of stale) await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);

    if (template?.comment !== wanted) {
      await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${TEMPLATE_DB}" WITH (FORCE)`);
      await prisma.$executeRawUnsafe(`CREATE DATABASE "${TEMPLATE_DB}"`);
      execFileSync(path.resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: urlFor(admin, TEMPLATE_DB) },
        stdio: ['ignore', 'ignore', 'inherit'],
      });

      // Same as scripts/ci-seed-check.sh: the test role owns the tables (FORCE RLS still binds an owner).
      const templateAdmin = new PrismaClient({ datasourceUrl: urlFor(admin, TEMPLATE_DB) });
      try {
        await templateAdmin.$executeRawUnsafe(`GRANT ALL ON SCHEMA public TO ${TEST_ROLE}`);
        await templateAdmin.$executeRawUnsafe(`DO $$ DECLARE t text; BEGIN
          FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
            EXECUTE format('ALTER TABLE %I OWNER TO ${TEST_ROLE}', t);
          END LOOP; END $$`);
      } finally {
        await templateAdmin.$disconnect();
      }
      await prisma.$executeRawUnsafe(`COMMENT ON DATABASE "${TEMPLATE_DB}" IS '${wanted}'`);
    }

    for (let i = 1; i <= TEST_WORKERS; i += 1) {
      await prisma.$executeRawUnsafe(`CREATE DATABASE "${WORKER_DB_PREFIX}${i}" TEMPLATE "${TEMPLATE_DB}" OWNER ${TEST_ROLE}`);
    }
    // A throwaway, migrated database the row-level-security proof suite takes ownership of.
    await prisma.$executeRawUnsafe(`CREATE DATABASE "${RLS_PROOF_DB}" TEMPLATE "${TEMPLATE_DB}"`);
  } finally {
    await prisma.$disconnect();
  }
}

export async function teardown(): Promise<void> {
  const admin = process.env.TEST_BASE_DATABASE_URL;
  if (!admin) return;
  const prisma = new PrismaClient({ datasourceUrl: admin });
  try {
    for (let i = 1; i <= TEST_WORKERS; i += 1) await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${WORKER_DB_PREFIX}${i}" WITH (FORCE)`);
    await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${RLS_PROOF_DB}" WITH (FORCE)`);
    // The template stays, so the next run skips the migrations.
  } finally {
    await prisma.$disconnect();
  }
}
