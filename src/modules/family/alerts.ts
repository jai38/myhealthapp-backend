import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { runAsPatient } from '../persistence/patient-context.js';
import { patientNameOrNull } from '../auth/patient-profile-repository.js';
import { createItem } from '../notifications/events.js';
import type { PushMessage, PushSender } from '../notifications/push.js';
import { DisabledPushSender } from '../notifications/push.js';
import type { MedicineService } from '../medicines/service.js';
import { guardianAccessEnded } from './age.js';

/**
 * Plan v2 Phase 12 (B2): who hears about a profile, and when.
 *
 * - A dose reminder stays on the phone (scheduled from the courses). What the server sends is the follow-up for a dose that
 *   is still "not confirmed yet" after its window, to the owner's phones and the phones of every manager whose link is
 *   ACTIVE and whose level allows it: ALL and CRITICAL_ONLY get it, NONE does not. REVOKED, PENDING and
 *   PENDING_OWNER_DECISION links get nothing, whatever push tokens the person holds.
 * - The words are "not confirmed yet", never "missed" (rule 15). Nothing here records a dose: no intake entry is ever
 *   written, and delivery, dismissal or a snooze change nothing (rule 14).
 * - The bell always names the person. The lock-screen text names nobody unless that phone switched names on.
 * - Push tokens belong to a device, so the choice is per phone. The push carries ids and a type code only.
 */
export const NOT_CONFIRMED_LOOKBACK_MS = 6 * 3_600_000;

export interface Recipient {
  userId: string;
  deviceId: string;
  token: string;
  lockScreenNames: boolean;
}

export class FamilyAlerts {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: { push?: PushSender; now?: () => Date } = {},
  ) {}

  private get push(): PushSender {
    return this.options.push ?? new DisabledPushSender();
  }
  private clock(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  /** Phones to alert for a profile. Trusted code: run as system. `critical` alerts reach ALL and CRITICAL_ONLY links. */
  async recipients(patientProfileId: string): Promise<Recipient[]> {
    const profile = await this.prisma.patientProfile.findUnique({
      where: { id: patientProfileId },
      select: { userId: true, dateOfBirth: true, user: { select: { accountState: true } } },
    });
    if (!profile) return [];
    // A deactivated or waiting-for-deletion owner has no access for anyone (the guard says the same).
    if (profile.user && profile.user.accountState !== 'ACTIVE') return [];
    const grants = await this.prisma.profileGrant.findMany({
      where: { patientProfileId, status: 'ACTIVE', alertDosesNotConfirmed: true },
      select: { granteeUserId: true, role: true },
    });
    // Guardians stop hearing about the dependent on the 18th birthday.
    const ended = guardianAccessEnded(profile.dateOfBirth, this.clock());
    const userIds = [...new Set([...(profile.userId ? [profile.userId] : []), ...grants.filter((g) => !(ended && g.role === 'GUARDIAN')).map((g) => g.granteeUserId)])];
    if (userIds.length === 0) return [];
    const tokens = await this.prisma.devicePushToken.findMany({
      where: { userId: { in: userIds }, device: { revokedAt: null, user: { accountState: 'ACTIVE' } } },
      select: { token: true, userId: true, deviceId: true, device: { select: { lockScreenNames: true } } },
    });
    return tokens.map((t) => ({ userId: t.userId, deviceId: t.deviceId, token: t.token, lockScreenNames: t.device.lockScreenNames }));
  }

  /** A generic push to the profile's owner (never a name or a medicine): "Update about your profile". Best effort. */
  async pushOwner(patientProfileId: string): Promise<void> {
    if (!this.push.enabled) return;
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true } });
    if (!profile?.userId) return;
    const tokens = await this.prisma.devicePushToken.findMany({
      where: { userId: profile.userId, device: { revokedAt: null, user: { accountState: 'ACTIVE' } } },
      select: { token: true },
    });
    if (tokens.length === 0) return;
    const outcome = await this.push.send(
      tokens.map((t) => ({ to: t.token, title: 'Ayoreni', body: 'Update about your profile', data: { type: 'family_update', patientProfileId }, channelId: 'family_alerts' })),
    );
    if (outcome.invalidTokens.length > 0) await this.prisma.devicePushToken.deleteMany({ where: { token: { in: outcome.invalidTokens } } });
  }

  /**
   * R3-01: a former guardian hears that the profile was claimed, on their own phones. The name is on the lock screen only
   * where that phone switched names on.
   */
  async pushProfileClaimed(guardianUserId: string, childName: string | null): Promise<void> {
    if (!this.push.enabled) return;
    const own = await this.prisma.patientProfile.findUnique({ where: { userId: guardianUserId }, select: { id: true } });
    const tokens = await this.prisma.devicePushToken.findMany({
      where: { userId: guardianUserId, device: { revokedAt: null, user: { accountState: 'ACTIVE' } } },
      select: { token: true, device: { select: { lockScreenNames: true } } },
    });
    if (!own || tokens.length === 0) return;
    const outcome = await this.push.send(
      tokens.map((t) => ({ to: t.token, title: 'Ayoreni', body: t.device.lockScreenNames && childName ? `${childName}'s profile was claimed` : 'A profile you looked after was claimed', data: { type: 'family_update', patientProfileId: own.id }, channelId: 'family_alerts' })),
    );
    if (outcome.invalidTokens.length > 0) await this.prisma.devicePushToken.deleteMany({ where: { token: { in: outcome.invalidTokens } } });
  }

  /**
   * A manager did something the owner should hear about: changed a medicine schedule, or shared the Emergency card. The
   * owner gets a bell item with the manager's plain name (never a medicine) and a generic push; the action goes into the
   * owner's Activity as an id and an action code. Nothing is written when the actor is the owner, or the profile has no
   * owner (a child: the guardians act for them). Repeats within ten minutes make one item, and for a shared
   * card one Activity row too.
   */
  async managerAction(patientProfileId: string, actorUserId: string, kind: 'schedule_changed' | 'emergency_shared', extra: { courseId?: string } = {}): Promise<void> {
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true } });
    if (!profile || profile.userId === actorUserId) return;
    const actor = await this.prisma.patientProfile.findUnique({ where: { userId: actorUserId }, select: { fullName: true } });
    const name = patientNameOrNull(actor?.fullName) ?? '';
    const bucket = Math.floor(this.clock().getTime() / 600_000);
    const action = kind === 'schedule_changed' ? 'FAMILY_MANAGER_CHANGED_SCHEDULE' : 'FAMILY_MANAGER_SHARED_EMERGENCY_CARD';
    const fresh = await runTransaction(this.prisma, async (tx) => {
      const row = { userId: actorUserId, action, resourceType: kind === 'schedule_changed' ? 'COURSE' : 'EMERGENCY_CARD', resourceId: extra.courseId ?? patientProfileId, patientProfileId };
      if (kind === 'schedule_changed') await tx.auditEvent.create({ data: row });
      else {
        // Sharing changes nothing and is open to View only, so repeats must not fill the owner's Activity: one row per
        // manager and profile in the same ten minutes as the item. The lock keeps parallel calls to one.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${kind}:${actorUserId}:${patientProfileId}`}))`;
        const createdAt = { gte: new Date(bucket * 600_000), lt: new Date((bucket + 1) * 600_000) };
        if ((await tx.auditEvent.count({ where: { patientProfileId, userId: actorUserId, action, createdAt } })) === 0) {
          await tx.auditEvent.create({ data: { ...row, createdAt: this.clock() } });
        }
      }
      if (!profile.userId) return false;
      const dedupeKey = `${kind}:${actorUserId}:${extra.courseId ?? ''}:${bucket}`;
      if ((await tx.notification.count({ where: { patientProfileId, dedupeKey } })) > 0) return false;
      await createItem(tx, {
        patientProfileId,
        type: kind === 'schedule_changed' ? 'family_schedule_changed' : 'family_emergency_shared',
        dedupeKey,
        courseId: extra.courseId ?? null,
        params: { name },
      });
      return true;
    });
    if (fresh) await this.pushOwner(patientProfileId);
  }

  /** The follow-up for one dose. Once per dose: the bell item's dedupe key stops a second one. Returns whether it was new. */
  async notifyNotConfirmed(patientProfileId: string, dose: { courseId: string; scheduledAt: string; timeLabel: string; scheduledDate?: string; scheduledTime?: string }): Promise<boolean> {
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { fullName: true } });
    const name = patientNameOrNull(profile?.fullName);
    const dedupeKey = `not_confirmed:${dose.courseId}:${dose.scheduledAt}`;
    const fresh = await runTransaction(this.prisma, async (tx) => {
      const before = await tx.notification.count({ where: { patientProfileId, dedupeKey } });
      if (before > 0) return false;
      // Ids and a name only: never the medicine (the course id is an id).
      await createItem(tx, { patientProfileId, type: 'family_not_confirmed', dedupeKey, courseId: dose.courseId, params: { name: name ?? '', timeLabel: dose.timeLabel, ...(dose.scheduledDate && dose.scheduledTime ? { scheduledDate: dose.scheduledDate, scheduledTime: dose.scheduledTime } : {}) } });
      return true;
    });
    if (!fresh || !this.push.enabled) return fresh;
    const to = await this.recipients(patientProfileId);
    if (to.length === 0) return fresh;
    const messages: PushMessage[] = to.map((r) => ({
      to: r.token,
      title: r.lockScreenNames && name ? name : 'Ayoreni',
      body: r.lockScreenNames && name ? `${name}'s ${dose.timeLabel} dose is not confirmed yet` : 'A medicine reminder',
      data: { type: 'family_not_confirmed', patientProfileId },
      channelId: 'family_alerts',
    }));
    const outcome = await this.push.send(messages);
    if (outcome.invalidTokens.length > 0) await this.prisma.devicePushToken.deleteMany({ where: { token: { in: outcome.invalidTokens } } });
    return fresh;
  }

  /**
   * Looks at every profile somebody else manages and sends the follow-up for each dose that has become "not confirmed" in
   * the last six hours. Idempotent: run it as often as you like. Returns how many new follow-ups it made.
   */
  async sweep(medicines: MedicineService): Promise<number> {
    const now = this.clock();
    const rows = await this.prisma.profileGrant.findMany({ where: { status: 'ACTIVE', alertDosesNotConfirmed: true }, select: { patientProfileId: true }, distinct: ['patientProfileId'] });
    let made = 0;
    for (const { patientProfileId } of rows) {
      // T5-10: yesterday's doses too, so a dose at 22:00 or later is seen after midnight.
      const doses = await runAsPatient(patientProfileId, () => medicines.dosesTodayAndYesterday(patientProfileId));
      for (const d of doses) {
        if (d.status !== 'NOT_CONFIRMED') continue;
        if (now.getTime() - Date.parse(d.scheduledAt) > NOT_CONFIRMED_LOOKBACK_MS) continue;
        if (await this.notifyNotConfirmed(patientProfileId, { courseId: d.courseId, scheduledAt: d.scheduledAt, timeLabel: timeLabel(d.displayTime), scheduledDate: d.scheduledDate, scheduledTime: d.scheduledTime })) made += 1;
      }
    }
    return made;
  }
}

/** "08:00" -> "8 am", "18:30" -> "6:30 pm". */
export function timeLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const hour = h! % 12 === 0 ? 12 : h! % 12;
  return `${hour}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h! < 12 ? 'am' : 'pm'}`;
}
