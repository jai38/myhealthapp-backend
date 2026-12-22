import { GUARDIAN_LINK, TURNED_18 } from '../family/age.js';
import type { Prisma, PrismaClient } from '@prisma/client';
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
  /** Phase 12: the keyed hash of a number (as stored in invites and claims), so what was addressed to the purged number goes too. */
  phoneHash?: (phoneE164: string) => string;
  now?: () => Date;
}

/** `purge_after` of an account the purge has claimed: never in the future, so a restore can't match it. */
export const PURGE_CLAIMED = new Date(0);

/** EG-03: a deactivated account is held at most this long (12 months), after a notice. Counsel may change the number. */
export const DEACTIVATION_HOLD_DAYS = 365;
/** The notice goes out this long before the hold ends, and the purge waits at least NOTICE_BEFORE_PURGE_HOURS after it. */
export const DEACTIVATION_NOTICE_LEAD_DAYS = 7;
export const NOTICE_BEFORE_PURGE_HOURS = 48;
const DAY_MS = 86_400_000;

/**
 * Which accounts the purge may take at `now`: waiting for deletion and past their 30 days; or still deactivated past the 30-day clock a
 * withdrawal of health-data consent started (EG-03, until consent is given again or the person comes back); or deactivated for the full hold with
 * the notice delivered at least 48 hours ago (EG-03). Used by the claim and by the job's selection, so they agree.
 */
export function purgeDueWhere(now: Date): Prisma.UserWhereInput {
  return {
    OR: [
      { accountState: 'PENDING_DELETION', purgeAfter: { lte: now } },
      // T5-01: only an account still deactivated at purge time. One that came back is ACTIVE and is never taken by this clock.
      { accountState: 'DEACTIVATED', healthConsentPurgeAfter: { lte: now } },
      {
        accountState: 'DEACTIVATED',
        deactivatedAt: { lte: new Date(now.getTime() - DEACTIVATION_HOLD_DAYS * DAY_MS) },
        deactivationNoticeAt: { lte: new Date(now.getTime() - NOTICE_BEFORE_PURGE_HOURS * 3_600_000) },
      },
    ],
  };
}

export type PurgeOutcome = { purged: true } | { purged: false; reason: 'NOT_FOUND' | 'NOT_DUE' };

export async function purgeAccount(deps: PurgeDeps, userId: string): Promise<PurgeOutcome> {
  return runAsSystem(async () => {
    const user = await deps.prisma.user.findUnique({ where: { id: userId }, select: { id: true, phoneE164: true, patientProfile: { select: { id: true } } } });
    if (!user) return { purged: false as const, reason: 'NOT_FOUND' as const };
    const patientProfileId = user.patientProfile?.id;

    const now = (deps.now ?? (() => new Date()))();
    const claimed = await deps.prisma.user.updateMany({
      where: { id: userId, ...purgeDueWhere(now) },
      // The account becomes PENDING_DELETION with an expired date, so a restore or reactivation can't match it any more.
      data: { accountState: 'PENDING_DELETION', purgeAfter: PURGE_CLAIMED, healthConsentPurgeAfter: null },
    });
    if (claimed.count !== 1) return { purged: false as const, reason: 'NOT_DUE' as const };

    // Phase 12: a child the purged account is the ONLY active guardian of goes with it (files first, then rows). With a
    // second guardian the child stays. The decision is made inside one transaction that locks each child row (the same
    // lock the guardian flows take), so a guardian stopping or consenting at the same moment can't slip past it. For a
    // child that goes, the purged account's grant and anything waiting are closed in that transaction, so nobody can
    // become its guardian before the files and rows are deleted. A retry finds the same children (the closed grant
    // carries the end reason `ACCOUNT_DELETION`).
    const dependents = await runTransaction(deps.prisma, async (tx) => {
      const mine = await tx.profileGrant.findMany({
        where: {
          granteeUserId: userId,
          role: 'GUARDIAN',
          // A profile that turned 18 and was never claimed is still the former guardian's to delete (unchanged retention).
          OR: [{ status: 'ACTIVE' }, { status: 'REVOKED', endReason: { in: ['ACCOUNT_DELETION', TURNED_18] } }],
          patientProfile: { kind: 'DEPENDENT', userId: null },
        },
        select: { id: true, status: true, endReason: true, patientProfileId: true },
        orderBy: { patientProfileId: 'asc' },
      });
      const sole: string[] = [];
      for (const g of mine) {
        await tx.$queryRaw`SELECT id FROM patient_profiles WHERE id = ${g.patientProfileId}::uuid FOR UPDATE`;
        const others = await tx.profileGrant.count({ where: { patientProfileId: g.patientProfileId, ...GUARDIAN_LINK, granteeUserId: { not: userId } } });
        if (others > 0) continue;
        sole.push(g.patientProfileId);
        // Closed as ACCOUNT_DELETION, so nobody can send or finish a claim on a profile that is about to be deleted.
        if (g.status === 'ACTIVE' || g.endReason === TURNED_18) {
          await tx.profileGrant.updateMany({ where: { id: g.id }, data: { status: 'REVOKED', endReason: 'ACCOUNT_DELETION', revokedAt: now, revokedByUserId: userId } });
        }
        await tx.profileGrant.updateMany({ where: { patientProfileId: g.patientProfileId, status: { in: ['PENDING', 'PENDING_OWNER_DECISION'] } }, data: { status: 'REVOKED', endReason: 'ACCOUNT_DELETION', revokedAt: now } });
        await tx.profileInvite.updateMany({ where: { patientProfileId: g.patientProfileId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
        await tx.profileClaim.updateMany({ where: { patientProfileId: g.patientProfileId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      }
      return sole;
    });

    // Files first. If this fails nothing else is deleted and the job tries again on its next run.
    for (const childId of dependents) await deps.purgeStorage(childId);
    if (patientProfileId) await deps.purgeStorage(patientProfileId);

    await runTransaction(deps.prisma, async (tx) => {
      // The profile id lets the audit retention (EG-09) also remove, later, what managers did on this profile.
      await tx.auditEvent.create({ data: { userId, action: 'ACCOUNT_PURGED', resourceType: 'USER', resourceId: userId, ...(patientProfileId ? { patientProfileId } : {}) } });
      for (const childId of dependents) {
        await tx.auditEvent.create({ data: { userId, action: 'DEPENDENT_PURGED', resourceType: 'PATIENT_PROFILE', resourceId: childId, patientProfileId: childId } });
        await tx.patientProfile.deleteMany({ where: { id: childId, kind: 'DEPENDENT', userId: null } });
      }
      // Handovers this guardian started for a child that stays are cancelled with them; invites and claims addressed to
      // the purged number go. (Grants, and invites this account sent, cascade from the user and the profile.)
      await tx.profileClaim.deleteMany({ where: { initiatedByUserId: userId } });
      if (deps.phoneHash && user.phoneE164) {
        const hmac = deps.phoneHash(user.phoneE164);
        await tx.profileInvite.deleteMany({ where: { phoneHmac: hmac } });
        await tx.profileClaim.deleteMany({ where: { phoneHmac: hmac } });
      }
      // The profile first: it cascades documents, records, courses and the rest. Prescription.confirmedByUserId would
      // otherwise restrict the user delete.
      await tx.patientProfile.deleteMany({ where: { userId } });
      await tx.user.deleteMany({ where: { id: userId } });
    });
    return { purged: true as const };
  });
}
