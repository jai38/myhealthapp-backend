import type { Prisma, PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { canRing, noPhoneRings } from '../persistence/reminder-phone.js';
import { createItem } from '../notifications/events.js';

/**
 * Account lifecycle (Plan v2 Phase 10 D1 to D5). The account is ACTIVE, DEACTIVATED or PENDING_DELETION, set on the user row.
 *
 * - Deactivating or asking for deletion signs every phone out, removes the push tokens and opens a pause (D5).
 * - Coming back is never silent: it needs a single-use action token from a sign-in (D4), turns every schedule's
 *   reminders off and creates the two feed items (D5).
 * - Nothing is deleted here. The purge is a separate job (D10).
 * - Audit rows hold the account id, an action code and a resource only (rule 8).
 *
 * Trusted code: run it as system (it works across accounts), after the token has proved who is calling.
 */

/** Phase 10 D3: how long a deleted account can still be restored. */
export const DELETION_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

type Tx = Prisma.TransactionClient;

class Rollback extends Error {
  constructor(readonly reason: 'expired' | 'not_found' | 'not_active') {
    super(reason);
  }
}

export type DeactivateResult = { ok: true; /** EG-03: set when health-data consent was withdrawn: the account is removed after this unless consent is given again. */ purgeAfter?: Date } | { ok: false; error: 'NOT_ACTIVE' };
export type DeletionResult = { ok: true; purgeAfter: Date } | { ok: false; error: 'NOT_ACTIVE' };
export type ComeBackKind = 'REACTIVATE' | 'RESTORE';

export interface ComeBackInput {
  userId: string;
  proofId: string;
  kind: ComeBackKind;
  device: { installIdHmac: string; name: string; platform: string; model: string | null };
  refresh: { tokenHash: string; familyId: string; expiresAt: Date };
  /** The recovery code proven on a new phone, used up only now that the person really signs in. */
  consumeRecoveryHmac?: string | null;
}

export type ComeBackResult =
  | { status: 'ok'; device: { id: string }; patientProfileId: string; profileComplete: boolean; recoveryCodeUsed: boolean }
  | { status: 'expired' }
  | { status: 'not_found' };

export interface PauseView {
  startedAt: string;
  endedAt: string;
}

export class AccountLifecycle {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Signs every phone out, drops the push tokens (D1). */
  private async signEverythingOut(tx: Tx, userId: string, now: Date): Promise<void> {
    await tx.device.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.devicePushToken.deleteMany({ where: { userId } });
  }

  private async openPause(tx: Tx, patientProfileId: string, now: Date): Promise<void> {
    const open = await tx.accountPause.findFirst({ where: { patientProfileId, endedAt: null }, select: { id: true } });
    if (!open) await tx.accountPause.create({ data: { patientProfileId, startedAt: now } });
  }

  private audit(tx: Tx, userId: string, action: string): Promise<unknown> {
    return tx.auditEvent.create({ data: { userId, action, resourceType: 'USER', resourceId: userId } });
  }

  /** D2. `withdrawHealthConsent` is the "Withdraw and Deactivate" of D7: the withdrawal row and the deactivation are one transaction. */
  async deactivate(userId: string, opts: { withdrawHealthConsent?: boolean } = {}): Promise<DeactivateResult> {
    const now = this.now();
    const withdrawalPurgeAfter = new Date(now.getTime() + DELETION_WINDOW_DAYS * DAY_MS);
    try {
      await runTransaction(this.prisma, async (tx) => {
        const profile = await tx.patientProfile.findUnique({ where: { userId }, select: { id: true } });
        const changed = await tx.user.updateMany({
          where: { id: userId, accountState: 'ACTIVE' },
          // EG-03: withdrawing health-data consent starts a 30-day deletion clock (kept apart from `purge_after`, which is the
          // PENDING_DELETION window). Giving consent again clears it.
          data: { accountState: 'DEACTIVATED', deactivatedAt: now, deactivationNoticeAt: null, ...(opts.withdrawHealthConsent ? { healthConsentPurgeAfter: withdrawalPurgeAfter } : {}) },
        });
        if (changed.count !== 1) throw new Rollback('not_active');
        if (opts.withdrawHealthConsent) {
          const latest = await tx.consentRecord.findFirst({ where: { userId, kind: 'HEALTH_DATA' }, orderBy: { acceptedAt: 'desc' }, select: { version: true } });
          await tx.consentRecord.create({ data: { userId, kind: 'HEALTH_DATA', version: latest?.version ?? 'unrecorded', action: 'WITHDRAWN', acceptedAt: now } });
          await tx.auditEvent.create({ data: { userId, action: 'CONSENT_WITHDRAWN', resourceType: 'CONSENT', resourceId: null } });
        }
        if (profile) await this.openPause(tx, profile.id, now);
        await this.signEverythingOut(tx, userId, now);
        await this.audit(tx, userId, 'ACCOUNT_DEACTIVATED');
      });
      return { ok: true, ...(opts.withdrawHealthConsent ? { purgeAfter: withdrawalPurgeAfter } : {}) };
    } catch (err) {
      if (err instanceof Rollback) return { ok: false, error: 'NOT_ACTIVE' };
      throw err;
    }
  }

  /** D3: PENDING_DELETION now, purge in 30 days. The phone number stays tied to the account until then. */
  async requestDeletion(userId: string): Promise<DeletionResult> {
    const now = this.now();
    const purgeAfter = new Date(now.getTime() + DELETION_WINDOW_DAYS * DAY_MS);
    try {
      await runTransaction(this.prisma, async (tx) => {
        const profile = await tx.patientProfile.findUnique({ where: { userId }, select: { id: true } });
        const changed = await tx.user.updateMany({
          where: { id: userId, accountState: 'ACTIVE' },
          data: { accountState: 'PENDING_DELETION', deletionRequestedAt: now, purgeAfter },
        });
        if (changed.count !== 1) throw new Rollback('not_active');
        if (profile) await this.openPause(tx, profile.id, now);
        await this.signEverythingOut(tx, userId, now);
        await this.audit(tx, userId, 'ACCOUNT_DELETION_REQUESTED');
      });
      return { ok: true, purgeAfter };
    } catch (err) {
      if (err instanceof Rollback) return { ok: false, error: 'NOT_ACTIVE' };
      throw err;
    }
  }

  /** EG-03: the person gave health-data consent again: the 30-day deletion clock a withdrawal started stops. Safe to repeat. */
  async clearWithdrawalClock(userId: string): Promise<void> {
    const cleared = await this.prisma.user.updateMany({ where: { id: userId, healthConsentPurgeAfter: { not: null } }, data: { healthConsentPurgeAfter: null } });
    if (cleared.count === 1) await this.prisma.auditEvent.create({ data: { userId, action: 'CONSENT_WITHDRAWAL_CLOCK_CLEARED', resourceType: 'USER', resourceId: userId } });
  }

  /** "Cancel Deletion" on the waiting-for-file banner: a for-deletion export made until now no longer waits. Safe to repeat. */
  async cancelWaiting(userId: string): Promise<void> {
    const now = this.now();
    await runTransaction(this.prisma, async (tx) => {
      await tx.user.updateMany({ where: { id: userId }, data: { deletionWaitingCancelledAt: now } });
      await this.audit(tx, userId, 'ACCOUNT_DELETION_CANCELLED');
    });
  }

  /**
   * T2-03: a deletion asked for on the web page (the number was proved by a code) for a DEACTIVATED account. It goes to
   * PENDING_DELETION with its 30 days, like Delete Instead but with no proof token. The pause already open carries on.
   */
  async requestDeletionOfDeactivated(userId: string): Promise<DeletionResult> {
    const now = this.now();
    const purgeAfter = new Date(now.getTime() + DELETION_WINDOW_DAYS * DAY_MS);
    try {
      await runTransaction(this.prisma, async (tx) => {
        const changed = await tx.user.updateMany({ where: { id: userId, accountState: 'DEACTIVATED' }, data: { accountState: 'PENDING_DELETION', deletionRequestedAt: now, purgeAfter, healthConsentPurgeAfter: null } });
        if (changed.count !== 1) throw new Rollback('not_active');
        await this.audit(tx, userId, 'ACCOUNT_DELETION_REQUESTED');
      });
      return { ok: true, purgeAfter };
    } catch (err) {
      if (err instanceof Rollback) return { ok: false, error: 'NOT_ACTIVE' };
      throw err;
    }
  }

  /** D4 "Delete Instead", from the Reactivate prompt: the deactivated account goes to PENDING_DELETION. No session. */
  async deleteInstead(userId: string, proofId: string): Promise<{ status: 'ok'; purgeAfter: Date } | { status: 'expired' } | { status: 'not_found' }> {
    const now = this.now();
    const purgeAfter = new Date(now.getTime() + DELETION_WINDOW_DAYS * DAY_MS);
    try {
      await runTransaction(this.prisma, async (tx) => {
        await this.consumeProof(tx, proofId, userId, 'REACTIVATE', now);
        const changed = await tx.user.updateMany({
          where: { id: userId, accountState: 'DEACTIVATED' },
          data: { accountState: 'PENDING_DELETION', deletionRequestedAt: now, purgeAfter },
        });
        if (changed.count !== 1) throw new Rollback('not_found');
        // The account is already paused; the open pause carries on.
        await this.audit(tx, userId, 'ACCOUNT_DELETION_REQUESTED');
      });
      return { status: 'ok', purgeAfter };
    } catch (err) {
      if (err instanceof Rollback && err.reason !== 'not_active') return { status: err.reason };
      throw err;
    }
  }

  /** D4 "Keep Deletion": the token is used up and nothing else changes. */
  async keepDeletion(userId: string, proofId: string): Promise<{ status: 'ok'; purgeAfter: Date | null } | { status: 'expired' } | { status: 'not_found' }> {
    const now = this.now();
    try {
      return await runTransaction(this.prisma, async (tx) => {
        await this.consumeProof(tx, proofId, userId, 'RESTORE', now);
        const user = await tx.user.findUnique({ where: { id: userId }, select: { accountState: true, purgeAfter: true } });
        if (!user || user.accountState !== 'PENDING_DELETION') throw new Rollback('not_found');
        return { status: 'ok' as const, purgeAfter: user.purgeAfter };
      });
    } catch (err) {
      if (err instanceof Rollback && err.reason !== 'not_active') return { status: err.reason };
      throw err;
    }
  }

  private async consumeProof(tx: Tx, proofId: string, userId: string, kind: ComeBackKind, now: Date): Promise<void> {
    const used = await tx.proofToken.updateMany({
      where: { id: proofId, userId, kind, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (used.count !== 1) throw new Rollback('expired');
  }

  /**
   * D4 and D5, all or nothing: the action token is used up, the account is ACTIVE again, the pause is closed, every
   * schedule's reminders are off, the two feed items exist, and this phone has its first session. Restoring after
   * `purge_after` is not found (the purge is about to take the account).
   */
  async comeBack(input: ComeBackInput): Promise<ComeBackResult> {
    const now = this.now();
    const { userId, kind } = input;
    try {
      return await runTransaction(this.prisma, async (tx) => {
        await this.consumeProof(tx, input.proofId, userId, kind, now);
        const returned = await tx.user.updateMany({
          where:
            kind === 'RESTORE'
              ? { id: userId, accountState: 'PENDING_DELETION', purgeAfter: { gt: now } }
              : { id: userId, accountState: 'DEACTIVATED' },
          // T5-01: coming back stops the consent-withdrawal clock too. The person must agree again before health data is taken (T5-02).
          data: { accountState: 'ACTIVE', deactivatedAt: null, deletionRequestedAt: null, purgeAfter: null, deactivationNoticeAt: null, healthConsentPurgeAfter: null, lastActiveAt: now },
        });
        if (returned.count !== 1) throw new Rollback('not_found');

        let recoveryCodeUsed = false;
        if (input.consumeRecoveryHmac) {
          const swapped = await tx.user.updateMany({
            where: { id: userId, recoveryCodeHmac: input.consumeRecoveryHmac },
            data: { recoveryCodeHmac: null, recoveryCodeCreatedAt: null, recoveryCodeConfirmedAt: null, recoveryCodeUsedAt: now },
          });
          if (swapped.count !== 1) throw new Rollback('expired');
          recoveryCodeUsed = true;
          await tx.auditEvent.create({ data: { userId, action: 'RECOVERY_CODE_USED', resourceType: 'USER', resourceId: userId } });
        }

        const profile = await tx.patientProfile.findUnique({ where: { userId }, select: { id: true, profileCompletedAt: true } });
        if (!profile) throw new Rollback('not_found');
        const pid = profile.id;
        await tx.accountPause.updateMany({ where: { patientProfileId: pid, endedAt: null }, data: { endedAt: now } });
        // D5: reminders come back only when the person checks the times. Rules 14 and 15: nothing here records a dose.
        await tx.scheduleVersion.updateMany({ where: { patientProfileId: pid, remindersOn: true }, data: { remindersOn: false } });
        await createItem(tx, { patientProfileId: pid, type: 'account_restored', dedupeKey: `account_restored:${now.getTime()}` });
        await createItem(tx, { patientProfileId: pid, type: 'schedule_back', dedupeKey: `schedule_back:${now.getTime()}` });

        // This phone is where reminders ring, unless another signed-in one already does. Each medicine's own switch
        // stays off (above) until the person checks the times.
        const device = await tx.device.create({
          data: { userId, installIdHmac: input.device.installIdHmac, name: input.device.name, platform: input.device.platform, model: input.device.model, createdAt: now, lastSeenAt: now, remindersEnabled: canRing(input.device.platform) && (await noPhoneRings(tx, userId)) },
        });
        await tx.refreshToken.create({ data: { userId, deviceId: device.id, ...input.refresh } });
        await this.audit(tx, userId, kind === 'RESTORE' ? 'ACCOUNT_RESTORED' : 'ACCOUNT_REACTIVATED');
        await tx.auditEvent.create({ data: { userId, action: 'DEVICE_ADDED', resourceType: 'DEVICE', resourceId: device.id } });
        await this.audit(tx, userId, 'LOGIN');
        return { status: 'ok' as const, device: { id: device.id }, patientProfileId: pid, profileComplete: profile.profileCompletedAt !== null, recoveryCodeUsed };
      });
    } catch (err) {
      if (err instanceof Rollback && err.reason !== 'not_active') return { status: err.reason };
      throw err;
    }
  }

  /** D5: the closed pauses, oldest first. An open pause (the account is paused right now) is not listed: nobody can read it. */
  async pauses(patientProfileId: string): Promise<PauseView[]> {
    const rows = await this.prisma.accountPause.findMany({
      where: { patientProfileId, endedAt: { not: null } },
      orderBy: { startedAt: 'asc' },
      select: { startedAt: true, endedAt: true },
    });
    return rows.map((r) => ({ startedAt: r.startedAt.toISOString(), endedAt: r.endedAt!.toISOString() }));
  }
}
