import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { runAsSystem } from '../persistence/patient-context.js';

/**
 * The per-account step of the purge (Plan v2 Phase 10 D6 and D10). It is what the old `DELETE /auth/account` did, and
 * nothing reaches it from a request: only the purge job calls it, for an account whose 30 days have passed.
 *
 * Order, so a failure leaves the account whole and the step can be retried:
 * 0. claim: a conditional update moves `purge_after` to the epoch while the account is still waiting and due. Restore
 *    only succeeds while `purge_after` is in the future, and Postgres serialises the two updates on the row, so either
 *    the restore commits first (this claim then matches nothing and the account is left alone) or the claim does (the
 *    restore then finds nothing). A restore can never be followed by a purge;
 * 1. the stored files (`documents/<pid>/`, through the fail-closed prefix purge), then
 * 2. in one transaction: the `ACCOUNT_PURGED` audit row (ids and a code only, with no foreign key, so it survives),
 *    the patient profile (every patient row cascades) and the user.
 */
export interface PurgeDeps {
  prisma: PrismaClient;
  /** Deletes every stored object of the patient. Throws on failure (nothing else is then deleted). */
  purgeStorage: (patientProfileId: string) => Promise<unknown>;
  now?: () => Date;
}

/** `purge_after` of an account the purge has claimed: never in the future, so a restore can't match it. */
export const PURGE_CLAIMED = new Date(0);

export type PurgeOutcome = { purged: true } | { purged: false; reason: 'NOT_FOUND' | 'NOT_DUE' };

export async function purgeAccount(deps: PurgeDeps, userId: string): Promise<PurgeOutcome> {
  return runAsSystem(async () => {
    const user = await deps.prisma.user.findUnique({ where: { id: userId }, select: { id: true, patientProfile: { select: { id: true } } } });
    if (!user) return { purged: false as const, reason: 'NOT_FOUND' as const };
    const patientProfileId = user.patientProfile?.id;

    const now = (deps.now ?? (() => new Date()))();
    const claimed = await deps.prisma.user.updateMany({
      where: { id: userId, accountState: 'PENDING_DELETION', purgeAfter: { lte: now } },
      data: { purgeAfter: PURGE_CLAIMED },
    });
    if (claimed.count !== 1) return { purged: false as const, reason: 'NOT_DUE' as const };

    // Files first. If this fails nothing else is deleted and the job tries again on its next run.
    if (patientProfileId) await deps.purgeStorage(patientProfileId);

    await runTransaction(deps.prisma, async (tx) => {
      await tx.auditEvent.create({ data: { userId, action: 'ACCOUNT_PURGED', resourceType: 'USER', resourceId: userId } });
      // The profile first: it cascades documents, records, courses and the rest. Prescription.confirmedByUserId would
      // otherwise restrict the user delete.
      await tx.patientProfile.deleteMany({ where: { userId } });
      await tx.user.deleteMany({ where: { id: userId } });
    });
    return { purged: true as const };
  });
}
