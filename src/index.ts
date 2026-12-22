import { createApp } from './app.js';
import { warmParserWorker } from './modules/storage/file-parser-validator.js';
import { env } from './config/env.js';
import { assertDatabaseRoleRespectsRls, READ_ROLE_SQL, type RoleAttributes } from './config/db-role-check.js';
import { getBasePrismaClient, getPrismaClient } from './modules/persistence/database.js';
import { runAsSystem } from './modules/persistence/patient-context.js';
import type { ReadingService } from './modules/records/reading-service.js';
import { SqsMessageQueue } from './modules/ai-extraction/message-queue.js';
import { ReadingResultConsumer } from './modules/ai-extraction/result-consumer.js';
import { startPurgeRunner } from './modules/account/purge-runner.js';
import type { ExportService } from './modules/account/export/service.js';
import type { FamilyService } from './modules/family/service.js';
import type { FamilyAlerts } from './modules/family/alerts.js';
import { MedicineService } from './modules/medicines/service.js';
import { PhoneAuthService, startOtpPurge } from './modules/phone-auth/phone-auth-service.js';

/** Production: row-level security must bind the API's database role (Phase 6 task 3). */
async function preflight(): Promise<void> {
  if (env.NODE_ENV !== 'production') return;
  await assertDatabaseRoleRespectsRls(() => getBasePrismaClient().$queryRawUnsafe<RoleAttributes[]>(READ_ROLE_SQL));
}

function start(): void {
  const app = createApp();
  // T7-01: the PDF parser worker starts now, not on the first upload.
  warmParserWorker();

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

  // Phase 12: expiry of family requests, the "turns 18" items and the "not confirmed yet" follow-ups, every 10 minutes
  // while the family switch is on. Idempotent.
  let stopFamily: (() => void) | undefined;
  if (env.FAMILY_PROFILES_ENABLED) {
    const family = app.locals.familyService as FamilyService;
    const alerts = app.locals.familyAlerts as FamilyAlerts;
    const medicines = new MedicineService(getPrismaClient());
    const tick = () =>
      void (async () => {
        await family.dailyChores();
        await alerts.sweep(medicines);
      })().catch(() => console.error(JSON.stringify({ level: 'warn', event: 'family_sweep_failed' })));
    tick();
    const timer = setInterval(tick, 10 * 60 * 1000);
    timer.unref();
    stopFamily = () => clearInterval(timer);
  }

  // Phone sign-in: delete code requests (with their numbers) older than a day, hourly.
  const stopOtpPurge = startOtpPurge(app.locals.phoneAuthService as PhoneAuthService);

  // ECS sends SIGTERM on deploy; stop taking new requests and let in-flight ones finish.
  process.on('SIGTERM', () => {
    stopOtpPurge();
    stopPurge();
    stopFamily?.();
    stopConsumer?.();
    stopExports?.();
    server.close(() => process.exit(0));
  });
}

preflight().then(start, (err: unknown) => {
  console.error(err instanceof Error ? err.message : '[FATAL] Database role check failed.');
  process.exit(1);
});
