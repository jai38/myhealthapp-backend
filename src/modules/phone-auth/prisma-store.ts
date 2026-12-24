import { receiptNotice } from '../legal/notices.js';
import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { PHONE_AUTH_LIMITS } from './limits.js';
import {
  PROFILE_NAME_PLACEHOLDER,
  type ChallengeRow,
  type ConsentKind,
  type CountKey,
  type DeviceRow,
  type OtpChannel,
  type OtpDelivery,
  type OtpPurpose,
  type OtpRequestRow,
  type PhoneAuthStore,
  type PhoneUserRow,
  type ProfilePatch,
  type ProfileUpdate,
  type ConsentAction,
  type ProfileView,
  type AttemptReservation,
  type NewRefreshToken,
  type ProofRow,
  type RefreshRow,
} from './phone-auth-store.js';
import { runTransaction, inOneScope } from '../persistence/database.js';
import { canRing, noPhoneRings } from '../persistence/reminder-phone.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';

const FINAL_DELIVERY: OtpDelivery[] = ['DELIVERED', 'WHATSAPP_UNAVAILABLE', 'FAILED'];

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002';
}

const userSelect = {
  id: true,
  phoneE164: true,
  createdAt: true,
  lastActiveAt: true,
  recoveryCodeHmac: true,
  recoveryCodeCreatedAt: true,
  recoveryCodeConfirmedAt: true,
  recoveryCodeUsedAt: true,
  accountState: true,
  deactivatedAt: true,
  deletionRequestedAt: true,
  purgeAfter: true,
  patientProfile: { select: { id: true, profileCompletedAt: true } },
} as const;

type SelectedUser = {
  id: string;
  phoneE164: string | null;
  createdAt: Date;
  lastActiveAt: Date | null;
  recoveryCodeHmac: string | null;
  recoveryCodeCreatedAt: Date | null;
  recoveryCodeConfirmedAt: Date | null;
  recoveryCodeUsedAt: Date | null;
  accountState: 'ACTIVE' | 'DEACTIVATED' | 'PENDING_DELETION';
  deactivatedAt: Date | null;
  deletionRequestedAt: Date | null;
  purgeAfter: Date | null;
  patientProfile: { id: string; profileCompletedAt: Date | null } | null;
};

function toUser(u: SelectedUser | null): PhoneUserRow | null {
  if (!u || !u.phoneE164 || !u.patientProfile) return null;
  return {
    id: u.id,
    phoneE164: u.phoneE164,
    patientProfileId: u.patientProfile.id,
    createdAt: u.createdAt,
    lastActiveAt: u.lastActiveAt,
    recoveryCodeHmac: u.recoveryCodeHmac,
    recoveryCodeCreatedAt: u.recoveryCodeCreatedAt,
    recoveryCodeConfirmedAt: u.recoveryCodeConfirmedAt,
    recoveryCodeUsedAt: u.recoveryCodeUsedAt,
    profileCompletedAt: u.patientProfile.profileCompletedAt,
    accountState: u.accountState,
    deactivatedAt: u.deactivatedAt,
    deletionRequestedAt: u.deletionRequestedAt,
    purgeAfter: u.purgeAfter,
  };
}

/** Thrown inside a transaction to undo it and report 'expired'. */
class RollbackExpired extends Error {}

function isoDate(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

export class PrismaPhoneAuthStore implements PhoneAuthStore {
  constructor(private readonly prisma: PrismaClient) {}

  // -- codes -----------------------------------------------------------------

  async createOtpRequest(row: Parameters<PhoneAuthStore['createOtpRequest']>[0], now: Date): Promise<OtpRequestRow> {
    return (await this.prisma.otpRequest.create({ data: { ...row, createdAt: now } })) as OtpRequestRow;
  }

  async cancelOpenOtpRequests(phoneHmac: string, installIdHmac: string, now: Date): Promise<void> {
    await this.prisma.otpRequest.updateMany({
      where: { phoneHmac, installIdHmac, consumedAt: null, cancelledAt: null },
      data: { cancelledAt: now },
    });
  }

  async countOtpRequests(key: CountKey, since: Date, channel?: OtpChannel): Promise<number> {
    const base = key === 'all' ? { createdAt: { gte: since } } : { ...key, createdAt: { gte: since } };
    return this.prisma.otpRequest.count({ where: channel ? { ...base, channel } : base });
  }

  async nthOtpRequestTime(key: CountKey, since: Date, skip: number, channel?: OtpChannel): Promise<Date | null> {
    const base = key === 'all' ? { createdAt: { gte: since } } : { ...key, createdAt: { gte: since } };
    const row = await this.prisma.otpRequest.findFirst({ where: channel ? { ...base, channel } : base, orderBy: { createdAt: 'asc' }, skip, select: { createdAt: true } });
    return row?.createdAt ?? null;
  }

  async otpRequestsForNumber(phoneHmac: string, since: Date) {
    return this.prisma.otpRequest.findMany({
      where: { phoneHmac, createdAt: { gte: since } },
      select: { createdAt: true, installIdHmac: true, ipHmac: true, consumedAt: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async otpRequestTimes(phoneHmac: string, since: Date, channel?: OtpChannel): Promise<Date[]> {
    const rows = await this.prisma.otpRequest.findMany({
      where: { phoneHmac, createdAt: { gte: since }, ...(channel ? { channel } : {}) },
      select: { createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => r.createdAt);
  }

  async hasWhatsAppAttempt(phoneHmac: string, installIdHmac: string, purpose: OtpPurpose, since: Date): Promise<boolean> {
    const n = await this.prisma.otpRequest.count({
      where: { phoneHmac, installIdHmac, purpose, channel: 'WHATSAPP', createdAt: { gte: since } },
    });
    return n > 0;
  }

  async getOtpRequest(id: string): Promise<OtpRequestRow | null> {
    if (!isUuid(id)) return null;
    return (await this.prisma.otpRequest.findUnique({ where: { id } })) as OtpRequestRow | null;
  }

  async reserveAttempt(id: string, now: Date): Promise<number | null> {
    // One conditional UPDATE ... RETURNING: Postgres serialises concurrent tries on the row.
    const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
      UPDATE "otp_requests" SET "attempts" = "attempts" + 1
      WHERE "id" = ${id}::uuid AND "consumed_at" IS NULL AND "cancelled_at" IS NULL
        AND "expires_at" > ${now} AND "attempts" < ${PHONE_AUTH_LIMITS.maxAttemptsPerCode}
      RETURNING "attempts"`;
    return rows[0]?.attempts ?? null;
  }

  async lockedOtpRequests(phoneHmac: string, since: Date): Promise<Array<{ createdAt: Date; installIdHmac: string; ipHmac: string }>> {
    const rows = await this.prisma.otpRequest.findMany({
      where: { phoneHmac, createdAt: { gte: since }, consumedAt: null, attempts: { gte: PHONE_AUTH_LIMITS.maxAttemptsPerCode } },
      select: { createdAt: true, installIdHmac: true, ipHmac: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows;
  }

  async useWebDeletionToken(id: string, now: Date): Promise<boolean> {
    const done = await this.prisma.otpRequest.updateMany({ where: { id, purpose: 'WEB_DELETION', consumedAt: { not: null }, cancelledAt: null }, data: { cancelledAt: now } });
    return done.count === 1;
  }

  async consumeOtpRequest(id: string, now: Date): Promise<boolean> {
    const updated = await this.prisma.otpRequest.updateMany({
      where: {
        id,
        consumedAt: null,
        cancelledAt: null,
        expiresAt: { gt: now },
        attempts: { lte: PHONE_AUTH_LIMITS.maxAttemptsPerCode },
      },
      data: { consumedAt: now },
    });
    return updated.count === 1;
  }

  async setDelivery(id: string, delivery: OtpDelivery, providerMessageId?: string): Promise<void> {
    await this.prisma.otpRequest.update({
      where: { id },
      data: { delivery, ...(providerMessageId ? { providerMessageId } : {}) },
    });
  }

  async setDeliveryByProviderId(providerMessageId: string, delivery: OtpDelivery): Promise<void> {
    await this.prisma.otpRequest.updateMany({
      where: { providerMessageId, delivery: { notIn: FINAL_DELIVERY } },
      data: { delivery },
    });
  }

  async purgeOtpRequestsBefore(cutoff: Date): Promise<void> {
    await this.prisma.otpRequest.deleteMany({ where: { createdAt: { lt: cutoff } } });
  }

  // -- users -----------------------------------------------------------------

  async findUserByPhone(phoneE164: string): Promise<PhoneUserRow | null> {
    return toUser(await this.prisma.user.findUnique({ where: { phoneE164 }, select: userSelect }));
  }

  readTogether<T>(fn: () => Promise<T>): Promise<T> {
    return inOneScope(this.prisma, fn);
  }

  async getUser(userId: string): Promise<PhoneUserRow | null> {
    if (!isUuid(userId)) return null;
    return toUser(await this.prisma.user.findUnique({ where: { id: userId }, select: userSelect }));
  }

  async createPhoneUser(phoneE164: string, now: Date): Promise<{ user: PhoneUserRow; created: boolean }> {
    // Look first, so the usual returning-user path doesn't raise (and log) a unique violation.
    const existing = await this.findUserByPhone(phoneE164);
    if (existing) return { user: existing, created: false };
    try {
      // User, patient and the owner's access row in one transaction: a user never exists without access.
      const created = await runTransaction(this.prisma, async (tx) => {
        const user = await tx.user.create({
          data: {
            phoneE164,
            phoneVerifiedAt: now,
            lastActiveAt: now,
            authProvider: 'PHONE',
            isVerified: true,
            patientProfile: { create: { fullName: PROFILE_NAME_PLACEHOLDER } },
          },
          select: userSelect,
        });
        await tx.patientAccess.create({ data: { userId: user.id, patientProfileId: user.patientProfile!.id, role: 'OWNER' } });
        return user;
      });
      return { user: toUser(created)!, created: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const existing = await this.findUserByPhone(phoneE164);
      if (!existing) throw err;
      return { user: existing, created: false };
    }
  }

  async touchUser(userId: string, now: Date): Promise<void> {
    await this.prisma.user.updateMany({ where: { id: userId }, data: { lastActiveAt: now } });
  }

  async changePhone(
    userId: string,
    phoneE164: string,
    keepDeviceId: string,
    now: Date,
    proof?: { proofId: string; consumeRecoveryHmac?: string; newRecoveryHmac?: string },
  ): Promise<{ status: 'taken' } | { status: 'expired' } | { status: 'ok'; signedOut: number }> {
    try {
      const signedOut = await runTransaction(this.prisma, async (tx) => {
        if (proof) {
          const used = await tx.proofToken.updateMany({
            where: { id: proof.proofId, userId, kind: 'PHONE_CHANGE', consumedAt: null, expiresAt: { gt: now } },
            data: { consumedAt: now },
          });
          if (used.count !== 1) throw new RollbackExpired();
          if (proof.consumeRecoveryHmac) {
            // The recovery code proved the change, so it is used up, and the new one is stored (unconfirmed).
            const swapped = await tx.user.updateMany({
              where: { id: userId, recoveryCodeHmac: proof.consumeRecoveryHmac },
              data: {
                recoveryCodeHmac: proof.newRecoveryHmac ?? null,
                recoveryCodeCreatedAt: proof.newRecoveryHmac ? now : null,
                recoveryCodeConfirmedAt: null,
                recoveryCodeUsedAt: proof.newRecoveryHmac ? null : now,
              },
            });
            if (swapped.count !== 1) throw new RollbackExpired();
            await tx.auditEvent.create({ data: { userId, action: 'RECOVERY_CODE_USED', resourceType: 'USER', resourceId: userId } });
            if (proof.newRecoveryHmac) {
              await tx.auditEvent.create({ data: { userId, action: 'RECOVERY_CODE_CREATED', resourceType: 'USER', resourceId: userId } });
            }
          }
        }
        await tx.user.update({ where: { id: userId }, data: { phoneE164, phoneVerifiedAt: now } });
        const others = await tx.device.findMany({ where: { userId, revokedAt: null, NOT: { id: keepDeviceId } }, select: { id: true } });
        const ids = others.map((d) => d.id);
        if (ids.length > 0) {
          await tx.device.updateMany({ where: { id: { in: ids } }, data: { revokedAt: now } });
          await tx.refreshToken.updateMany({ where: { deviceId: { in: ids }, revokedAt: null }, data: { revokedAt: now } });
        }
        await tx.auditEvent.create({ data: { userId, action: 'PHONE_CHANGED', resourceType: 'USER', resourceId: userId } });
        return ids.length;
      });
      return { status: 'ok', signedOut };
    } catch (err) {
      if (err instanceof RollbackExpired) return { status: 'expired' };
      // The unique number belongs to someone else: the whole transaction rolled back.
      if (isUniqueViolation(err)) return { status: 'taken' };
      throw err;
    }
  }

  async recoverAccount(input: {
    userId: string;
    proofId: string;
    phoneE164: string;
    oldRecoveryHmac: string;
    newRecoveryHmac: string;
    device: { installIdHmac: string; name: string; platform: string; model: string | null };
    refresh: NewRefreshToken;
    now: Date;
  }): Promise<{ status: 'taken' } | { status: 'expired' } | { status: 'ok'; device: DeviceRow; signedOut: number }> {
    const { userId, now } = input;
    try {
      return await runTransaction(this.prisma, async (tx) => {
        const used = await tx.proofToken.updateMany({
          where: { id: input.proofId, userId, kind: 'RECOVERY', consumedAt: null, expiresAt: { gt: now } },
          data: { consumedAt: now },
        });
        if (used.count !== 1) throw new RollbackExpired();
        // The old code works once: this update is the single winner, and it also moves the number.
        const moved = await tx.user.updateMany({
          where: { id: userId, recoveryCodeHmac: input.oldRecoveryHmac },
          data: {
            phoneE164: input.phoneE164,
            phoneVerifiedAt: now,
            lastActiveAt: now,
            recoveryCodeHmac: input.newRecoveryHmac,
            recoveryCodeCreatedAt: now,
            recoveryCodeConfirmedAt: null,
            recoveryCodeUsedAt: null,
          },
        });
        if (moved.count !== 1) throw new RollbackExpired();

        const before = await tx.device.findMany({ where: { userId, revokedAt: null }, select: { id: true } });
        await tx.device.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
        await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });

        const device = await tx.device.create({
          data: { userId, installIdHmac: input.device.installIdHmac, name: input.device.name, platform: input.device.platform, model: input.device.model, createdAt: now, lastSeenAt: now, remindersEnabled: canRing(input.device.platform) },
        });
        await tx.refreshToken.create({ data: { userId, deviceId: device.id, ...input.refresh } });

        const audit = (action: string, resourceType: string, resourceId: string) =>
          tx.auditEvent.create({ data: { userId, action, resourceType, resourceId } });
        await audit('RECOVERY_CODE_USED', 'USER', userId);
        await audit('RECOVERY_CODE_CREATED', 'USER', userId);
        await audit('PHONE_CHANGED', 'USER', userId);
        await audit('ACCOUNT_RECOVERED', 'USER', userId);
        await audit('DEVICE_ADDED', 'DEVICE', device.id);
        await audit('LOGIN', 'USER', userId);
        return { status: 'ok' as const, device, signedOut: before.length };
      });
    } catch (err) {
      if (err instanceof RollbackExpired) return { status: 'expired' };
      if (isUniqueViolation(err)) return { status: 'taken' };
      throw err;
    }
  }

  async setRecoveryCode(userId: string, hmac: string | null, now: Date): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { recoveryCodeHmac: hmac, recoveryCodeCreatedAt: hmac ? now : null, recoveryCodeConfirmedAt: null, recoveryCodeUsedAt: null },
    });
  }

  async consumeRecoveryCode(userId: string, hmac: string, now: Date): Promise<boolean> {
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, recoveryCodeHmac: hmac },
      data: { recoveryCodeHmac: null, recoveryCodeCreatedAt: null, recoveryCodeConfirmedAt: null, recoveryCodeUsedAt: now },
    });
    return updated.count === 1;
  }

  async confirmRecoveryCode(userId: string, now: Date): Promise<'confirmed' | 'none'> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { recoveryCodeHmac: true } });
    if (!user?.recoveryCodeHmac) return 'none';
    // Only the first tick sets the time; ticking again changes nothing.
    await this.prisma.user.updateMany({ where: { id: userId, recoveryCodeHmac: { not: null }, recoveryCodeConfirmedAt: null }, data: { recoveryCodeConfirmedAt: now } });
    return 'confirmed';
  }

  // -- recovery-code try counters ---------------------------------------------

  async reserveRecoveryAttempt(keyHmac: string, now: Date, max: number, lockSeconds: number, windowSeconds: number): Promise<AttemptReservation> {
    const lockUntil = new Date(now.getTime() + lockSeconds * 1000);
    const windowCut = new Date(now.getTime() - windowSeconds * 1000);
    // One conditional upsert: Postgres serialises concurrent tries on the row, and the try that reaches `max`
    // locks the key in the same statement, so a parallel try after it finds the lock.
    const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
      INSERT INTO "recovery_attempts" ("key_hmac", "attempts", "locked_until", "updated_at")
      VALUES (${keyHmac}, 1, CASE WHEN 1 >= ${max}::int THEN ${lockUntil}::timestamp ELSE NULL END, ${now}::timestamp)
      ON CONFLICT ("key_hmac") DO UPDATE SET
        "attempts" = CASE WHEN ("recovery_attempts"."locked_until" IS NOT NULL AND "recovery_attempts"."locked_until" <= ${now}::timestamp)
                            OR "recovery_attempts"."updated_at" <= ${windowCut}::timestamp
                          THEN 1 ELSE "recovery_attempts"."attempts" + 1 END,
        "locked_until" = CASE WHEN (CASE WHEN ("recovery_attempts"."locked_until" IS NOT NULL AND "recovery_attempts"."locked_until" <= ${now}::timestamp)
                                           OR "recovery_attempts"."updated_at" <= ${windowCut}::timestamp
                                         THEN 1 ELSE "recovery_attempts"."attempts" + 1 END) >= ${max}::int
                              THEN ${lockUntil}::timestamp ELSE NULL END,
        "updated_at" = ${now}::timestamp
      WHERE "recovery_attempts"."locked_until" IS NULL OR "recovery_attempts"."locked_until" <= ${now}::timestamp
      RETURNING "attempts"`;
    if (rows[0]) return { ok: true, attempts: rows[0].attempts };
    const row = await this.prisma.recoveryAttempt.findUnique({ where: { keyHmac }, select: { lockedUntil: true } });
    const wait = row?.lockedUntil ? Math.ceil((row.lockedUntil.getTime() - now.getTime()) / 1000) : lockSeconds;
    return { ok: false, retryAfterSeconds: Math.max(1, wait) };
  }

  async clearRecoveryAttempts(keyHmac: string): Promise<void> {
    await this.prisma.recoveryAttempt.deleteMany({ where: { keyHmac } });
  }

  async purgeRecoveryAttemptsBefore(cutoff: Date): Promise<void> {
    await this.prisma.recoveryAttempt.deleteMany({ where: { updatedAt: { lt: cutoff } } });
  }

  // -- proofs ------------------------------------------------------------------

  async consumeProof(proofId: string, userId: string, now: Date): Promise<boolean> {
    const done = await this.prisma.proofToken.updateMany({ where: { id: proofId, userId, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
    return done.count === 1;
  }

  async createProof(row: Omit<ProofRow, 'id' | 'consumedAt'>, now: Date): Promise<ProofRow> {
    return (await this.prisma.proofToken.create({ data: { ...row, createdAt: now } })) as ProofRow;
  }

  async purgeProofsBefore(cutoff: Date): Promise<void> {
    await this.prisma.proofToken.deleteMany({ where: { expiresAt: { lt: cutoff } } });
  }

  async findProof(tokenHash: string): Promise<ProofRow | null> {
    return (await this.prisma.proofToken.findUnique({ where: { tokenHash } })) as ProofRow | null;
  }

  async getProfile(userId: string): Promise<ProfileView | null> {
    const p = await this.prisma.patientProfile.findUnique({ where: { userId } });
    if (!p) return null;
    return {
      fullName: p.fullName,
      dateOfBirth: isoDate(p.dateOfBirth),
      gender: p.gender,
      genderSelfDescription: p.genderSelfDescription,
      contactEmail: p.contactEmail,
      profileCompletedAt: p.profileCompletedAt,
      updatedAt: p.updatedAt,
    };
  }

  async updateProfile(userId: string, update: ProfileUpdate): Promise<void> {
    await this.prisma.patientProfile.update({
      where: { userId },
      data: {
        fullName: update.fullName,
        dateOfBirth: new Date(`${update.dateOfBirth}T00:00:00.000Z`),
        gender: update.gender,
        genderSelfDescription: update.genderSelfDescription,
        contactEmail: update.contactEmail,
        profileCompletedAt: update.completedAt,
      },
    });
  }

  async patchProfile(userId: string, patch: ProfilePatch, ifMatch?: IfMatch): Promise<void> {
    await runTransaction(this.prisma, async (tx) => {
      if (ifMatch) {
        const row = await tx.patientProfile.findUnique({ where: { userId }, select: { id: true } });
        if (row) await assertFresh(tx, 'patient_profiles', userId, ifMatch);
      }
      await tx.patientProfile.update({
        where: { userId },
        data: {
          ...(patch.fullName !== undefined ? { fullName: patch.fullName } : {}),
          ...(patch.dateOfBirth !== undefined ? { dateOfBirth: new Date(`${patch.dateOfBirth}T00:00:00.000Z`) } : {}),
          ...(patch.gender !== undefined ? { gender: patch.gender } : {}),
          ...(patch.genderSelfDescription !== undefined ? { genderSelfDescription: patch.genderSelfDescription } : {}),
          ...(patch.contactEmail !== undefined ? { contactEmail: patch.contactEmail } : {}),
        },
      });
    });
  }

  async ensureSupportReference(userId: string): Promise<string> {
    const existing = await this.prisma.user.findUnique({ where: { id: userId }, select: { supportReference: true } });
    if (existing?.supportReference) return existing.supportReference;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = newSupportReference();
      try {
        const updated = await this.prisma.user.updateMany({ where: { id: userId, supportReference: null }, data: { supportReference: candidate } });
        if (updated.count === 1) return candidate;
        // Another request set it first.
        const now = await this.prisma.user.findUnique({ where: { id: userId }, select: { supportReference: true } });
        if (now?.supportReference) return now.supportReference;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    throw new Error('Could not make a support reference');
  }

  async findDeviceRevokedSince(userId: string, installIdHmac: string, since: Date): Promise<DeviceRow | null> {
    return this.prisma.device.findFirst({ where: { userId, installIdHmac, revokedAt: { gte: since } }, orderBy: { revokedAt: 'desc' } });
  }

  // -- consent ---------------------------------------------------------------

  async addConsent(userId: string, kind: ConsentKind, version: string, now: Date, action: ConsentAction = 'GRANTED'): Promise<void> {
    // EG-04: the receipt binds to the registered text (hash and language) of the version accepted.
    const notice = receiptNotice(kind, version);
    await this.prisma.consentRecord.create({ data: { userId, kind, version, action, acceptedAt: now, textSha256: notice?.textSha256 ?? null, language: notice?.language ?? null } });
  }

  async latestConsent(userId: string, kind: ConsentKind): Promise<{ version: string; acceptedAt: Date; action: ConsentAction } | null> {
    return this.prisma.consentRecord.findFirst({
      where: { userId, kind },
      // T5-24: two rows in the same instant: the withdrawal wins (the safe reading).
      orderBy: [{ acceptedAt: 'desc' }, { action: 'desc' }],
      select: { version: true, acceptedAt: true, action: true },
    });
  }

  // -- devices ---------------------------------------------------------------

  async findActiveDevice(userId: string, installIdHmac: string): Promise<DeviceRow | null> {
    return this.prisma.device.findFirst({ where: { userId, installIdHmac, revokedAt: null } });
  }

  async getDevice(deviceId: string): Promise<DeviceRow | null> {
    if (!isUuid(deviceId)) return null;
    return this.prisma.device.findUnique({ where: { id: deviceId } });
  }

  async createDevice(row: { userId: string; installIdHmac: string; name: string; platform: string; model: string | null }, now: Date): Promise<DeviceRow> {
    return runTransaction(this.prisma, async (tx) => {
      const remindersEnabled = canRing(row.platform) && (await noPhoneRings(tx, row.userId));
      return tx.device.create({ data: { ...row, createdAt: now, lastSeenAt: now, remindersEnabled } });
    });
  }

  async setDeviceModel(deviceId: string, model: string): Promise<void> {
    await this.prisma.device.updateMany({ where: { id: deviceId }, data: { model } });
  }

  async listActiveDevices(userId: string): Promise<DeviceRow[]> {
    return this.prisma.device.findMany({ where: { userId, revokedAt: null }, orderBy: { lastSeenAt: 'desc' } });
  }

  async touchDevice(deviceId: string, now: Date): Promise<void> {
    await this.prisma.device.updateMany({ where: { id: deviceId }, data: { lastSeenAt: now } });
  }

  async revokeDevice(userId: string, deviceId: string, now: Date): Promise<boolean> {
    if (!isUuid(deviceId)) return false;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.device.updateMany({ where: { id: deviceId, userId, revokedAt: null }, data: { revokedAt: now } });
      if (updated.count !== 1) return false;
      await tx.refreshToken.updateMany({ where: { deviceId, revokedAt: null }, data: { revokedAt: now } });
      return true;
    });
  }

  async revokeOtherDevices(userId: string, keepDeviceId: string, now: Date): Promise<number> {
    if (!isUuid(keepDeviceId)) return 0;
    return runTransaction(this.prisma, async (tx) => {
      const others = await tx.device.findMany({ where: { userId, revokedAt: null, NOT: { id: keepDeviceId } }, select: { id: true } });
      const ids = others.map((d) => d.id);
      if (ids.length === 0) return 0;
      await tx.device.updateMany({ where: { id: { in: ids }, userId }, data: { revokedAt: now } });
      await tx.refreshToken.updateMany({ where: { userId, deviceId: { in: ids }, revokedAt: null }, data: { revokedAt: now } });
      // Sessions with no device (older email sessions) are other sessions too.
      await tx.refreshToken.updateMany({ where: { userId, deviceId: null, revokedAt: null }, data: { revokedAt: now } });
      return ids.length;
    });
  }

  // -- refresh tokens --------------------------------------------------------

  async createRefreshToken(row: Omit<RefreshRow, 'id' | 'revokedAt'>): Promise<void> {
    await this.prisma.refreshToken.create({ data: row });
  }

  async findRefreshToken(tokenHash: string): Promise<RefreshRow | null> {
    return this.prisma.refreshToken.findUnique({ where: { tokenHash } });
  }

  async rotateRefreshToken(id: string, now: Date, next: Omit<RefreshRow, 'id' | 'revokedAt'>): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      // The row lock makes a second rotation wait here, then find nothing to claim once the replacement is committed.
      const updated = await tx.refreshToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } });
      if (updated.count !== 1) return false;
      await tx.refreshToken.create({ data: next });
      return true;
    });
  }

  async hasLiveRefreshToken(familyId: string): Promise<boolean> {
    if (!isUuid(familyId)) return false;
    return (await this.prisma.refreshToken.findFirst({ where: { familyId, revokedAt: null }, select: { id: true } })) !== null;
  }

  async revokeFamily(familyId: string, now: Date): Promise<void> {
    await this.prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: now } });
  }

  // -- second factor ---------------------------------------------------------

  async createChallenge(row: Omit<ChallengeRow, 'id' | 'attempts' | 'consumedAt'>): Promise<ChallengeRow> {
    return this.prisma.secondFactorChallenge.create({ data: row });
  }

  async findChallenge(tokenHash: string): Promise<ChallengeRow | null> {
    return this.prisma.secondFactorChallenge.findUnique({ where: { tokenHash } });
  }

  async reserveChallengeAttempt(id: string, now: Date): Promise<number | null> {
    const rows = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
      UPDATE "second_factor_challenges" SET "attempts" = "attempts" + 1
      WHERE "id" = ${id}::uuid AND "consumed_at" IS NULL
        AND "expires_at" > ${now} AND "attempts" < ${PHONE_AUTH_LIMITS.maxSecondFactorAttempts}
      RETURNING "attempts"`;
    return rows[0]?.attempts ?? null;
  }

  async consumeChallenge(id: string, now: Date): Promise<boolean> {
    const updated = await this.prisma.secondFactorChallenge.updateMany({
      where: { id, consumedAt: null, expiresAt: { gt: now }, attempts: { lte: PHONE_AUTH_LIMITS.maxSecondFactorAttempts } },
      data: { consumedAt: now },
    });
    return updated.count === 1;
  }

  async hasAudit(userId: string, action: string): Promise<boolean> {
    return (await this.prisma.auditEvent.count({ where: { userId, action } })) > 0;
  }

  async audit(userId: string, action: string, resourceType: string, resourceId?: string): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { userId, action, resourceType, resourceId } });
    } catch {
      // An audit failure must not fail a sign-in.
    }
  }
}

const SUPPORT_REFERENCE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** AYR- plus 6 random characters from an alphabet with no look-alikes (D7). It never encodes the account id. */
export function newSupportReference(): string {
  let out = 'AYR-';
  for (let i = 0; i < 6; i += 1) out += SUPPORT_REFERENCE_ALPHABET[crypto.randomInt(SUPPORT_REFERENCE_ALPHABET.length)];
  return out;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
