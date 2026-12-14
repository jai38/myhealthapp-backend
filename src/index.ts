import { createApp } from './app.js';
import { env } from './config/env.js';
import { assertDatabaseRoleRespectsRls, READ_ROLE_SQL, type RoleAttributes } from './config/db-role-check.js';
import { getBasePrismaClient } from './modules/persistence/database.js';
import { runAsSystem } from './modules/persistence/patient-context.js';
import type { ReadingService } from './modules/records/reading-service.js';
import { SqsMessageQueue } from './modules/ai-extraction/message-queue.js';
import { ReadingResultConsumer } from './modules/ai-extraction/result-consumer.js';
import { startPurgeRunner } from './modules/account/purge-runner.js';
import type { ExportService } from './modules/account/export/service.js';
import { PhoneAuthService, startOtpPurge } from './modules/phone-auth/phone-auth-service.js';

/** Production: row-level security must bind the API's database role (Phase 6 task 3). */
async function preflight(): Promise<void> {
  if (env.NODE_ENV !== 'production') return;
  await assertDatabaseRoleRespectsRls(() => getBasePrismaClient().$queryRawUnsafe<RoleAttributes[]>(READ_ROLE_SQL));
}

function start(): void {
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    // Safe logging: port and mode only, no tokens or PII
    console.log(`My Health App backend listening on port ${env.PORT} in ${env.NODE_ENV} mode`);
  });

  // Queue mode: record the worker's results and send readings again whose worker never answered.
  let stopConsumer: (() => void) | undefined;
  if (env.EXTRACTION_MODE === 'sqs' && env.EXTRACTION_RESULTS_QUEUE_URL) {
    const readings = app.locals.readingService as ReadingService;
    const consumer = new ReadingResultConsumer(
      new SqsMessageQueue(env.EXTRACTION_RESULTS_QUEUE_URL),
      readings,
      (line) => console.log(line),
    );
    // Background loop with no patient request behind it: trusted system code.
    stopConsumer = runAsSystem(() => consumer.start());
    console.log('Reading result consumer started');
  }

  // Plan v2 Phase 10 D16: queued data exports are built by this process (it has the database; the worker has none).
  let stopExports: (() => void) | undefined;
  if (env.EXPORT_MODE === 'sqs' && env.EXPORTS_QUEUE_URL) {
    stopExports = (app.locals.exportService as ExportService).startConsumer();
    console.log('Export consumer started');
  }

  // Plan v2 Phase 10 D10 run 2: purge accounts whose 30 days have passed, on start and hourly.
  const stopPurge = startPurgeRunner(app.locals.runPurge as () => Promise<unknown>);

  // Phone sign-in: delete code requests (with their numbers) older than a day, hourly.
  const stopOtpPurge = startOtpPurge(app.locals.phoneAuthService as PhoneAuthService);

  // ECS sends SIGTERM on deploy; stop taking new requests and let in-flight ones finish.
  process.on('SIGTERM', () => {
    stopOtpPurge();
    stopPurge();
    stopConsumer?.();
    stopExports?.();
    server.close(() => process.exit(0));
  });
}

preflight().then(start, (err: unknown) => {
  console.error(err instanceof Error ? err.message : '[FATAL] Database role check failed.');
  process.exit(1);
});
