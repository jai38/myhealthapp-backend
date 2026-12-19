import type { PrismaClient } from '@prisma/client';
import { runAsSystem } from '../persistence/patient-context.js';
import { purgeAccount } from './purge.js';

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
  /** Phase 12: the keyed hash of a number, to delete invites and claims addressed to a purged account. */
  phoneHash?: (phoneE164: string) => string;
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
      where: { accountState: 'PENDING_DELETION', purgeAfter: { lte: now } },
      orderBy: { purgeAfter: 'asc' },
      select: { id: true },
    }),
  );

  let purged = 0;
  let failures = 0;
  for (const { id } of due) {
    try {
      // purgeAccount claims the account atomically before deleting anything (see purge.ts), so a restore that lands
      // during the run either wins outright or finds nothing.
      const still = await runAsSystem(() => deps.prisma.user.findFirst({ where: { id, accountState: 'PENDING_DELETION', purgeAfter: { lte: now } }, select: { id: true } }));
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

  let exportsExpired = 0;
  try {
    exportsExpired = await deps.expireExports();
  } catch {
    failures += 1;
    log('purge export expiry failed');
  }

  const env = deps.environment ?? process.env.DEPLOYMENT_ENV ?? 'local';
  (deps.emit ?? ((l: string) => console.log(l)))(emfLine(env, { PurgeAccountsPurged: purged, PurgeFailures: failures, ExportsExpired: exportsExpired }, now));
  log(`purge run done purged=${purged} failures=${failures} exportsExpired=${exportsExpired}`);
  return { purged, failures, exportsExpired };
}

/** D10 run 2: the API runs the purge on start and hourly, so an account due while the environment slept goes within an hour. */
export function startPurgeRunner(run: () => Promise<unknown>, intervalMs = 60 * 60 * 1000): () => void {
  const tick = () => void run().catch(() => console.log('purge run failed'));
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
