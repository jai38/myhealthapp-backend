/**
 * Where the test databases live. The unit suites run on a real Postgres, as a role that is not a
 * superuser and does not bypass row-level security (the same kind of role the API uses on RDS).
 *
 * Needs a superuser connection to a local Postgres in DATABASE_URL (the docker-compose one, or the CI
 * service). The suite never writes to that database itself: it creates throwaway databases next to it.
 */
import os from 'node:os';

export const DEFAULT_ADMIN_URL = 'postgresql://healthuser:healthpassword@localhost:5433/myhealthapp_dev';
export const TEST_ROLE = 'rls_test';
export const TEMPLATE_DB = 'ayoreni_test_template';
export const WORKER_DB_PREFIX = 'ayoreni_test_w';
export const RLS_PROOF_DB = 'ayoreni_test_rls_proof';

/** One database per Vitest worker. */
export const TEST_WORKERS = Math.max(1, Math.min(4, os.availableParallelism()));

export function adminUrl(): string {
  return process.env.TEST_ADMIN_DATABASE_URL ?? process.env.TEST_BASE_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_ADMIN_URL;
}

export function urlFor(base: string, database: string, user?: string, password?: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  u.search = '';
  if (user) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

/** The suite drops and recreates databases, so it only ever talks to a Postgres on this machine. */
export function assertLocal(url: string): void {
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    throw new Error(`The test suite only runs against a local Postgres (got host "${host}")`);
  }
}
