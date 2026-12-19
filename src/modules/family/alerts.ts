import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { runAsPatient } from '../persistence/patient-context.js';
import { patientNameOrNull } from '../auth/patient-profile-repository.js';
import { createItem } from '../notifications/events.js';
import type { PushMessage, PushSender } from '../notifications/push.js';
import { DisabledPushSender } from '../notifications/push.js';
import type { MedicineService } from '../medicines/service.js';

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
      select: { userId: true, user: { select: { accountState: true } } },
    });
    if (!profile) return [];
    // A deactivated or waiting-for-deletion owner has no access for anyone (the guard says the same).
    if (profile.user && profile.user.accountState !== 'ACTIVE') return [];
    const grants = await this.prisma.profileGrant.findMany({
      where: { patientProfileId, status: 'ACTIVE', alertLevel: { in: ['ALL', 'CRITICAL_ONLY'] } },
      select: { granteeUserId: true },
    });
    const userIds = [...new Set([...(profile.userId ? [profile.userId] : []), ...grants.map((g) => g.granteeUserId)])];
    if (userIds.length === 0) return [];
    const tokens = await this.prisma.devicePushToken.findMany({
      where: { userId: { in: userIds }, device: { revokedAt: null, user: { accountState: 'ACTIVE' } } },
      select: { token: true, userId: true, deviceId: true, device: { select: { lockScreenNames: true } } },
    });
    return tokens.map((t) => ({ userId: t.userId, deviceId: t.deviceId, token: t.token, lockScreenNames: t.device.lockScreenNames }));
  }

  /** The follow-up for one dose. Once per dose: the bell item's dedupe key stops a second one. Returns whether it was new. */
  async notifyNotConfirmed(patientProfileId: string, dose: { courseId: string; scheduledAt: string; timeLabel: string }): Promise<boolean> {
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { fullName: true } });
    const name = patientNameOrNull(profile?.fullName);
    const dedupeKey = `not_confirmed:${dose.courseId}:${dose.scheduledAt}`;
    const fresh = await runTransaction(this.prisma, async (tx) => {
      const before = await tx.notification.count({ where: { patientProfileId, dedupeKey } });
      if (before > 0) return false;
      // Ids and a name only: never the medicine (the course id is an id).
      await createItem(tx, { patientProfileId, type: 'family_not_confirmed', dedupeKey, courseId: dose.courseId, params: { name: name ?? '', timeLabel: dose.timeLabel } });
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
    const rows = await this.prisma.profileGrant.findMany({ where: { status: 'ACTIVE', alertLevel: { in: ['ALL', 'CRITICAL_ONLY'] } }, select: { patientProfileId: true }, distinct: ['patientProfileId'] });
    let made = 0;
    for (const { patientProfileId } of rows) {
      const today = await runAsPatient(patientProfileId, () => medicines.today(patientProfileId));
      const doses = [...today.groups.flatMap((g) => g.doses), ...today.compact.flatMap((c) => c.doses)];
      for (const d of doses) {
        if (d.status !== 'NOT_CONFIRMED') continue;
        if (now.getTime() - Date.parse(d.scheduledAt) > NOT_CONFIRMED_LOOKBACK_MS) continue;
        if (await this.notifyNotConfirmed(patientProfileId, { courseId: d.courseId, scheduledAt: d.scheduledAt, timeLabel: timeLabel(d.displayTime) })) made += 1;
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
