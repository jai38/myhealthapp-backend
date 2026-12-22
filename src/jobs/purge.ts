import { PrismaClient } from '@prisma/client';
import { env, jobConfig, validateProductionConfig } from '../config/env.js';
import { KeyedHasher } from '../modules/phone-auth/keyed-hash.js';
import { whatsappSenderFromConfig } from '../modules/phone-auth/whatsapp-sender.js';
import { getPrismaClient, getBasePrismaClient } from '../modules/persistence/database.js';
import { runAsSystem } from '../modules/persistence/patient-context.js';
import { S3StorageProvider } from '../modules/storage/storage-provider.js';
import { PrismaUploadIntentRepository } from '../modules/documents/upload-intent-repository.js';
import { S3ExportStore } from '../modules/account/export/export-store.js';
import { ExportService } from '../modules/account/export/service.js';
import { emfLine, runPurge } from '../modules/account/purge-runner.js';

/**
 * Plan v2 Phase 10 D10, run 1: the scheduled purge. `node dist/jobs/purge.js` (`npm run job:purge`), the API image with
 * its command overridden. Exit 0 when the run finished (failures are counted as a metric, and the alarm fires on them);
 * exit 0 too when the database can't be reached within 30 s (idle-stopped), with `PurgeSkippedNoDatabase`; exit 1 only
 * when the job itself crashed.
 */
const CONNECT_TIMEOUT_MS = 30_000;
// The normalised value: prod when NODE_ENV=production and DEPLOYMENT_ENV is unset, so prod alarms see prod.
const environment = env.DEPLOYMENT_ENV;

async function canConnect(client: PrismaClient): Promise<boolean> {
  const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS).unref());
  const probe = client.$queryRawUnsafe('SELECT 1').then(
    () => true,
    () => false,
  );
  return Promise.race([probe, timeout]);
}

async function main(): Promise<number> {
  validateProductionConfig(jobConfig());
  if (!(await canConnect(getBasePrismaClient()))) {
    console.log(emfLine(environment, { PurgeSkippedNoDatabase: 1 }));
    console.log('purge skipped: database not reachable');
    return 0;
  }
  const prisma = getPrismaClient();
  const storage = new S3StorageProvider(new PrismaUploadIntentRepository());
  const exportStore = new S3ExportStore();
  const exportService = new ExportService({ prisma, store: exportStore, documents: storage, mode: 'inline' });
  const whatsapp = whatsappSenderFromConfig(env);
  // EG-13: the same keyed hash PhoneAuthService.phoneHash makes, so invites and claims addressed to a purged number go too.
  const hasher = new KeyedHasher(env.OTP_HMAC_SECRET);
  await runAsSystem(() =>
    runPurge({
      prisma,
      environment,
      phoneHash: (phoneE164) => hasher.hash('phone', phoneE164),
      deleteObject: (pid, key) => storage.deleteObject(key, pid),
      notifyDeactivationPurge: async (phoneE164) => {
        if (!whatsapp.sendNotice) return false;
        await whatsapp.sendNotice(phoneE164, 'DEACTIVATION_PURGE');
        return true;
      },
      purgeStorage: async (pid) => {
        await storage.deleteByPrefix(`documents/${pid}/`, pid);
        await exportStore.deleteAll(pid);
      },
      expireExports: () => exportService.expireAllDue(),
      auditRetentionDays: env.AUDIT_RETENTION_DAYS,
    }),
  );
  return 0;
}

main().then(
  (code) => process.exit(code),
  () => {
    console.error('purge job crashed');
    process.exit(1);
  },
);
