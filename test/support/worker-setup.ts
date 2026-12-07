/**
 * Runs in every test file's worker before the file's imports. Points the app at this worker's own
 * database (a clone of the migrated template), reached as the non-bypass role.
 */
import { RLS_PROOF_DB, TEST_ROLE, WORKER_DB_PREFIX, urlFor } from './db-config.js';

const base = process.env.TEST_BASE_DATABASE_URL;
const password = process.env.TEST_ROLE_PASSWORD;
if (!base || password === undefined) {
  throw new Error('Test databases were not prepared: run the suite through `npm test` (vitest global setup)');
}
const worker = process.env.VITEST_POOL_ID ?? '1';
process.env.DATABASE_URL = urlFor(base, `${WORKER_DB_PREFIX}${worker}`, TEST_ROLE, password);
// The row-level-security proof suite wants a superuser URL to a throwaway database of its own.
process.env.TEST_RLS_DATABASE_URL = urlFor(base, RLS_PROOF_DB);
