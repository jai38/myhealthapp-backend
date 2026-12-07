import { createApp } from './app.js';
import { env } from './config/env.js';
import { assertDatabaseRoleRespectsRls, READ_ROLE_SQL, type RoleAttributes } from './config/db-role-check.js';
import { getBasePrismaClient } from './modules/persistence/database.js';
import { runAsSystem } from './modules/persistence/patient-context.js';
import { ExtractionJobQueue } from './modules/ai-extraction/job-queue.js';
import { SqsMessageQueue } from './modules/ai-extraction/message-queue.js';
import { ExtractionResultConsumer } from './modules/ai-extraction/result-consumer.js';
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

  // Queue mode: record the worker's results and re-queue jobs whose worker never answered.
  let stopConsumer: (() => void) | undefined;
  if (env.EXTRACTION_MODE === 'sqs' && env.EXTRACTION_RESULTS_QUEUE_URL) {
    const jobQueue = app.locals.extractionJobQueue as ExtractionJobQueue;
    const consumer = new ExtractionResultConsumer(
      new SqsMessageQueue(env.EXTRACTION_RESULTS_QUEUE_URL),
      jobQueue,
      (line) => console.log(line),
    );
    // Background loop with no patient request behind it: trusted system code.
    stopConsumer = runAsSystem(() => consumer.start());
    console.log('Extraction result consumer started');
  }

  // Phone sign-in: delete code requests (with their numbers) older than a day, hourly.
  const stopOtpPurge = startOtpPurge(app.locals.phoneAuthService as PhoneAuthService);

  // ECS sends SIGTERM on deploy; stop taking new requests and let in-flight ones finish.
  process.on('SIGTERM', () => {
    stopOtpPurge();
    stopConsumer?.();
    server.close(() => process.exit(0));
  });
}

preflight().then(start, (err: unknown) => {
  console.error(err instanceof Error ? err.message : '[FATAL] Database role check failed.');
  process.exit(1);
});
