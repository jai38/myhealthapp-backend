import { defineConfig } from 'vitest/config';
import { TEST_WORKERS } from './test/support/db-config.js';

// Every suite runs against a real Postgres as a non-superuser, non-bypass role (see test/support).
// One migrated template database is cloned per worker, so files run in parallel without sharing rows.
export default defineConfig({
  test: {
    globalSetup: ['./test/support/global-setup.ts'],
    setupFiles: ['./test/support/worker-setup.ts'],
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: TEST_WORKERS } },
  },
});
