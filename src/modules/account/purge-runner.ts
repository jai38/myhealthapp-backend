import type { PrismaClient } from '@prisma/client';
import { runAsSystem } from '../persistence/patient-context.js';
import { purgeAccount, purgeDueWhere, DEACTIVATION_HOLD_DAYS, DEACTIVATION_NOTICE_LEAD_DAYS } from './purge.js';
import { sweepAudit, sweepDeleted, sweepOrphans, type OrphanSweepResult, type SweepResult } from './retention-sweep.js';
import { PrismaPhoneAuthStore } from '../phone-auth/prisma-store.js';
import { PHONE_AUTH_LIMITS } from '../phone-auth/limits.js';

/**
 * Plan v2 Phase 10 D10: the one purge job, run from the EventBridge schedule (`node dist/jobs/purge.js`), from the API
 * on start and hourly, and by hand on dev. It is idempotent: a second run finds nothing due.
 *
 * For each account whose 30 days have passed, oldest first and one at a time: the stored documents, the exports, then the
 * user (every patient row cascades) with an `ACCOUNT_PURGED` audit row. A failure leaves that account PENDING_DELETION for
 * the next run; the job counts it and carries on. It also expires ready exports older than 7 days.
 *
 * Logs and metrics hold user ids and counts only (rule 8).
 */
export interface PurgeRunDeps {
  prisma: PrismaClient;
  /** Deletes documents/<pid>/ then exports/<pid>/. Throws when anything is left behind. */
  purgeStorage: (patientProfileId: string) => Promise<unknown>;
  /** Expires ready exports past their 7 days (ExportService.expireAllDue). */
  expireExports: () => Promise<number>;
  /** EG-02: deletes one stored object of a patient (fail closed: throws on a foreign key or a failed delete). */
  deleteObject: (patientProfileId: string, storageKey: string) => Promise<void>;
  /**
   * EG-03: tells the person (by WhatsApp) that their deactivated account will be removed. True only when it was delivered.
   * Without it, or when it returns false, a deactivated account is never purged for exceeding the hold: it stays and the
   * run counts it, so nothing is deleted unannounced.
   */
  notifyDeactivationPurge?: (phoneE164: string) => Promise<boolean>;
  /** Phase 12: the keyed hash of a number, to delete invites and claims addressed to a purged account. */
  phoneHash?: (phoneE164: string) => string;
  /** EG-09: days audit rows are kept after their subject is purged (AUDIT_RETENTION_DAYS, default 365). */
  auditRetentionDays?: number;
  now?: () => Date;
  log?: (line: string) => void;
  /** CloudWatch Embedded Metric Format lines; `Environment` is the dimension. */
  environment?: string;
  emit?: (line: string) => void;
}

export interface PurgeRunResult {
  purged: number;
  failures: number;
  exportsExpired: number;
  /** EG-02 */
  sweep: SweepResult;
  /** M4: unconfirmed upload intents and unreferenced documents, with their stored objects. */
  orphans: OrphanSweepResult;
  /** EG-09: audit rows of purged subjects removed after their retention. */
  auditRowsPurged: number;
  /** EG-14: code requests, recovery counters and proofs removed. */
  otpRowsPurged: number;
  /** EG-03 */
  noticesSent: number;
  noticesUndelivered: number;
}

/** One CloudWatch EMF line in namespace Ayoreni/Jobs. Plain JSON on stdout: no SDK call, no extra IAM. */
export function emfLine(environment: string, metrics: Record<string, number>, at = new Date()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at.getTime(),
      CloudWatchMetrics: [{ Namespace: 'Ayoreni/Jobs', Dimensions: [['Environment']], Metrics: Object.keys(metrics).map((Name) => ({ Name, Unit: 'Count' })) }],
    },
    Environment: environment,
    ...metrics,
  });
}

export async function runPurge(deps: PurgeRunDeps): Promise<PurgeRunResult> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((l: string) => console.log(l));
  const due = await runAsSystem(() =>
    deps.prisma.user.findMany({
      where: purgeDueWhere(now),
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    }),
  );

  let purged = 0;
  let failures = 0;
  for (const { id } of due) {
    try {
      // purgeAccount claims the account atomically before deleting anything (see purge.ts), so a restore that lands
      // during the run either wins outright or finds nothing.
      const still = await runAsSystem(() => deps.prisma.user.findFirst({ where: { id, ...purgeDueWhere(now) }, select: { id: true } }));
      if (!still) continue;
      const out = await purgeAccount({ prisma: deps.prisma, purgeStorage: deps.purgeStorage, ...(deps.phoneHash ? { phoneHash: deps.phoneHash } : {}), now: () => now }, id);
      if (out.purged) {
        purged += 1;
        log(`purge user ${id} purged`);
      }
    } catch {
      failures += 1;
      log(`purge user ${id} failed`);
    }
  }

  // EG-03: a deactivated account nearing the end of its 12-month hold gets a notice first; the purge above waits 48 hours after it.
  let noticesSent = 0;
  let noticesUndelivered = 0;
  try {
    const nearing = await runAsSystem(() =>
      deps.prisma.user.findMany({
        where: { accountState: 'DEACTIVATED', deactivationNoticeAt: null, deactivatedAt: { lte: new Date(now.getTime() - (DEACTIVATION_HOLD_DAYS - DEACTIVATION_NOTICE_LEAD_DAYS) * 86_400_000) } },
        select: { id: true, phoneE164: true },
      }),
    );
    for (const u of nearing) {
      let delivered = false;
      try {
        delivered = Boolean(u.phoneE164 && deps.notifyDeactivationPurge && (await deps.notifyDeactivationPurge(u.phoneE164)));
      } catch {
        delivered = false;
      }
      if (!delivered) {
        noticesUndelivered += 1;
        continue;
      }
      await runAsSystem(async () => {
        await deps.prisma.user.updateMany({ where: { id: u.id, accountState: 'DEACTIVATED', deactivationNoticeAt: null }, data: { deactivationNoticeAt: now } });
        await deps.prisma.auditEvent.create({ data: { userId: u.id, action: 'DEACTIVATION_PURGE_NOTICE_SENT', resourceType: 'USER', resourceId: u.id } });
      });
      noticesSent += 1;
    }
  } catch {
    failures += 1;
    log('purge deactivation notice failed');
  }

  // EG-02: records and health items deleted more than 30 days ago, with their files.
  let sweep: SweepResult = { recordsPurged: 0, filesDeleted: 0, itemsPurged: 0, failures: 0 };
  try {
    sweep = await sweepDeleted({ prisma: deps.prisma, deleteObject: deps.deleteObject, now: () => now });
    failures += sweep.failures;
  } catch {
    failures += 1;
    log('purge retention sweep failed');
  }

  // M4: uploads nobody confirmed, and documents nothing refers to, after 24 hours.
  let orphans: OrphanSweepResult = { intentsPurged: 0, documentsPurged: 0, failures: 0 };
  try {
    orphans = await sweepOrphans({ prisma: deps.prisma, deleteObject: deps.deleteObject, now: () => now });
    failures += orphans.failures;
  } catch {
    failures += 1;
    log('purge orphan sweep failed');
  }

  // EG-14: code requests hold the plain number; they must not outlive their day when the API is idle-stopped. The same
  // run clears the recovery counters and proofs, as the API's hourly purge does.
  let otpRowsPurged = 0;
  try {
    const store = new PrismaPhoneAuthStore(deps.prisma);
    const before = await runAsSystem(() => deps.prisma.otpRequest.count());
    await runAsSystem(async () => {
      await store.purgeOtpRequestsBefore(new Date(now.getTime() - PHONE_AUTH_LIMITS.requestRetentionSeconds * 1000));
      await store.purgeRecoveryAttemptsBefore(new Date(now.getTime() - PHONE_AUTH_LIMITS.recoveryAttemptWindowSeconds * 1000));
      await store.purgeProofsBefore(new Date(now.getTime() - PHONE_AUTH_LIMITS.requestRetentionSeconds * 1000));
    });
    otpRowsPurged = before - (await runAsSystem(() => deps.prisma.otpRequest.count()));
  } catch {
    failures += 1;
    log('purge otp rows failed');
  }

  let auditRowsPurged = 0;
  try {
    auditRowsPurged = await sweepAudit(deps.prisma, now, deps.auditRetentionDays);
  } catch {
    failures += 1;
    log('purge audit retention failed');
  }

  let exportsExpired = 0;
  try {
    exportsExpired = await deps.expireExports();
  } catch {
    failures += 1;
    log('purge export expiry failed');
  }

  const env = deps.environment ?? process.env.DEPLOYMENT_ENV ?? 'local';
  (deps.emit ?? ((l: string) => console.log(l)))(emfLine(env, {
    PurgeAccountsPurged: purged,
    PurgeFailures: failures,
    ExportsExpired: exportsExpired,
    RecordsPurged: sweep.recordsPurged,
    HealthItemsPurged: sweep.itemsPurged,
    UploadIntentsPurged: orphans.intentsPurged,
    OrphanDocumentsPurged: orphans.documentsPurged,
    OtpRowsPurged: otpRowsPurged,
    AuditRowsPurged: auditRowsPurged,
    DeactivationNoticesUndelivered: noticesUndelivered,
  }, now));
  log(`purge run done purged=${purged} failures=${failures} exportsExpired=${exportsExpired} recordsPurged=${sweep.recordsPurged} itemsPurged=${sweep.itemsPurged} intentsPurged=${orphans.intentsPurged} orphanDocsPurged=${orphans.documentsPurged}`);
  return { purged, failures, exportsExpired, sweep, orphans, otpRowsPurged, auditRowsPurged, noticesSent, noticesUndelivered };
}

/** D10 run 2: the API runs the purge on start and hourly, so an account due while the environment slept goes within an hour. */
export function startPurgeRunner(run: () => Promise<unknown>, intervalMs = 60 * 60 * 1000): () => void {
  const tick = () => void run().catch(() => console.log('purge run failed'));
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
