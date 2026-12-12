import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { runAsSystem } from '../persistence/patient-context.js';

/**
 * The per-account step of the purge (Plan v2 Phase 10 D6 and D10). It is what the old `DELETE /auth/account` did, and
 * nothing reaches it from a request: only the purge job calls it, for an account whose 30 days have passed.
 *
 * Order, so a failure leaves the account whole and the step can be retried:
 * 1. the stored files (`documents/<pid>/`, through the fail-closed prefix purge), then
 * 2. in one transaction: the `ACCOUNT_PURGED` audit row (ids and a code only, with no foreign key, so it survives),
 *    the patient profile (every patient row cascades) and the user.
 */
export interface PurgeDeps {
  prisma: PrismaClient;
  /** Deletes every stored object of the patient. Throws on failure (nothing else is then deleted). */
  purgeStorage: (patientProfileId: string) => Promise<unknown>;
}

export type PurgeOutcome = { purged: true } | { purged: false; reason: 'NOT_FOUND' };

export async function purgeAccount(deps: PurgeDeps, userId: string): Promise<PurgeOutcome> {
  return runAsSystem(async () => {
    const user = await deps.prisma.user.findUnique({ where: { id: userId }, select: { id: true, patientProfile: { select: { id: true } } } });
    if (!user) return { purged: false as const, reason: 'NOT_FOUND' as const };
    const patientProfileId = user.patientProfile?.id;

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
