import { activityLabel } from './activity-labels.js';
import { REVIEWER_ACCOUNT_CREATED } from '../phone-auth/reviewer.js';
import { indiaDate, eighteenthBirthday, guardianAccessEnded, GUARDIAN_LINK, TURNED_18 } from './age.js';
import crypto from 'node:crypto';
import type { AccessLevel, GrantAlertLevel, GrantRole, Prisma, PrismaClient, ProfileGrant } from '@prisma/client';
import { isUuid } from '../../middleware/ids.js';
import { runTransaction } from '../persistence/database.js';
import { patientNameOrNull } from '../auth/patient-profile-repository.js';
import { createItem } from '../notifications/events.js';
import type { ItemType } from '../notifications/items.js';
import type { OtpChannel } from '../phone-auth/phone-auth-store.js';
import type { PhoneAuthService, RequestCodeResult, SessionTokens } from '../phone-auth/phone-auth-service.js';
import { FAMILY_LIMITS as LIM, FamilyError, notFound } from './errors.js';

/**
 * Plan v2 Phase 12 (B2): the flows for profiles managed by another user.
 *
 * Trusted code: it works across accounts, so every call runs as system (asSystem in app.ts), after the verified token
 * proved who is calling. Every method takes the caller's `userId` from that token and checks the caller's own link to
 * whatever it touches; anything the caller has no link to is 404 (rule 4). Audit rows and events hold ids and action
 * codes only (rule 8). Nothing here writes a dose (rules 14 and 15).
 */
type Tx = Prisma.TransactionClient;

export type NumberReply = { requestId: string };

export interface FamilyOptions {
  phoneAuth: Pick<PhoneAuthService, 'requestConsentCode' | 'checkConsentCode' | 'phoneHash' | 'parseNumber' | 'sessionAfterClaim'>;
  /** FAMILY_CHILD_PROFILES_ENABLED. Off: only new child profiles are blocked. */
  childProfilesEnabled: () => boolean;
  /** Called after a change the owner should hear about (a generic push: "Update about your profile"). Best effort, never awaited by the caller's reply. */
  ownerPush?: (patientProfileId: string) => Promise<void>;
  /** R3-01: tells a former guardian's phones that the profile was claimed. Best effort. */
  claimedPush?: (guardianUserId: string, childName: string | null) => Promise<void>;
  /** Optional link put at the end of invite texts. */
  inviteUrl?: string;
  now?: () => Date;
}

const LIVE = ['PENDING', 'ACTIVE', 'PENDING_OWNER_DECISION'] as const;
const DAY_MS = 86_400_000;
const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'SELF_DESCRIBE', 'PREFER_NOT_TO_SAY'];

export { indiaDate, eighteenthBirthday };
const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
/** 00:00 India time of a YYYY-MM-DD day. */
const indiaMidnight = (day: string): Date => new Date(Date.parse(`${day}T00:00:00Z`) - 330 * 60_000);
/** When the wait that started with a handover ends. */
const waitEnds = (startedAt: Date): Date => new Date(startedAt.getTime() + LIM.handoverCoolingOffHours * 3_600_000);
/** R3-02: an objection made from the 18th birthday on (resource: the guardian objected to). One per former guardian per profile. */
const OBJECTED_AT_18 = 'FAMILY_HANDOVER_OBJECTED_AT_18';
/** R3-02: a claim invite sent by a guardian who had been objected to. Counted in audit rows, which outlive closed claims. */
const STARTED_CONTESTED = 'FAMILY_HANDOVER_STARTED_CONTESTED';
/** A handover can be started this many days before the 18th birthday. */
export const HANDOVER_LEAD_DAYS = 30;
/** The first day a handover can be started, for a child who turns 18 on `birthday18` (YYYY-MM-DD). */
export const handoverStartDay = (birthday18: string): string => new Date(Date.parse(`${birthday18}T00:00:00Z`) - HANDOVER_LEAD_DAYS * DAY_MS).toISOString().slice(0, 10);
const maskNumber = (e164: string): string => `${e164.slice(0, 3)} •••••${e164.slice(-4)}`;

export const OWNER_RELATIONSHIPS = ['CHILD', 'PARTNER', 'SIBLING', 'OTHER'] as const;
/** How the requester is related to the person they look after (requester side only; never shown to the owner). */
export const REQUESTER_RELATIONSHIPS = ['PARENT', 'PARTNER', 'SIBLING', 'GRANDPARENT', 'LEGAL_GUARDIAN', 'OTHER'] as const;
export type RequesterRelationship = (typeof REQUESTER_RELATIONSHIPS)[number];
export type RequesterLabel = { displayName?: string; relationship?: RequesterRelationship };
const lastFour = (e164: string | null): string | null => (e164 ? e164.replace(/\D/g, '').slice(-4) || null : null);

export type OwnerRelationship = (typeof OWNER_RELATIONSHIPS)[number];

/** The four per-link alert switches. */
export interface AlertSwitches {
  medicineReminders: boolean;
  dosesNotConfirmed: boolean;
  recordsToCheck: boolean;
  emergencyCardReview: boolean;
}
export const switchesOf = (g: { alertMedicineReminders: boolean; alertDosesNotConfirmed: boolean; alertRecordsToCheck: boolean; alertEmergencyCardReview: boolean }): AlertSwitches => ({
  medicineReminders: g.alertMedicineReminders,
  dosesNotConfirmed: g.alertDosesNotConfirmed,
  recordsToCheck: g.alertRecordsToCheck,
  emergencyCardReview: g.alertEmergencyCardReview,
});
/** The older single level that goes with the switches: ALL (reminders and doses), CRITICAL_ONLY (doses only), NONE. */
export const levelOf = (s: Pick<AlertSwitches, 'medicineReminders' | 'dosesNotConfirmed'>): GrantAlertLevel => (!s.dosesNotConfirmed ? 'NONE' : s.medicineReminders ? 'ALL' : 'CRITICAL_ONLY');
/** Resend is offered this long after an invite was last sent. */
const RESEND_AFTER_MS = 2 * DAY_MS;

export interface GrantRow {
  grantId: string;
  role: GrantRole;
  accessLevel: AccessLevel;
  alertLevel: GrantAlertLevel;
  status: string;
}

export class FamilyService {
  private readonly now: () => Date;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly opts: FamilyOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------- small helpers

  /** Runs `fn` and answers no sooner than the floor, so the time taken doesn't depend on whether a number is registered. */
  private async withFloor<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const out = await fn();
    const wait = LIM.responseFloorMs - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return out;
  }

  private async lockUser(tx: Tx, id: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
  }
  private async lockProfile(tx: Tx, id: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM patient_profiles WHERE id = ${id}::uuid FOR UPDATE`;
  }
  private async nameOf(userId: string): Promise<string | null> {
    const p = await this.prisma.patientProfile.findUnique({ where: { userId }, select: { fullName: true } });
    return patientNameOrNull(p?.fullName);
  }
  private async phoneOf(db: Tx | PrismaClient, userId: string): Promise<string | null> {
    return (await db.user.findUnique({ where: { id: userId }, select: { phoneE164: true } }))?.phoneE164 ?? null;
  }
  /** Profiles the caller looks after, counted the way the limit counts them: active links (children included) and requests still pending. */
  private async usedSlots(tx: Tx, userId: string, now: Date): Promise<number> {
    return (
      (await tx.profileGrant.count({ where: { granteeUserId: userId, status: 'ACTIVE' } })) +
      (await tx.profileInvite.count({ where: { inviterUserId: userId, kind: 'ADULT_MANAGE', status: 'PENDING', expiresAt: { gt: now } } }))
    );
  }
  /** Has the owner of `profileId` blocked this requester's number? (A blocked request is dropped without any sign.) */
  private async isBlocked(tx: Tx, profileId: string, requesterUserId: string): Promise<boolean> {
    const e164 = await this.phoneOf(tx, requesterUserId);
    if (!e164) return false;
    return (await tx.profileBlockedNumber.count({ where: { patientProfileId: profileId, phoneHmac: this.opts.phoneAuth.phoneHash(e164) } })) > 0;
  }
  private async ownProfileId(userId: string): Promise<string | null> {
    return (await this.prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } }))?.id ?? null;
  }
  private audit(tx: Tx, userId: string, action: string, patientProfileId: string, resourceId: string, resourceType = 'PROFILE_GRANT') {
    return tx.auditEvent.create({ data: { userId, action, resourceType, resourceId, patientProfileId } });
  }
  private event(tx: Tx, g: { id: string; patientProfileId: string }, event: Prisma.ProfileGrantEventUncheckedCreateInput['event'], actor: string | null, extra: { accessLevel?: AccessLevel; noticeVersion?: string; otpVerifiedAt?: Date } = {}) {
    return tx.profileGrantEvent.create({ data: { grantId: g.id, patientProfileId: g.patientProfileId, actorUserId: actor, event, ...extra } });
  }
  /** A bell item on a profile (ids and plain names only). Safe to repeat. */
  private item(tx: Tx, patientProfileId: string, type: ItemType, dedupeKey: string, params: Prisma.InputJsonObject) {
    return createItem(tx, { patientProfileId, type, dedupeKey, params });
  }

  private shareText(inviterName: string | null, kind: 'ADULT' | 'GUARDIAN' | 'HANDOVER'): string {
    const who = inviterName ?? 'Someone';
    const link = this.opts.inviteUrl ? ` ${this.opts.inviteUrl}` : '';
    if (kind === 'GUARDIAN') return `${who} has asked you to be a guardian of a child's health profile on Ayoreni. Open Ayoreni and sign in with this number to answer.${link}`;
    if (kind === 'HANDOVER') return `${who} is handing over your health profile on Ayoreni. Open Ayoreni, sign in with this number and confirm your date of birth.${link}`;
    return `${who} has asked to manage your health profile on Ayoreni. Open Ayoreni and sign in with this number to accept or decline.${link}`;
  }

  private parse(phone: unknown): string {
    const p = this.opts.phoneAuth.parseNumber(phone);
    if (p.ok) return p.e164;
    if (p.error === 'UNSUPPORTED_COUNTRY') throw new FamilyError(422, 'COUNTRY_NOT_SUPPORTED', 'Numbers from this country are not supported yet');
    throw new FamilyError(400, 'INVALID_PHONE', 'Enter a valid mobile number');
  }

  /** Requests and invites nobody answered in time end. Idempotent. */
  async expireDue(): Promise<{ grants: number; invites: number }> {
    const now = this.now();
    return runTransaction(this.prisma, async (tx) => {
      const due = await tx.profileGrant.findMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, select: { id: true, patientProfileId: true, granteeUserId: true } });
      for (const g of due) {
        const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: 'PENDING' }, data: { status: 'EXPIRED', endReason: 'REQUEST_EXPIRED', revokedAt: now } });
        if (r.count === 1) {
          await this.event(tx, g, 'EXPIRED', null);
          await this.audit(tx, g.granteeUserId, 'FAMILY_GRANT_EXPIRED', g.patientProfileId, g.id);
        }
      }
      const inv = await tx.profileInvite.updateMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, data: { status: 'EXPIRED' } });
      await tx.profileClaim.updateMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, data: { status: 'EXPIRED' } });
      return { grants: due.length, invites: inv.count };
    });
  }

  /** The daily chores: expiry, the "turns 18" bell item for guardians, and deleting closed rows after 30 days. Idempotent. */
  async dailyChores(): Promise<{ expired: number; turns18: number; ended: number; deleted: number }> {
    const now = this.now();
    const expired = await this.expireDue();
    const today = indiaDate(now);
    // Anyone born on or before this day turns 18 within 30 days (the handover can be started from then).
    const ahead = new Date(Date.parse(`${today}T00:00:00Z`) + HANDOVER_LEAD_DAYS * DAY_MS).toISOString().slice(0, 10);
    const cutoff = new Date(Date.UTC(Number(ahead.slice(0, 4)) - 18, Number(ahead.slice(5, 7)) - 1, Number(ahead.slice(8, 10))));
    const kids = await this.prisma.patientProfile.findMany({
      where: { kind: 'DEPENDENT', userId: null, dateOfBirth: { lte: cutoff }, grants: { some: { status: 'ACTIVE', role: 'GUARDIAN' } } },
      select: { id: true, fullName: true, dateOfBirth: true },
    });
    let turns18 = 0;
    for (const k of kids) {
      if (!k.dateOfBirth) continue;
      const on = eighteenthBirthday(isoDay(k.dateOfBirth));
      if (handoverStartDay(on) > today) continue;
      await runTransaction(this.prisma, async (tx) => {
        await this.item(tx, k.id, 'family_turns_18', `turns_18:${k.id}`, { name: patientNameOrNull(k.fullName) ?? '', on });
      });
      turns18 += 1;
    }
    const ended = await this.endGuardianshipAt18();
    const old = new Date(now.getTime() - LIM.closedRetentionDays * DAY_MS);
    const a = await this.prisma.profileInvite.deleteMany({ where: { status: { not: 'PENDING' }, updatedAt: { lt: old } } });
    const b = await this.prisma.profileClaim.deleteMany({ where: { status: { not: 'PENDING' }, createdAt: { lt: old } } });
    return { expired: expired.grants + expired.invites, turns18, ended, deleted: a.count + b.count };
  }

  /**
   * Closes the guardian grants of dependents who are 18 (India date), turns the guardian's AI-reading switch off, and tells
   * each guardian (bell and generic push). The access guard already refuses them from the birthday; this records it. The
   * profile and its data stay, waiting for the young adult to claim them. Idempotent. Returns how many grants it ended.
   */
  private async endGuardianshipAt18(): Promise<number> {
    const now = this.now();
    const where = { kind: 'DEPENDENT' as const, userId: null, grants: { some: { role: 'GUARDIAN' as const, status: { in: ['ACTIVE' as const, 'PENDING' as const] } } } };
    const due = (await this.prisma.patientProfile.findMany({ where, select: { id: true, fullName: true, dateOfBirth: true } })).filter((p) => guardianAccessEnded(p.dateOfBirth, now));
    let ended = 0;
    for (const child of due) {
      const told = await runTransaction(this.prisma, async (tx) => {
        await this.lockProfile(tx, child.id);
        // Claimed while this ran: the claim has already closed the grants.
        if (!(await tx.patientProfile.findFirst({ where: { id: child.id, userId: null }, select: { id: true } }))) return [];
        const grants = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, role: 'GUARDIAN', status: { in: ['ACTIVE', 'PENDING'] } } });
        const phones: string[] = [];
        for (const g of grants) {
          // A guardian invitation nobody answered never gave access, so it simply lapses (no claim invite for them).
          const endReason = g.status === 'ACTIVE' ? TURNED_18 : 'REQUEST_EXPIRED';
          const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: g.status }, data: { status: 'REVOKED', endReason, revokedAt: now } });
          if (r.count !== 1) continue;
          await this.event(tx, g, 'REVOKED', null);
          await this.audit(tx, g.granteeUserId, 'FAMILY_GRANT_ENDED_AT_18', child.id, g.id);
          if (g.status !== 'ACTIVE') continue;
          ended += 1;
          const gp = await tx.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { id: true } });
          if (gp) {
            await this.item(tx, gp.id, 'family_claimed', `family_turned_18:${g.id}`, { outcome: 'ended_at_18', name: patientNameOrNull(child.fullName) ?? '' });
            phones.push(gp.id);
          }
        }
        await tx.profileInvite.updateMany({ where: { patientProfileId: child.id, kind: 'SECOND_GUARDIAN', status: 'PENDING' }, data: { status: 'CANCELLED' } });
        await tx.patientProfile.update({ where: { id: child.id }, data: { aiReadingEnabled: false } });
        return phones;
      });
      for (const pid of told) await this.opts.ownerPush?.(pid).catch(() => undefined);
    }
    return ended;
  }

  /** An account made by the store reviewer's sign-in: it holds only its own data and takes part in no family link. */
  private async isReviewerAccount(userId: string): Promise<boolean> {
    return (await this.prisma.auditEvent.count({ where: { userId, action: REVIEWER_ACCOUNT_CREATED } })) > 0;
  }

  private async refuseReviewer(userId: string): Promise<void> {
    if (await this.isReviewerAccount(userId)) throw new FamilyError(403, 'NOT_AVAILABLE_FOR_THIS_ACCOUNT', 'Family profiles are not available for this account');
  }

  // ---------------------------------------------------------------- 1. adult consent

  /**
   * A manager asks to manage an adult by number. The reply never depends on whether the number is registered: the invite
   * is always written, and a pending grant is added only when the number belongs to an active account. Nothing is
   * created for the caller's own number, for a number with too many waiting requests, or for a link that already exists;
   * the caller can't tell those apart either.
   */
  async requestAccess(userId: string, input: { phone: unknown; accessLevel: AccessLevel } & RequesterLabel): Promise<NumberReply & { shareText: string }> {
    await this.refuseReviewer(userId);
    return this.withFloor(() => this.requestAccessNow(userId, input));
  }
  private async requestAccessNow(userId: string, input: { phone: unknown; accessLevel: AccessLevel } & RequesterLabel): Promise<NumberReply & { shareText: string }> {
    const e164 = this.parse(input.phone);
    const hmac = this.opts.phoneAuth.phoneHash(e164);
    const name = await this.nameOf(userId);
    const now = this.now();
    await this.expireDue();
    const requestId = await runTransaction(this.prisma, async (tx) => {
      await this.lockUser(tx, userId);
      const sent = await tx.profileInvite.count({ where: { inviterUserId: userId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
      if (sent >= LIM.maxRequestsPerDay) throw new FamilyError(429, 'RATE_LIMITED', 'Too many requests. Try again tomorrow.', { retryAfterSeconds: 3600 });
      if ((await this.usedSlots(tx, userId, now)) >= LIM.maxManagedProfiles) throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `You can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });

      const existing = await tx.profileInvite.findFirst({ where: { inviterUserId: userId, phoneHmac: hmac, kind: 'ADULT_MANAGE', status: 'PENDING' }, select: { id: true } });
      if (existing) return existing.id;
      const quiet = crypto.randomUUID();
      if ((await tx.profileInvite.count({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } } })) >= LIM.maxPendingPerNumber) return quiet;

      const target = await tx.user.findUnique({ where: { phoneE164: e164 }, select: { id: true, accountState: true, patientProfile: { select: { id: true } } } });
      if (target?.id === userId) return quiet;
      if (target && (await this.isReviewerAccount(target.id))) return quiet;
      const expiresAt = new Date(now.getTime() + LIM.requestTtlDays * DAY_MS);
      let grantId: string | null = null;
      if (target && target.accountState === 'ACTIVE' && target.patientProfile) {
        const live = await tx.profileGrant.findFirst({ where: { patientProfileId: target.patientProfile.id, granteeUserId: userId, status: { in: [...LIVE] } }, select: { id: true } });
        if (live) return quiet;
        // A blocked number: no grant and no bell item, but the invite is still written, so the requester sees exactly what
        // they see for any other number (a Pending row that expires after 7 days).
        if (!(await this.isBlocked(tx, target.patientProfile.id, userId))) {
          const g = await tx.profileGrant.create({
            data: { patientProfileId: target.patientProfile.id, granteeUserId: userId, role: 'MANAGER', accessLevel: input.accessLevel, status: 'PENDING', grantedByUserId: userId, expiresAt, requesterDisplayName: input.displayName ?? null, requesterRelationship: input.relationship ?? null },
          });
          grantId = g.id;
          await this.event(tx, g, 'REQUESTED', userId, { accessLevel: input.accessLevel });
          await this.audit(tx, userId, 'FAMILY_REQUEST_SENT', g.patientProfileId, g.id);
          await this.item(tx, g.patientProfileId, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: name ?? '', accessLevel: input.accessLevel, role: 'MANAGER' });
        }
      }
      const invite = await tx.profileInvite.create({
        data: { kind: 'ADULT_MANAGE', inviterUserId: userId, phoneHmac: hmac, phoneMasked: maskNumber(e164), accessLevel: input.accessLevel, grantId, expiresAt, lastSentAt: now, requesterDisplayName: input.displayName ?? null, requesterRelationship: input.relationship ?? null },
      });
      return invite.id;
    });
    return { requestId, shareText: this.shareText(name, 'ADULT') };
  }

  /** The invites waiting for a number that just signed up become pending requests (called once, when the account is made). */
  async onNewUser(user: { id: string; phoneE164: string; patientProfileId: string }): Promise<void> {
    // R3-07: requests made before the reviewer's account existed are not attached to it. They expire unanswered.
    if (await this.isReviewerAccount(user.id)) return;
    const now = this.now();
    const hmac = this.opts.phoneAuth.phoneHash(user.phoneE164);
    await runTransaction(this.prisma, async (tx) => {
      const invites = await tx.profileInvite.findMany({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'asc' } });
      for (const inv of invites) {
        if (inv.inviterUserId === user.id) continue;
        const inviterName = patientNameOrNull((await tx.patientProfile.findUnique({ where: { userId: inv.inviterUserId }, select: { fullName: true } }))?.fullName);
        if (inv.kind === 'ADULT_MANAGE') {
          const g = await tx.profileGrant.create({
            data: { patientProfileId: user.patientProfileId, granteeUserId: inv.inviterUserId, role: 'MANAGER', accessLevel: inv.accessLevel, status: 'PENDING', grantedByUserId: inv.inviterUserId, expiresAt: inv.expiresAt, requesterDisplayName: inv.requesterDisplayName, requesterRelationship: inv.requesterRelationship },
          });
          await tx.profileInvite.update({ where: { id: inv.id }, data: { grantId: g.id } });
          await this.event(tx, g, 'REQUESTED', inv.inviterUserId, { accessLevel: inv.accessLevel });
          await this.item(tx, user.patientProfileId, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: inviterName ?? '', accessLevel: inv.accessLevel, role: 'MANAGER' });
        } else if (inv.patientProfileId) {
          await this.lockProfile(tx, inv.patientProfileId);
          const guardians = await tx.profileGrant.count({ where: { patientProfileId: inv.patientProfileId, role: 'GUARDIAN', status: { in: ['PENDING', 'ACTIVE'] } } });
          if (guardians >= LIM.maxGuardians) {
            await tx.profileInvite.update({ where: { id: inv.id }, data: { status: 'CANCELLED' } });
            continue;
          }
          const g = await tx.profileGrant.create({
            data: { patientProfileId: inv.patientProfileId, granteeUserId: user.id, role: 'GUARDIAN', accessLevel: 'FULL', status: 'PENDING', grantedByUserId: inv.inviterUserId, expiresAt: inv.expiresAt },
          });
          await tx.profileInvite.update({ where: { id: inv.id }, data: { grantId: g.id } });
          await this.event(tx, g, 'REQUESTED', inv.inviterUserId, { accessLevel: 'FULL' });
          await this.item(tx, user.patientProfileId, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: inviterName ?? '', accessLevel: 'FULL', role: 'GUARDIAN' });
        }
      }
    });
  }

  private async dependentTurned18(db: Tx | PrismaClient, profileId: string): Promise<boolean> {
    const p = await db.patientProfile.findUnique({ where: { id: profileId }, select: { dateOfBirth: true } });
    return guardianAccessEnded(p?.dateOfBirth, this.now());
  }

  /** The grant the caller is the consenting person of: the adult owner (MANAGER) or the invited guardian (GUARDIAN). */
  private async consenterGrant(db: Tx | PrismaClient, userId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await db.profileGrant.findUnique({ where: { id: grantId }, include: { patientProfile: { select: { userId: true, fullName: true, kind: true } } } });
    if (!g) throw notFound();
    const consenter = g.role === 'GUARDIAN' ? g.granteeUserId : g.patientProfile.userId;
    if (consenter !== userId) throw notFound();
    // No guardian invitation can be answered once the dependent is 18, and the reviewer account takes part in no link.
    if (g.role === 'GUARDIAN' && g.status === 'PENDING' && (await this.dependentTurned18(db, g.patientProfileId))) throw notFound();
    if ((await this.isReviewerAccount(userId)) || (await this.isReviewerAccount(g.granteeUserId))) throw notFound();
    return g;
  }

  /**
   * Requests waiting for the caller to answer: managers asking for their profile (`kind: 'access'`), guardian invitations for a
   * child (`kind: 'access'`, role GUARDIAN), and Full-access asks from a View-only manager the caller already has
   * (`kind: 'full_access'`). `requester.phoneLast4` is the requester's own last four digits, so the caller can tell who it is.
   * Nothing the requester typed for their own side (display name, relationship) is ever returned here.
   */
  async incoming(userId: string) {
    if (await this.isReviewerAccount(userId)) return [];
    const now = this.now();
    const grants = await this.prisma.profileGrant.findMany({
      where: { status: 'PENDING', expiresAt: { gt: now }, OR: [{ role: 'MANAGER', patientProfile: { userId } }, { role: 'GUARDIAN', granteeUserId: userId }] },
      include: { patientProfile: { select: { id: true, fullName: true, dateOfBirth: true } } },
    });
    const rows: Array<{ at: Date; entry: Record<string, unknown> }> = [];
    for (const g of grants) {
      if (g.role === 'GUARDIAN' && guardianAccessEnded(g.patientProfile.dateOfBirth, now)) continue;
      rows.push({
        at: g.requestedAt,
        entry: {
          kind: 'access' as const,
          grantId: g.id,
          role: g.role,
          accessLevel: g.accessLevel,
          requestedAt: g.requestedAt.toISOString(),
          expiresAt: g.expiresAt?.toISOString() ?? null,
          requester: { name: await this.nameOf(g.grantedByUserId), phoneLast4: lastFour(await this.phoneOf(this.prisma, g.grantedByUserId)) },
          // Only a guardian invitation names the child; for an adult the profile is the caller's own.
          profile: g.role === 'GUARDIAN' ? { name: patientNameOrNull(g.patientProfile.fullName) } : null,
        },
      });
    }
    // Asks for Full access: an ACTIVE View-only manager of the caller's own profile whose request is still open (its bell item not answered).
    const own = await this.ownProfileId(userId);
    if (own) {
      const open = await this.prisma.notification.findMany({ where: { patientProfileId: own, type: 'family_full_access_request', doneAt: null }, select: { params: true } });
      const ids = open.map((n) => (n.params as Record<string, unknown>).grantId).filter((x): x is string => typeof x === 'string');
      const asks = ids.length ? await this.prisma.profileGrant.findMany({ where: { id: { in: ids }, patientProfileId: own, role: 'MANAGER', status: 'ACTIVE', accessLevel: 'VIEW', fullAccessRequestedAt: { not: null } } }) : [];
      for (const g of asks) {
        const at = g.fullAccessRequestedAt!;
        const expiresAt = new Date(at.getTime() + LIM.requestTtlDays * DAY_MS);
        if (expiresAt <= now) continue;
        rows.push({
          at,
          entry: {
            kind: 'full_access' as const,
            grantId: g.id,
            role: g.role,
            // What is being asked for, and what they have now. Allow with the code flow, then PATCH /family/access/:grantId.
            accessLevel: 'FULL' as const,
            currentAccessLevel: g.accessLevel,
            requestedAt: at.toISOString(),
            expiresAt: expiresAt.toISOString(),
            requester: { name: await this.nameOf(g.granteeUserId), phoneLast4: lastFour(await this.phoneOf(this.prisma, g.granteeUserId)) },
            // The owner's own label for this person, so the screen can say "Your daughter".
            relationship: g.ownerRelationship ?? null,
            profile: null,
          },
        });
      }
    }
    return rows.sort((a, b) => b.at.getTime() - a.at.getTime()).map((r) => r.entry);
  }

  private codePurpose(role: GrantRole) {
    return role === 'GUARDIAN' ? ('GUARDIAN_CONSENT' as const) : ('GRANT_CONSENT' as const);
  }

  /** The code goes to the consenting person's own number, tied to this grant. Also used to raise a manager to Full access. */
  async sendConsentCode(userId: string, grantId: string, input: { installId: string; ip: string; channel?: OtpChannel }): Promise<RequestCodeResult> {
    const g = await this.consenterGrant(this.prisma, userId, grantId);
    const open = g.status === 'PENDING' ? !g.expiresAt || g.expiresAt > this.now() : g.status === 'ACTIVE' && g.role === 'MANAGER';
    if (!open) throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
    return this.opts.phoneAuth.requestConsentCode({ userId, purpose: this.codePurpose(g.role), subjectId: g.id, ...input });
  }

  private async checkCode(userId: string, purpose: 'GRANT_CONSENT' | 'GUARDIAN_CONSENT', subjectId: string, requestId: string, code: string): Promise<{ requestId: string; verifiedAt: Date }> {
    const r = await this.opts.phoneAuth.checkConsentCode({ userId, purpose, subjectId, requestId, code });
    if (r.ok) return r;
    if (r.error === 'NOT_FOUND') throw notFound();
    if (r.error === 'CODE_EXPIRED') throw new FamilyError(410, 'CODE_EXPIRED', 'This code has expired. Ask for a new one.');
    if (r.error === 'WRONG_CODE') throw new FamilyError(400, 'WRONG_CODE', 'That code is not right', { attemptsLeft: r.attemptsLeft });
    if (r.error === 'LOCKED') throw new FamilyError(429, 'LOCKED', 'Too many wrong codes. Ask for a new one.', { retryAfterSeconds: r.retryAfterSeconds });
    throw notFound();
  }

  /** Uses the code up inside the caller's transaction; false when someone else already did. */
  private async consumeCode(tx: Tx, requestId: string, now: Date): Promise<void> {
    const r = await tx.otpRequest.updateMany({ where: { id: requestId, consumedAt: null, cancelledAt: null }, data: { consumedAt: now } });
    if (r.count !== 1) throw new FamilyError(410, 'CODE_EXPIRED', 'This code has expired. Ask for a new one.');
  }

  /** Allow: the code is checked, used up and the grant becomes ACTIVE with its consent receipt, in one transaction. */
  async consent(
    userId: string,
    grantId: string,
    input: { requestId: string; code: string; noticeVersion: string; accessLevel?: AccessLevel; relationship?: OwnerRelationship; guardianDeclaration?: boolean },
  ) {
    const g = await this.consenterGrant(this.prisma, userId, grantId);
    const now = this.now();
    // The adult can lower what was asked for, never raise it. A guardian always has Full access and ticks the same declaration as the first guardian.
    const level: AccessLevel = input.accessLevel ?? g.accessLevel;
    if (level !== g.accessLevel && !(g.accessLevel === 'FULL' && level === 'VIEW' && g.role === 'MANAGER')) {
      throw new FamilyError(400, 'ACCESS_CANNOT_BE_RAISED', 'You can allow less than was asked for, never more');
    }
    if (input.relationship && g.role !== 'MANAGER') throw new FamilyError(400, 'VALIDATION_ERROR', 'A relationship label applies to an adult manager only', { field: 'relationship' });
    if (g.role === 'GUARDIAN' && input.guardianDeclaration !== true) throw new FamilyError(400, 'DECLARATION_REQUIRED', 'Confirm the parental declaration to accept');
    if (g.status !== 'PENDING') throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
    if (g.expiresAt && g.expiresAt <= now) {
      await this.expireDue();
      throw new FamilyError(410, 'REQUEST_EXPIRED', 'This request has expired');
    }
    const proof = await this.checkCode(userId, this.codePurpose(g.role), g.id, input.requestId, input.code);
    await runTransaction(this.prisma, async (tx) => {
      await this.lockUser(tx, g.granteeUserId);
      if (g.role === 'GUARDIAN') await this.lockProfile(tx, g.patientProfileId);
      await this.consumeCode(tx, proof.requestId, now);
      if ((await tx.profileGrant.count({ where: { granteeUserId: g.granteeUserId, status: 'ACTIVE' } })) >= LIM.maxManagedProfiles) {
        throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `They can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });
      }
      if (g.role === 'GUARDIAN' && (await tx.profileGrant.count({ where: { patientProfileId: g.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE' } })) >= LIM.maxGuardians) {
        throw new FamilyError(409, 'GUARDIAN_LIMIT', `A child can have up to ${LIM.maxGuardians} guardians`, { max: LIM.maxGuardians });
      }
      const r = await tx.profileGrant.updateMany({
        where: { id: g.id, status: 'PENDING' },
        data: {
          status: 'ACTIVE',
          consentMethod: g.role === 'GUARDIAN' ? 'GUARDIAN_DECLARATION_OTP' : 'ADULT_OTP',
          consentOtpVerifiedAt: proof.verifiedAt,
          consentNoticeVersion: input.noticeVersion,
          consentedByUserId: userId,
          consentedAt: now,
          expiresAt: null,
          accessLevel: level,
          ...(input.relationship ? { ownerRelationship: input.relationship } : {}),
          ...(g.role === 'GUARDIAN' ? { declarationAt: now } : {}),
        },
      });
      if (r.count !== 1) throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
      await this.event(tx, g, 'CONSENTED', userId, { accessLevel: level, noticeVersion: input.noticeVersion, otpVerifiedAt: proof.verifiedAt });
      await tx.profileInvite.updateMany({ where: { grantId: g.id, status: 'PENDING' }, data: { status: 'ACCEPTED' } });
      await this.audit(tx, userId, 'FAMILY_GRANT_CONSENTED', g.patientProfileId, g.id);
    });
    return { grantId: g.id, status: 'ACTIVE' as const, accessLevel: level, ...(g.role === 'GUARDIAN' ? { consentReceipt: await this.receiptOf(g.id) } : {}) };
  }

  /**
   * The dated receipt of a consent: when it was given, the notice version and the consenting person's number, masked.
   * Shown to that person only (the guardian's own receipt on the child's screen).
   */
  private async receiptOf(grantId: string) {
    const g = await this.prisma.profileGrant.findUnique({ where: { id: grantId } });
    if (!g || !g.consentedAt) return null;
    const who = g.consentedByUserId ?? g.granteeUserId;
    const e164 = await this.phoneOf(this.prisma, who);
    return {
      grantId: g.id,
      consentedAt: g.consentedAt.toISOString(),
      phoneMasked: e164 ? maskNumber(e164) : null,
      noticeVersion: g.consentNoticeVersion,
      declarationAcceptedAt: g.declarationAt?.toISOString() ?? null,
      method: g.consentMethod,
    };
  }

  /** The guardian's own consent receipt for a child. A guardian sees theirs only; anyone else gets 404. */
  async consentReceipt(userId: string, profileId: string) {
    const g = await this.guardianGrant(userId, profileId);
    const receipt = await this.receiptOf(g.id);
    if (!receipt) throw notFound();
    return receipt;
  }

  /**
   * Decline needs no code. The requester is never told (v1.3): their invite stays Pending and ends like an unanswered one,
   * so nothing about a decline differs from silence. With `blockNumber` the requester's number is added to the answering
   * person's blocked list, so a later request from it is dropped without any sign.
   */
  async decline(userId: string, grantId: string, input: { blockNumber?: boolean } = {}) {
    const g = await this.consenterGrant(this.prisma, userId, grantId);
    const now = this.now();
    const blockerProfile = g.role === 'GUARDIAN' ? await this.ownProfileId(userId) : g.patientProfileId;
    await runTransaction(this.prisma, async (tx) => {
      const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: 'PENDING' }, data: { status: 'REVOKED', endReason: 'DECLINED', revokedAt: now, revokedByUserId: userId } });
      if (r.count !== 1) throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
      await this.event(tx, g, 'DECLINED', userId);
      await this.audit(tx, userId, 'FAMILY_GRANT_DECLINED', g.patientProfileId, g.id);
      if (input.blockNumber && blockerProfile) {
        const e164 = await this.phoneOf(tx, g.grantedByUserId);
        if (e164) {
          const hmac = this.opts.phoneAuth.phoneHash(e164);
          await tx.profileBlockedNumber.upsert({
            where: { patientProfileId_phoneHmac: { patientProfileId: blockerProfile, phoneHmac: hmac } },
            create: { patientProfileId: blockerProfile, phoneHmac: hmac, phoneMasked: maskNumber(e164) },
            update: {},
          });
          await this.audit(tx, userId, 'FAMILY_NUMBER_BLOCKED', blockerProfile, g.id);
        }
      }
    });
    return { grantId: g.id, status: 'REVOKED' as const, blocked: input.blockNumber === true };
  }

  /** The numbers the caller blocked, masked. */
  async blockedNumbers(userId: string) {
    const own = await this.ownProfileId(userId);
    if (!own) return [];
    const rows = await this.prisma.profileBlockedNumber.findMany({ where: { patientProfileId: own }, orderBy: { createdAt: 'desc' } });
    return rows.map((b) => ({ blockId: b.id, phoneMasked: b.phoneMasked, blockedAt: b.createdAt.toISOString() }));
  }

  /** Unblock: that number can send requests again. */
  async unblock(userId: string, blockId: string) {
    const own = await this.ownProfileId(userId);
    if (!own || !isUuid(blockId)) throw notFound();
    const r = await this.prisma.profileBlockedNumber.deleteMany({ where: { id: blockId, patientProfileId: own } });
    if (r.count !== 1) throw notFound();
    await this.prisma.auditEvent.create({ data: { userId, action: 'FAMILY_NUMBER_UNBLOCKED', resourceType: 'PROFILE_BLOCKED_NUMBER', resourceId: blockId, patientProfileId: own } });
    return { blockId, status: 'UNBLOCKED' as const };
  }

  /**
   * The owner changes a manager's level and/or their own relationship label for the manager. Lowering is at once; raising
   * to Full needs a fresh code to the owner's number (which also answers an "asks for Full access" request).
   */
  async changeAccessLevel(ownerUserId: string, grantId: string, input: { accessLevel?: AccessLevel; relationship?: OwnerRelationship | null; sharePrivateConditions?: boolean; requestId?: string; code?: string }) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, role: 'MANAGER', status: 'ACTIVE', patientProfile: { userId: ownerUserId } } });
    if (!g) throw notFound();
    const now = this.now();
    const target: AccessLevel = input.accessLevel ?? g.accessLevel;
    const levelChange = target !== g.accessLevel;
    let proof: { requestId: string; verifiedAt: Date } | null = null;
    if (levelChange && target === 'FULL') {
      if (!input.requestId || !input.code) throw new FamilyError(400, 'CODE_REQUIRED', 'Raising access to Full needs a code sent to your number');
      proof = await this.checkCode(ownerUserId, 'GRANT_CONSENT', g.id, input.requestId, input.code);
    }
    const shareChange = input.sharePrivateConditions !== undefined && input.sharePrivateConditions !== g.sharePrivateConditions;
    if (!levelChange && input.relationship === undefined && !shareChange) return { grantId: g.id, accessLevel: g.accessLevel, relationship: (g.ownerRelationship as OwnerRelationship | null) ?? null, sharePrivateConditions: g.sharePrivateConditions };
    await runTransaction(this.prisma, async (tx) => {
      if (proof) await this.consumeCode(tx, proof.requestId, now);
      const r = await tx.profileGrant.updateMany({
        where: { id: g.id, status: 'ACTIVE' },
        data: { ...(levelChange ? { accessLevel: target, fullAccessRequestedAt: null } : {}), ...(input.relationship !== undefined ? { ownerRelationship: input.relationship } : {}), ...(shareChange ? { sharePrivateConditions: input.sharePrivateConditions } : {}) },
      });
      if (r.count !== 1) throw notFound();
      if (shareChange) await this.audit(tx, ownerUserId, input.sharePrivateConditions ? 'FAMILY_PRIVATE_CONDITIONS_SHARED' : 'FAMILY_PRIVATE_CONDITIONS_UNSHARED', g.patientProfileId, g.id);
      if (levelChange) {
        await this.event(tx, g, 'LEVEL_CHANGED', ownerUserId, { accessLevel: target, ...(proof ? { otpVerifiedAt: proof.verifiedAt } : {}) });
        await this.audit(tx, ownerUserId, 'FAMILY_GRANT_LEVEL_CHANGED', g.patientProfileId, g.id);
        await this.closeFullAccessItems(tx, g.patientProfileId, g.id, now);
      }
    });
    const after = await this.prisma.profileGrant.findUniqueOrThrow({ where: { id: g.id }, select: { ownerRelationship: true, sharePrivateConditions: true } });
    return { grantId: g.id, accessLevel: target, relationship: (after.ownerRelationship as OwnerRelationship | null) ?? null, sharePrivateConditions: after.sharePrivateConditions };
  }

  /** The owner's bell items asking for Full access are done once the request is answered. */
  private async closeFullAccessItems(tx: Tx, ownerProfileId: string, grantId: string, now: Date): Promise<void> {
    await tx.notification.updateMany({
      where: { patientProfileId: ownerProfileId, type: 'family_full_access_request', dedupeKey: { startsWith: `full_access:${grantId}:` }, doneAt: null },
      data: { doneAt: now, doneReason: 'answered' },
    });
  }

  /**
   * A View-only manager asks for Full access. The owner gets a bell item and answers with a code (PATCH /family/access/:id).
   * One open request per link at a time; it lapses after 7 days, like any other. Asking again meanwhile changes nothing.
   */
  async requestFullAccess(userId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, granteeUserId: userId, role: 'MANAGER', status: 'ACTIVE' }, include: { patientProfile: { select: { userId: true } } } });
    if (!g || !g.patientProfile.userId) throw notFound();
    if (g.accessLevel === 'FULL') throw new FamilyError(409, 'ALREADY_FULL', 'You already have Full access');
    const now = this.now();
    const open = g.fullAccessRequestedAt && g.fullAccessRequestedAt.getTime() + LIM.requestTtlDays * DAY_MS > now.getTime();
    const requestedAt = open ? g.fullAccessRequestedAt! : now;
    if (!open) {
      const name = await this.nameOf(userId);
      await runTransaction(this.prisma, async (tx) => {
        await tx.profileGrant.update({ where: { id: g.id }, data: { fullAccessRequestedAt: now } });
        await this.audit(tx, userId, 'FAMILY_FULL_ACCESS_REQUESTED', g.patientProfileId, g.id);
        await this.item(tx, g.patientProfileId, 'family_full_access_request', `full_access:${g.id}:${now.getTime()}`, { grantId: g.id, requesterName: name ?? '' });
      });
      void this.opts.ownerPush?.(g.patientProfileId).catch(() => undefined);
    }
    return { grantId: g.id, requestedAt: requestedAt.toISOString(), expiresAt: new Date(requestedAt.getTime() + LIM.requestTtlDays * DAY_MS).toISOString() };
  }

  /** The owner declines the request for Full access. The manager is not told: their request lapses like an unanswered one. */
  async declineFullAccess(ownerUserId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, role: 'MANAGER', status: 'ACTIVE', patientProfile: { userId: ownerUserId } } });
    if (!g) throw notFound();
    await runTransaction(this.prisma, async (tx) => {
      await this.closeFullAccessItems(tx, g.patientProfileId, g.id, this.now());
      await this.audit(tx, ownerUserId, 'FAMILY_FULL_ACCESS_DECLINED', g.patientProfileId, g.id);
    });
    return { grantId: g.id, accessLevel: g.accessLevel };
  }

  // ---------------------------------------------------------------- 2. revoke

  private async endGrant(
    tx: Tx,
    g: Pick<ProfileGrant, 'id' | 'patientProfileId' | 'granteeUserId' | 'role' | 'status'>,
    by: string,
    endReason: string,
    action: string,
    event: 'REVOKED' | 'REMOVED_AT_CLAIM' = 'REVOKED',
  ): Promise<boolean> {
    const now = this.now();
    const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: { in: [...LIVE] } }, data: { status: 'REVOKED', endReason, revokedAt: now, revokedByUserId: by } });
    if (r.count !== 1) return false;
    await this.event(tx, g, event, by);
    await tx.profileInvite.updateMany({ where: { grantId: g.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    await this.audit(tx, by, action, g.patientProfileId, g.id);
    return true;
  }

  /** The owner removes a manager (or, after the handover, a former guardian). Takes effect on the manager's next request. */
  async removeAccess(ownerUserId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, status: { in: [...LIVE] }, patientProfile: { userId: ownerUserId } } });
    if (!g) throw notFound();
    // Removing a request that is still waiting is a decline: the requester must see no difference (v1.3).
    if (g.status === 'PENDING') {
      await this.decline(ownerUserId, grantId);
      return { grantId: g.id, status: 'REVOKED' as const };
    }
    const ownerName = await this.nameOf(ownerUserId);
    await runTransaction(this.prisma, async (tx) => {
      const atClaim = g.status === 'PENDING_OWNER_DECISION';
      if (!(await this.endGrant(tx, g, ownerUserId, atClaim ? 'REMOVED_AT_CLAIM' : 'REMOVED_BY_OWNER', atClaim ? 'FAMILY_GRANT_REMOVED_AT_CLAIM' : 'FAMILY_GRANT_REVOKED', atClaim ? 'REMOVED_AT_CLAIM' : 'REVOKED'))) throw notFound();
      const granteeProfile = await tx.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { id: true } });
      if (granteeProfile) await this.item(tx, granteeProfile.id, 'family_access_removed', `family_removed:${g.id}`, { direction: 'you_were_removed', name: g.requesterDisplayName ?? ownerName ?? '' });
    });
    return { grantId: g.id, status: 'REVOKED' as const };
  }

  /**
   * The grantee ends their own link (or withdraws a request). A guardian can only end their own: another guardian's id is
   * not theirs, so it is 404 (decision 5). The only guardian of a child can't walk away from the child (409): add a second
   * guardian, or delete the account.
   */
  async stopManaging(granteeUserId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, granteeUserId, status: { in: [...LIVE] } }, include: { patientProfile: { select: { userId: true } } } });
    if (!g || (g.role === 'GUARDIAN' && (await this.dependentTurned18(this.prisma, g.patientProfileId)))) throw notFound();
    const myName = await this.nameOf(granteeUserId);
    let ownerPid: string | null = null;
    const otherGuardianPids: string[] = [];
    await runTransaction(this.prisma, async (tx) => {
      if (g.role === 'GUARDIAN') {
        await this.lockProfile(tx, g.patientProfileId);
        const others = await tx.profileGrant.count({ where: { patientProfileId: g.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE', id: { not: g.id } } });
        if (g.status === 'ACTIVE' && others === 0) throw new FamilyError(409, 'SOLE_GUARDIAN', 'Add a second guardian before you stop managing this profile');
      }
      if (!(await this.endGrant(tx, g, granteeUserId, g.role === 'GUARDIAN' ? 'REMOVED_BY_GUARDIAN' : 'STOPPED_BY_MANAGER', 'FAMILY_GRANT_REVOKED'))) throw notFound();
      if (g.role === 'MANAGER' && g.patientProfile.userId) {
        const ownerProfile = await tx.patientProfile.findUnique({ where: { userId: g.patientProfile.userId }, select: { id: true } });
        if (ownerProfile) {
          await this.item(tx, ownerProfile.id, 'family_access_removed', `family_stopped:${g.id}`, { direction: 'stopped', name: myName ?? '' });
          ownerPid = ownerProfile.id;
        }
      }
      // T07-08: the child's other guardian hears it on their own profile.
      if (g.role === 'GUARDIAN' && g.status === 'ACTIVE') {
        const child = await tx.patientProfile.findUnique({ where: { id: g.patientProfileId }, select: { fullName: true } });
        const others = await tx.profileGrant.findMany({ where: { patientProfileId: g.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE', id: { not: g.id } }, select: { granteeUserId: true } });
        for (const o of others) {
          const profile = await tx.patientProfile.findUnique({ where: { userId: o.granteeUserId }, select: { id: true } });
          if (!profile) continue;
          await this.item(tx, profile.id, 'family_access_removed', `family_guardian_stopped:${g.id}`, { direction: 'guardian_stopped', name: myName ?? '', childName: child?.fullName ?? '' });
          otherGuardianPids.push(profile.id);
        }
      }
    });
    if (ownerPid && g.status === 'ACTIVE') void this.opts.ownerPush?.(ownerPid).catch(() => undefined);
    for (const pid of otherGuardianPids) void this.opts.ownerPush?.(pid).catch(() => undefined);
    return { grantId: g.id, status: 'REVOKED' as const };
  }

  /** The caller withdraws a request they sent (a waiting invite, with or without a pending grant). */
  async cancelInvite(userId: string, inviteId: string) {
    if (!isUuid(inviteId)) throw notFound();
    const inv = await this.prisma.profileInvite.findFirst({ where: { id: inviteId, inviterUserId: userId, status: 'PENDING' } });
    if (!inv) throw notFound();
    await runTransaction(this.prisma, async (tx) => {
      const r = await tx.profileInvite.updateMany({ where: { id: inv.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      if (r.count !== 1) throw notFound();
      if (inv.grantId) {
        const g = await tx.profileGrant.findUnique({ where: { id: inv.grantId } });
        if (g && g.status === 'PENDING') await this.endGrant(tx, g, userId, 'STOPPED_BY_MANAGER', 'FAMILY_GRANT_REVOKED');
      }
    });
    return { requestId: inv.id, status: 'CANCELLED' as const };
  }

  /**
   * Resend: asks the person again, available 2 days after the request was last sent. The reply is the same whoever the
   * number belongs to (a person on Ayoreni, a person who isn't, someone who declined or blocked): only a request that is
   * still waiting for an answer is brought back to the top of that person's bell. The request's 7 days don't restart.
   */
  async resendInvite(userId: string, inviteId: string): Promise<NumberReply & { shareText: string; resendAvailableAt: string }> {
    return this.withFloor(async () => {
      if (!isUuid(inviteId)) throw notFound();
      const now = this.now();
      const inv = await this.prisma.profileInvite.findFirst({ where: { id: inviteId, inviterUserId: userId, status: 'PENDING', expiresAt: { gt: now } } });
      if (!inv) throw notFound();
      const availableAt = new Date(inv.lastSentAt.getTime() + RESEND_AFTER_MS);
      if (availableAt > now) throw new FamilyError(409, 'RESEND_TOO_SOON', 'You can send this again in a little while', { availableAt: availableAt.toISOString() });
      const name = await this.nameOf(userId);
      await runTransaction(this.prisma, async (tx) => {
        await tx.profileInvite.update({ where: { id: inv.id }, data: { lastSentAt: now } });
        const g = inv.grantId ? await tx.profileGrant.findUnique({ where: { id: inv.grantId } }) : null;
        if (g && g.status === 'PENDING') {
          const ownerProfile = g.role === 'GUARDIAN' ? (await tx.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { id: true } }))?.id : g.patientProfileId;
          if (ownerProfile) await tx.notification.updateMany({ where: { patientProfileId: ownerProfile, dedupeKey: `family_request:${g.id}` }, data: { createdAt: now, readAt: null, dismissedAt: null } });
        }
      });
      return { requestId: inv.id, shareText: this.shareText(name, inv.kind === 'ADULT_MANAGE' ? 'ADULT' : 'GUARDIAN'), resendAvailableAt: new Date(now.getTime() + RESEND_AFTER_MS).toISOString() };
    });
  }

  // ---------------------------------------------------------------- lists

  /** Profiles I manage, requests I have sent, and how many more I can add. */
  async managed(userId: string) {
    const now = this.now();
    const today = indiaDate(now);
    const grants = await this.prisma.profileGrant.findMany({
      where: { granteeUserId: userId, status: { in: ['ACTIVE', 'PENDING_OWNER_DECISION'] } },
      orderBy: { createdAt: 'asc' },
      include: { patientProfile: { select: { id: true, fullName: true, kind: true, dateOfBirth: true, aiReadingEnabled: true, user: { select: { accountState: true } } } } },
    });
    const profiles = [];
    for (const g of grants) {
      const p = g.patientProfile;
      // From the 18th birthday a dependent leaves this list (it appears under endedAtEighteen), job or no job.
      if (g.role === 'GUARDIAN' && guardianAccessEnded(p.dateOfBirth, now)) continue;
      let dependent: Record<string, unknown> | null = null;
      if (p.kind === 'DEPENDENT') {
        const dob = p.dateOfBirth ? isoDay(p.dateOfBirth) : null;
        const guardians = await this.prisma.profileGrant.count({ where: { patientProfileId: p.id, role: 'GUARDIAN', status: 'ACTIVE' } });
        const turns18 = dob ? eighteenthBirthday(dob) : null;
        dependent = {
          dateOfBirth: dob,
          turnsEighteenOn: turns18,
          // A handover can be started from 30 days before the birthday; the young adult can claim only from the birthday.
          canHandOver: turns18 ? handoverStartDay(turns18) <= today : false,
          handoverStartsOn: turns18 ? handoverStartDay(turns18) : null,
          claimableFrom: turns18,
          aiReadingEnabled: p.aiReadingEnabled,
          guardianCount: guardians,
          // The warning before this account is deleted: the child's profile is deleted with it.
          soleGuardian: g.role === 'GUARDIAN' && g.status === 'ACTIVE' && guardians <= 1,
        };
      }
      const open = !!g.fullAccessRequestedAt && g.fullAccessRequestedAt.getTime() + LIM.requestTtlDays * DAY_MS > now.getTime();
      // The owner's own label for this person is never part of what the manager sees.
      profiles.push({
        grantId: g.id,
        profileId: p.id,
        name: patientNameOrNull(p.fullName),
        // What this requester calls the person, and how they are related: their own side only (null when not given).
        displayName: g.requesterDisplayName,
        relationship: g.requesterRelationship,
        // Whether the owner shares private conditions with this manager (a guardian always sees them).
        privateConditionsShared: g.role === 'GUARDIAN' || g.sharePrivateConditions,
        kind: p.kind,
        role: g.role,
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
        alerts: switchesOf(g),
        guardianAlertsLocked: g.role === 'GUARDIAN',
        status: g.status,
        // False while the owner's account is deactivated or waiting for deletion, or while the owner decides at 18.
        available: g.status === 'ACTIVE' && (!p.user || p.user.accountState === 'ACTIVE'),
        // The row stays in the list, marked, while the owner's account is paused or closing (never hidden).
        paused: !!p.user && p.user.accountState !== 'ACTIVE',
        consentedAt: g.consentedAt?.toISOString() ?? null,
        canAskForFullAccess: g.role === 'MANAGER' && g.status === 'ACTIVE' && g.accessLevel === 'VIEW' && !open,
        fullAccessRequestedAt: open ? g.fullAccessRequestedAt!.toISOString() : null,
        dependent,
      });
    }
    const name = await this.nameOf(userId);
    const invites = await this.prisma.profileInvite.findMany({ where: { inviterUserId: userId, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    const used = await this.usedSlots(this.prisma, userId, now);
    const keep = new Date(now.getTime() - LIM.closedRetentionDays * DAY_MS);
    // Requests that ended without an answer (7 days passed) or that the caller withdrew. A decline never appears here: it
    // stays Pending and then lapses like silence.
    const closed = await this.prisma.profileInvite.findMany({
      where: { inviterUserId: userId, OR: [{ status: 'PENDING', expiresAt: { lte: now, gt: keep } }, { status: 'EXPIRED', expiresAt: { gt: keep } }, { status: 'CANCELLED', updatedAt: { gt: keep } }] },
      orderBy: { createdAt: 'desc' },
    });
    return {
      profiles,
      endedAtEighteen: await this.endedAtEighteen(userId, now),
      sentRequests: invites.map((i) => {
        const resendAt = new Date(i.lastSentAt.getTime() + RESEND_AFTER_MS);
        return {
          requestId: i.id,
          kind: i.kind,
          status: 'PENDING' as const,
          phoneMasked: i.phoneMasked,
          // PF-04: the label the requester chose ("Dad"), kept on their side. Null when none was given.
          displayName: i.requesterDisplayName,
          relationship: i.requesterRelationship,
          accessLevel: i.accessLevel,
          profileId: i.patientProfileId,
          sentAt: i.createdAt.toISOString(),
          expiresAt: i.expiresAt.toISOString(),
          canResend: resendAt <= now,
          resendAvailableAt: resendAt.toISOString(),
          canCancel: true,
          shareText: this.shareText(name, i.kind === 'ADULT_MANAGE' ? 'ADULT' : 'GUARDIAN'),
        };
      }),
      closedRequests: closed.map((i) => ({
        requestId: i.id,
        kind: i.kind,
        status: i.status === 'CANCELLED' ? ('CANCELLED' as const) : ('EXPIRED' as const),
        phoneMasked: i.phoneMasked,
        displayName: i.requesterDisplayName,
        relationship: i.requesterRelationship,
        accessLevel: i.accessLevel,
        profileId: i.patientProfileId,
        sentAt: i.createdAt.toISOString(),
        closedAt: (i.status === 'CANCELLED' ? i.updatedAt : i.expiresAt).toISOString(),
      })),
      limits: { maxProfiles: LIM.maxManagedProfiles, used, canAdd: used < LIM.maxManagedProfiles },
    };
  }

  /**
   * Unclaimed dependents whose 18th birthday ended the caller's access. Only that the profile exists (its name), whether a
   * claim invite is waiting, and what is needed to send it again. No date of birth, no health data, no switches.
   */
  private async endedAtEighteen(userId: string, now: Date) {
    const links = await this.prisma.profileGrant.findMany({
      where: { granteeUserId: userId, ...GUARDIAN_LINK, patientProfile: { kind: 'DEPENDENT', userId: null } },
      orderBy: { createdAt: 'asc' },
      include: { patientProfile: { select: { id: true, fullName: true, dateOfBirth: true } } },
    });
    const out = [];
    for (const g of links) {
      if (!guardianAccessEnded(g.patientProfile.dateOfBirth, now)) continue;
      const c = await this.prisma.profileClaim.findFirst({ where: { patientProfileId: g.patientProfileId, status: 'PENDING', expiresAt: { gt: now } } });
      const others = await this.prisma.profileGrant.count({ where: { patientProfileId: g.patientProfileId, ...GUARDIAN_LINK, granteeUserId: { not: userId } } });
      out.push({
        profileId: g.patientProfileId,
        name: patientNameOrNull(g.patientProfile.fullName),
        invitesLeft: await this.invitesLeft(this.prisma, userId, g.patientProfileId, others),
        claimStatus: c ? ('INVITE_SENT' as const) : ('NOT_CLAIMED' as const),
        phoneMasked: c?.phoneMasked ?? null,
        inviteExpiresAt: c?.expiresAt.toISOString() ?? null,
        sentByYou: c ? c.initiatedByUserId === userId : null,
      });
    }
    return out;
  }

  /** Who can see a profile: the caller's own, or a child the caller is an active guardian of. */
  async accessList(userId: string, profileId?: string) {
    const own = await this.ownProfileId(userId);
    const target = profileId ?? own;
    if (!target || !isUuid(target)) throw notFound();
    const isOwner = target === own;
    if (!isOwner) {
      const mine = await this.prisma.profileGrant.findFirst({ where: { patientProfileId: target, granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE' }, select: { id: true } });
      if (!mine || (await this.dependentTurned18(this.prisma, target))) throw notFound();
    }
    // A guardian never sees who a pending second-guardian invite went to, only the masked number, so the list can't
    // show whether the number is registered (Lead decision 2). The name appears once they consent.
    const grants = await this.prisma.profileGrant.findMany({
      where: { patientProfileId: target, status: { in: [...LIVE] }, ...(isOwner ? {} : { NOT: { role: 'GUARDIAN', status: 'PENDING' } }) },
      orderBy: { createdAt: 'asc' },
    });
    const entries: Record<string, unknown>[] = [];
    // Open requests for Full access, for the owner only: their bell items that are still waiting.
    const upgrades = new Set<string>();
    if (isOwner) {
      const items = await this.prisma.notification.findMany({ where: { patientProfileId: target, type: 'family_full_access_request', doneAt: null }, select: { params: true } });
      for (const it of items) {
        const id = (it.params as Record<string, unknown>).grantId;
        if (typeof id === 'string') upgrades.add(id);
      }
    }
    for (const g of grants) {
      const waiting = isOwner && g.role === 'MANAGER' && g.status === 'ACTIVE' && upgrades.has(g.id) && !!g.fullAccessRequestedAt && g.fullAccessRequestedAt.getTime() + LIM.requestTtlDays * DAY_MS > this.now().getTime();
      entries.push({
        grantId: g.id,
        role: g.role,
        name: await this.nameOf(g.granteeUserId),
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
        // The owner's own label for the manager: owner side only.
        ...(isOwner ? { relationship: g.ownerRelationship ?? null, sharePrivateConditions: g.role === 'MANAGER' ? g.sharePrivateConditions : null, asksForFullAccess: waiting, fullAccessRequestedAt: waiting ? g.fullAccessRequestedAt!.toISOString() : null } : {}),
        status: g.status,
        requestedAt: g.requestedAt.toISOString(),
        consentedAt: g.consentedAt?.toISOString() ?? null,
        isYou: g.granteeUserId === userId,
        // A guardian can remove only themselves; the owner can change and remove any manager.
        canChange: isOwner && g.role === 'MANAGER' && g.status === 'ACTIVE',
        canRemove: isOwner ? true : g.granteeUserId === userId,
        needsDecision: isOwner && g.status === 'PENDING_OWNER_DECISION',
      });
    }
    if (!isOwner) {
      const invites = await this.prisma.profileInvite.findMany({ where: { patientProfileId: target, kind: 'SECOND_GUARDIAN', status: 'PENDING', expiresAt: { gt: this.now() } }, orderBy: { createdAt: 'asc' } });
      for (const i of invites) {
        entries.push({
          grantId: null,
          requestId: i.id,
          role: 'GUARDIAN',
          name: null,
          phoneMasked: i.phoneMasked,
          accessLevel: 'FULL',
          alertLevel: 'ALL',
          status: 'PENDING',
          requestedAt: i.createdAt.toISOString(),
          expiresAt: i.expiresAt.toISOString(),
          canResend: i.inviterUserId === userId && new Date(i.lastSentAt.getTime() + RESEND_AFTER_MS) <= this.now(),
          resendAvailableAt: new Date(i.lastSentAt.getTime() + RESEND_AFTER_MS).toISOString(),
          consentedAt: null,
          isYou: false,
          canChange: false,
          // The guardian who sent the invite can withdraw it (DELETE /family/requests/:requestId).
          canRemove: i.inviterUserId === userId,
          needsDecision: false,
        });
      }
    }
    return { profileId: target, isOwner, entries };
  }

  /** The owner's list of what managers did: who, an action code and when. No health details. */
  async activity(userId: string, limit = 50) {
    const own = await this.ownProfileId(userId);
    if (!own) throw notFound();
    const rows = await this.prisma.auditEvent.findMany({ where: { patientProfileId: own }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(limit, 1), 100), select: { userId: true, action: true, createdAt: true } });
    const names = new Map<string, string | null>();
    for (const r of rows) if (!names.has(r.userId)) names.set(r.userId, await this.nameOf(r.userId));
    return rows.map((r) => ({ actorId: r.userId, actorName: names.get(r.userId) ?? null, isYou: r.userId === userId, action: r.action, label: activityLabel(r.action), at: r.createdAt.toISOString() }));
  }

  // ---------------------------------------------------------------- 3. children

  private requireChildSwitch(): void {
    if (!this.opts.childProfilesEnabled()) throw notFound();
  }

  /** A fresh proof of the guardian's own number before a child profile is made. */
  async sendChildConsentCode(userId: string, input: { installId: string; ip: string; channel?: OtpChannel }): Promise<RequestCodeResult> {
    this.requireChildSwitch();
    await this.refuseReviewer(userId);
    return this.opts.phoneAuth.requestConsentCode({ userId, purpose: 'GUARDIAN_CONSENT', subjectId: userId, ...input });
  }

  async createChild(
    userId: string,
    input: { fullName: string; dateOfBirth: string; gender: string; genderSelfDescription?: string; noticeVersion: string; requestId: string; code: string } & RequesterLabel,
  ) {
    this.requireChildSwitch();
    await this.refuseReviewer(userId);
    const now = this.now();
    const dob = new Date(`${input.dateOfBirth}T00:00:00Z`);
    if (Number.isNaN(dob.getTime()) || isoDay(dob) !== input.dateOfBirth || input.dateOfBirth < '1900-01-01') throw new FamilyError(400, 'VALIDATION_ERROR', 'Enter a valid date of birth', { field: 'dateOfBirth' });
    const today = indiaDate(now);
    if (input.dateOfBirth > today) throw new FamilyError(400, 'VALIDATION_ERROR', 'Date of birth is in the future', { field: 'dateOfBirth' });
    // 18 or over is refused: an adult consents from their own number.
    if (eighteenthBirthday(input.dateOfBirth) <= today) throw new FamilyError(422, 'NOT_A_CHILD', 'A profile for someone aged 18 or over has to be allowed from their own number');
    if (!GENDERS.includes(input.gender)) throw new FamilyError(400, 'VALIDATION_ERROR', 'Choose a gender', { field: 'gender' });
    const proof = await this.checkCode(userId, 'GUARDIAN_CONSENT', userId, input.requestId, input.code);
    const created = await runTransaction(this.prisma, async (tx) => {
      await this.lockUser(tx, userId);
      await this.consumeCode(tx, proof.requestId, now);
      if ((await this.usedSlots(tx, userId, now)) >= LIM.maxManagedProfiles) throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `You can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });
      const p = await tx.patientProfile.create({
        data: {
          userId: null,
          kind: 'DEPENDENT',
          createdByUserId: userId,
          fullName: input.fullName,
          dateOfBirth: dob,
          gender: input.gender,
          genderSelfDescription: input.gender === 'SELF_DESCRIBE' ? (input.genderSelfDescription ?? null) : null,
          profileCompletedAt: now,
        },
      });
      const g = await tx.profileGrant.create({
        data: {
          patientProfileId: p.id,
          granteeUserId: userId,
          role: 'GUARDIAN',
          accessLevel: 'FULL',
          alertLevel: 'ALL',
          status: 'ACTIVE',
          consentMethod: 'GUARDIAN_DECLARATION_OTP',
          consentOtpVerifiedAt: proof.verifiedAt,
          consentNoticeVersion: input.noticeVersion,
          consentedByUserId: userId,
          grantedByUserId: userId,
          consentedAt: now,
          declarationAt: now,
          requesterDisplayName: input.displayName ?? null,
          requesterRelationship: input.relationship ?? null,
        },
      });
      await this.event(tx, g, 'CONSENTED', userId, { accessLevel: 'FULL', noticeVersion: input.noticeVersion, otpVerifiedAt: proof.verifiedAt });
      await this.audit(tx, userId, 'CHILD_PROFILE_CREATED', p.id, g.id);
      return { profileId: p.id, grantId: g.id };
    });
    // The receipt of the consent just given: the date, the notice version and the guardian's own number, masked.
    return { ...created, name: input.fullName, displayName: input.displayName ?? null, relationship: input.relationship ?? null, role: 'GUARDIAN' as const, accessLevel: 'FULL' as const, consentReceipt: await this.receiptOf(created.grantId) };
  }

  /** A guardian with access now: an ACTIVE grant on an unclaimed dependent who is under 18. Anything else is 404. */
  private async guardianGrant(userId: string, profileId: string): Promise<ProfileGrant> {
    if (!isUuid(profileId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE', patientProfile: { kind: 'DEPENDENT', userId: null } } });
    if (!g || (await this.dependentTurned18(this.prisma, profileId))) throw notFound();
    return g;
  }

  /** For the claim invite only: a guardian, or one whose access ended on the 18th birthday, of an unclaimed dependent. */
  private async guardianLink(userId: string, profileId: string): Promise<ProfileGrant> {
    if (!isUuid(profileId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: userId, ...GUARDIAN_LINK, patientProfile: { kind: 'DEPENDENT', userId: null } } });
    if (!g) throw notFound();
    return g;
  }

  /** Invites a second guardian by number: the same consent path, and the same reply whether or not the number is registered. */
  async inviteSecondGuardian(userId: string, profileId: string, input: { phone: unknown }): Promise<NumberReply & { shareText: string }> {
    return this.withFloor(() => this.inviteSecondGuardianNow(userId, profileId, input));
  }
  private async inviteSecondGuardianNow(userId: string, profileId: string, input: { phone: unknown }): Promise<NumberReply & { shareText: string }> {
    await this.guardianGrant(userId, profileId);
    const e164 = this.parse(input.phone);
    const hmac = this.opts.phoneAuth.phoneHash(e164);
    const name = await this.nameOf(userId);
    const now = this.now();
    await this.expireDue();
    const requestId = await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, profileId);
      await this.lockUser(tx, userId);
      // Pending invites count the same whether or not the invited number is registered (an invite is always written).
      const live =
        (await tx.profileGrant.count({ where: { patientProfileId: profileId, role: 'GUARDIAN', status: 'ACTIVE' } })) +
        (await tx.profileInvite.count({ where: { patientProfileId: profileId, kind: 'SECOND_GUARDIAN', status: 'PENDING', expiresAt: { gt: now } } }));
      if (live >= LIM.maxGuardians) throw new FamilyError(409, 'GUARDIAN_LIMIT', `A child can have up to ${LIM.maxGuardians} guardians`, { max: LIM.maxGuardians });
      const sent = await tx.profileInvite.count({ where: { inviterUserId: userId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
      if (sent >= LIM.maxRequestsPerDay) throw new FamilyError(429, 'RATE_LIMITED', 'Too many requests. Try again tomorrow.', { retryAfterSeconds: 3600 });
      const existing = await tx.profileInvite.findFirst({ where: { inviterUserId: userId, phoneHmac: hmac, kind: 'SECOND_GUARDIAN', patientProfileId: profileId, status: 'PENDING' }, select: { id: true } });
      if (existing) return existing.id;
      const quiet = crypto.randomUUID();
      if ((await tx.profileInvite.count({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } } })) >= LIM.maxPendingPerNumber) return quiet;
      const target = await tx.user.findUnique({ where: { phoneE164: e164 }, select: { id: true, accountState: true, patientProfile: { select: { id: true } } } });
      if (target?.id === userId) return quiet;
      if (target && (await this.isReviewerAccount(target.id))) return quiet;
      const expiresAt = new Date(now.getTime() + LIM.requestTtlDays * DAY_MS);
      let grantId: string | null = null;
      if (target && target.accountState === 'ACTIVE' && target.patientProfile) {
        const mine = await tx.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: target.id, status: { in: [...LIVE] } }, select: { id: true } });
        if (mine) return quiet;
        // Blocked by the invited person: dropped without any sign (the invite is still written).
        if (!(await this.isBlocked(tx, target.patientProfile.id, userId))) {
          const g = await tx.profileGrant.create({ data: { patientProfileId: profileId, granteeUserId: target.id, role: 'GUARDIAN', accessLevel: 'FULL', status: 'PENDING', grantedByUserId: userId, expiresAt } });
          grantId = g.id;
          await this.event(tx, g, 'REQUESTED', userId, { accessLevel: 'FULL' });
          await this.audit(tx, userId, 'FAMILY_REQUEST_SENT', profileId, g.id);
          await this.item(tx, target.patientProfile.id, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: name ?? '', accessLevel: 'FULL', role: 'GUARDIAN' });
        }
      }
      const invite = await tx.profileInvite.create({
        data: { kind: 'SECOND_GUARDIAN', inviterUserId: userId, patientProfileId: profileId, phoneHmac: hmac, phoneMasked: maskNumber(e164), accessLevel: 'FULL', grantId, expiresAt, lastSentAt: now },
      });
      return invite.id;
    });
    return { requestId, shareText: this.shareText(name, 'GUARDIAN') };
  }

  /** The guardian's AI-reading switch for the child (off by default). */
  async setChildAiReading(userId: string, profileId: string, enabled: boolean) {
    const g = await this.guardianGrant(userId, profileId);
    await runTransaction(this.prisma, async (tx) => {
      await tx.patientProfile.update({ where: { id: profileId }, data: { aiReadingEnabled: enabled } });
      await this.audit(tx, userId, 'DEPENDENT_AI_READING_CHANGED', profileId, g.id, 'PATIENT_PROFILE');
    });
    return { profileId, enabled, changedAt: this.now().toISOString() };
  }

  // ---------------------------------------------------------------- 4. turning 18

  /** The code the young adult enters: 8 characters from an alphabet with no look-alikes. Shown once, to the guardian who starts the handover. */
  private static newHandoverCode(): string {
    const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    let out = '';
    for (let i = 0; i < 8; i++) out += alphabet[crypto.randomInt(alphabet.length)];
    return out;
  }
  private static normaliseCode(code: unknown): string {
    return typeof code === 'string' ? code.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  }
  private static hashCode(claimId: string, code: string): string {
    return crypto.createHash('sha256').update(`${claimId}:${code}`).digest('hex');
  }

  /** Tells every active guardian of the child, each on their own bell. Names are plain names; no health details. */
  private async tellGuardians(tx: Tx, child: { id: string; fullName: string | null }, claimId: string, outcome: 'started' | 'withdrawn' | 'objected' | 'cancelled' | 'wrong_tries' | 'account_exists', actorUserId: string, extra: Prisma.InputJsonObject = {}, noObjectionLeft: ReadonlySet<string> = new Set()): Promise<void> {
    const guardians = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, ...GUARDIAN_LINK }, select: { granteeUserId: true } });
    const actorProfile = await tx.patientProfile.findUnique({ where: { userId: actorUserId }, select: { fullName: true } });
    const byName = patientNameOrNull(actorProfile?.fullName) ?? '';
    for (const gd of guardians) {
      const gp = await tx.patientProfile.findUnique({ where: { userId: gd.granteeUserId }, select: { id: true } });
      if (gp) await this.item(tx, gp.id, 'family_claimed', `family_handover:${claimId}:${outcome}:${gp.id}`, { outcome, name: patientNameOrNull(child.fullName) ?? '', byName, byYou: gd.granteeUserId === actorUserId, ...extra, ...(noObjectionLeft.has(gd.granteeUserId) ? { objectionUsed: true } : {}) });
    }
  }

  /**
   * From 30 days before the 18th birthday a guardian starts the handover to the young adult's own number (the young adult
   * can claim only from the birthday).
   * - Only one handover can be pending. The guardian who started it can start again: the new code replaces the old one (the
   *   old one stops working) and every guardian is told. The other guardian can't replace or cancel it: that is a 409, and
   *   a pending one is cancelled only by the starter (or objected to by the other guardian).
   * - The guardian is shown a one-time handover code, once. The young adult needs it, as well as the date of birth.
   * - With a second guardian, the claim can't finish for 24 hours, and every guardian is told at once.
   * - R3-01: a sole guardian's handover waits the same 24 hours when that wait reaches past the birthday.
   * - R3-02: a former guardian another one has objected to (from the birthday) may send 2 more invites, to any number.
   *   Nobody else is capped beyond the daily limit, so a sole guardian can never strand the profile.
   */
  async startHandover(userId: string, profileId: string, input: { phone: unknown }): Promise<NumberReply & { shareText: string; handoverCode: string; expiresAt: string; claimableAfter: string | null; claimableFrom: string }> {
    await this.guardianLink(userId, profileId);
    const now = this.now();
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: profileId }, select: { dateOfBirth: true, fullName: true } });
    const turns18 = profile?.dateOfBirth ? eighteenthBirthday(isoDay(profile.dateOfBirth)) : null;
    if (!turns18 || handoverStartDay(turns18) > indiaDate(now)) throw new FamilyError(422, 'NOT_YET_18', 'A handover can start from 30 days before the 18th birthday', { startsOn: turns18 ? handoverStartDay(turns18) : null });
    const e164 = this.parse(input.phone);
    const name = await this.nameOf(userId);
    await this.expireDue();
    const code = FamilyService.newHandoverCode();
    const out = await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, profileId);
      // Still a guardian (or one until the birthday) once the profile row is locked.
      if (!(await tx.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: userId, ...GUARDIAN_LINK }, select: { id: true } }))) throw notFound();
      const pending = await tx.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } }, select: { initiatedByUserId: true } });
      if (pending && pending.initiatedByUserId !== userId) throw new FamilyError(409, 'HANDOVER_PENDING', 'A handover is already waiting for this profile', { startedByYou: false });
      const others = await tx.profileGrant.count({ where: { patientProfileId: profileId, ...GUARDIAN_LINK, granteeUserId: { not: userId } } });
      const left = await this.invitesLeft(tx, userId, profileId, others);
      const contested = left !== null;
      if (left === 0) {
        throw new FamilyError(409, 'INVITE_LIMIT_REACHED', 'You have sent all the handover invites allowed for this profile', { max: LIM.maxInvitesAfter18 });
      }
      // The starter starts again: the old code stops working at once.
      if (pending) await tx.profileClaim.updateMany({ where: { patientProfileId: profileId, status: 'PENDING' }, data: { status: 'CANCELLED', cancelledByUserId: userId, endReason: 'REPLACED' } });
      const started = await tx.profileClaim.count({ where: { initiatedByUserId: userId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
      if (started >= LIM.maxHandoversPerDay) throw new FamilyError(429, 'RATE_LIMITED', 'Too many handovers started. Try again tomorrow.', { retryAfterSeconds: 3600 });
      const claimableAfter = others > 0 || waitEnds(now) > indiaMidnight(turns18) ? waitEnds(now) : null;
      const expiresAt = new Date(now.getTime() + LIM.claimTtlDays * DAY_MS);
      const id = crypto.randomUUID();
      const c = await tx.profileClaim.create({
        data: { id, patientProfileId: profileId, initiatedByUserId: userId, phoneHmac: this.opts.phoneAuth.phoneHash(e164), phoneMasked: maskNumber(e164), expiresAt, codeHash: FamilyService.hashCode(id, code), claimableAfter },
      });
      await this.audit(tx, userId, 'FAMILY_HANDOVER_STARTED', profileId, c.id, 'PROFILE_CLAIM');
      if (contested) await this.audit(tx, userId, STARTED_CONTESTED, profileId, c.id, 'PROFILE_CLAIM');
      const used = await tx.auditEvent.findMany({ where: { patientProfileId: profileId, action: OBJECTED_AT_18 }, select: { userId: true } });
      await this.tellGuardians(tx, { id: profileId, fullName: profile?.fullName ?? null }, c.id, 'started', userId, { coolingOff: others > 0, ...(pending ? { replaced: true } : {}) }, new Set(used.map((u) => u.userId)));
      return { id: c.id, expiresAt, claimableAfter };
    });
    return { requestId: out.id, shareText: this.shareText(name, 'HANDOVER'), handoverCode: code, expiresAt: out.expiresAt.toISOString(), claimableAfter: out.claimableAfter?.toISOString() ?? null, claimableFrom: turns18 };
  }

  /** The pending handover of a child, as the guardian sees it. Never includes the code. */
  async handoverStatus(userId: string, profileId: string) {
    await this.guardianLink(userId, profileId);
    const now = this.now();
    const c = await this.prisma.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    if (!c) return { status: 'NONE' as const };
    const mine = c.initiatedByUserId === userId;
    const cannotObject = !mine && (await this.dependentTurned18(this.prisma, profileId)) && (this.objectionWindowPassed(c) || (await this.objectionUsed(this.prisma, userId, profileId)));
    return {
      status: 'PENDING' as const,
      requestId: c.id,
      phoneMasked: c.phoneMasked,
      startedByYou: mine,
      startedByName: mine ? null : await this.nameOf(c.initiatedByUserId),
      startedAt: c.createdAt.toISOString(),
      expiresAt: c.expiresAt.toISOString(),
      claimableAfter: c.claimableAfter?.toISOString() ?? null,
      canCancel: mine,
      canObject: !mine && !cannotObject,
    };
  }

  /**
   * R3-02: how many claim invites this former guardian may still send. Null when no cap applies: there is no other former
   * guardian, or nobody has objected (from the birthday) to an invite of theirs.
   */
  private async invitesLeft(db: Tx | PrismaClient, userId: string, profileId: string, others: number): Promise<number | null> {
    if (others === 0 || (await db.auditEvent.count({ where: { patientProfileId: profileId, action: OBJECTED_AT_18, resourceId: userId } })) === 0) return null;
    const used = await db.auditEvent.count({ where: { userId, patientProfileId: profileId, action: STARTED_CONTESTED } });
    return Math.max(0, LIM.maxInvitesAfter18 - used);
  }

  private async objectionUsed(db: Tx | PrismaClient, userId: string, profileId: string): Promise<boolean> {
    return (await db.auditEvent.count({ where: { userId, patientProfileId: profileId, action: OBJECTED_AT_18 } })) > 0;
  }

  private objectionWindowPassed(c: { createdAt: Date; claimableAfter: Date | null }): boolean {
    return (c.claimableAfter ?? waitEnds(c.createdAt)) <= this.now();
  }

  private async endHandover(userId: string, profileId: string, byStarter: boolean) {
    await this.guardianLink(userId, profileId);
    const now = this.now();
    const child = await this.prisma.patientProfile.findUnique({ where: { id: profileId }, select: { id: true, fullName: true } });
    if (!child) throw notFound();
    await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, profileId);
      const c = await tx.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } } });
      // Cancel is the starter's; objecting is the other guardian's. Anyone else gets 404.
      if (!c || (c.initiatedByUserId === userId) !== byStarter) throw notFound();
      // R3-02: from the birthday each former guardian may object once, and only within the invite's 24 hours.
      const after18 = !byStarter && (await this.dependentTurned18(tx, profileId));
      if (after18 && this.objectionWindowPassed(c)) {
        throw new FamilyError(409, 'OBJECTION_WINDOW_CLOSED', 'The time to object has passed. This handover stands.');
      }
      if (after18 && (await this.objectionUsed(tx, userId, profileId))) {
        throw new FamilyError(409, 'OBJECTION_ALREADY_USED', 'You have already objected once. This handover can be finished after its waiting time.');
      }
      const r = await tx.profileClaim.updateMany({ where: { id: c.id, status: 'PENDING' }, data: { status: 'CANCELLED', cancelledByUserId: userId, endReason: byStarter ? 'CANCELLED' : 'OBJECTED' } });
      if (r.count !== 1) throw notFound();
      await this.audit(tx, userId, byStarter ? 'FAMILY_HANDOVER_CANCELLED' : 'FAMILY_HANDOVER_OBJECTED', profileId, c.id, 'PROFILE_CLAIM');
      if (after18) await this.audit(tx, userId, OBJECTED_AT_18, profileId, c.initiatedByUserId, 'USER');
      await this.tellGuardians(tx, child, c.id, byStarter ? 'withdrawn' : 'objected', userId);
    });
    return { profileId, status: 'CANCELLED' as const };
  }
  /** The guardian who started the handover cancels it. Every guardian is told. */
  cancelHandover(userId: string, profileId: string) {
    return this.endHandover(userId, profileId, true);
  }
  /** The other guardian objects: the handover is cancelled and every guardian is told. */
  objectToHandover(userId: string, profileId: string) {
    return this.endHandover(userId, profileId, false);
  }

  /** Is a handover waiting for this number? (`claimAvailable` on the sign-in reply and on GET /auth/account) */
  async claimAvailable(user: { id: string; phoneE164: string }): Promise<boolean> {
    if (await this.isReviewerAccount(user.id)) return false;
    const n = await this.prisma.profileClaim.count({ where: { phoneHmac: this.opts.phoneAuth.phoneHash(user.phoneE164), status: 'PENDING', expiresAt: { gt: this.now() } } });
    return n > 0;
  }

  /** Tables that hold a patient's own data (bookkeeping and access tables are not data). */
  private static readonly NOT_DATA = new Set(['audit_events', 'notifications', 'profile_grants', 'profile_grant_events', 'profile_invites', 'profile_claims', 'patient_access', 'account_pauses', 'data_exports']);

  private async holdsData(tx: Tx, patientProfileId: string): Promise<boolean> {
    const tables = await tx.$queryRaw<{ table_name: string }[]>`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'patient_profile_id' ORDER BY 1`;
    for (const { table_name } of tables) {
      if (FamilyService.NOT_DATA.has(table_name) || !/^[a-z_]+$/.test(table_name)) continue;
      const rows = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table_name}" WHERE "patient_profile_id" = $1::uuid`, patientProfileId);
      if ((rows[0]?.n ?? 0) > 0) return true;
    }
    return false;
  }

  /**
   * The young adult takes over the profile. They signed in on the claimed number (so they hold an account with its own
   * profile) and now confirm the date of birth. Refused when that profile holds health data (no merging yet); finished
   * sign-up details alone give way to the claimed profile's. Refused on a phone a former guardian has signed in on.
   * One transaction; no guardian grant carries over.
   */
  async claim(userId: string, deviceId: string, input: { dateOfBirth: string; handoverCode?: string }): Promise<{ profileId: string; name: string | null; session: SessionTokens }> {
    const now = this.now();
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, phoneE164: true, patientProfile: { select: { id: true, kind: true, contactEmail: true } } } });
    if (!user?.phoneE164 || !user.patientProfile) throw notFound();
    if (await this.isReviewerAccount(userId)) throw notFound();
    const hmac = this.opts.phoneAuth.phoneHash(user.phoneE164);
    const claim = await this.prisma.profileClaim.findFirst({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    if (!claim) {
      // The latest handover for this number ran out: its own code, so the app can say "This code has expired".
      const last = await this.prisma.profileClaim.findFirst({ where: { phoneHmac: hmac }, orderBy: { createdAt: 'desc' }, select: { status: true, expiresAt: true } });
      if (last && (last.status === 'EXPIRED' || (last.status === 'PENDING' && last.expiresAt <= now))) {
        throw new FamilyError(410, 'HANDOVER_CODE_EXPIRED', 'This code has expired. Ask your parent to start the handover again.');
      }
      throw notFound();
    }
    const placeholder = user.patientProfile;
    const child = await this.prisma.patientProfile.findUnique({ where: { id: claim.patientProfileId }, select: { id: true, kind: true, userId: true, dateOfBirth: true, fullName: true } });
    if (!child || child.kind !== 'DEPENDENT' || child.userId !== null || !child.dateOfBirth) throw notFound();
    // R3-01: before any try is used, so the handover stays good for the right phone.
    if (await this.isGuardianPhone(deviceId, child.id, claim.initiatedByUserId)) {
      await runTransaction(this.prisma, (tx) => this.audit(tx, userId, 'FAMILY_CLAIM_REFUSED_GUARDIAN_PHONE', child.id, claim.id, 'PROFILE_CLAIM'));
      throw new FamilyError(403, 'CLAIM_NOT_ALLOWED_FROM_THIS_PHONE', 'This profile cannot be claimed on this phone, because a parent or guardian has signed in on it. Use your own phone.');
    }
    const birthday = eighteenthBirthday(isoDay(child.dateOfBirth));
    const notYet18 = birthday > indiaDate(now);
    // The claim waits out the cooling-off: with a second guardian so the other can object, and with a sole former guardian
    // (R3-01) once the wait reaches past the birthday. Counted from the start, also for a guardian who joined since.
    let readyAt = claim.claimableAfter;
    if (!readyAt && (waitEnds(claim.createdAt) > indiaMidnight(birthday) || (await this.prisma.profileGrant.count({ where: { patientProfileId: claim.patientProfileId, ...GUARDIAN_LINK, granteeUserId: { not: claim.initiatedByUserId } } })) > 0)) {
      readyAt = waitEnds(claim.createdAt);
    }
    if (!notYet18 && readyAt && readyAt > now) throw new FamilyError(409, 'HANDOVER_COOLING_OFF', 'This handover can be finished later', { availableAt: readyAt.toISOString() });
    // The handover code is needed as well as the date of birth: only the young adult was given it.
    const typedCode = FamilyService.normaliseCode(input.handoverCode);
    if (!typedCode) throw new FamilyError(400, 'HANDOVER_CODE_REQUIRED', 'Enter the handover code the guardian was shown');
    // An account that already holds health data is refused: merging comes later. (Acted on once the date and code have
    // been checked, so a stranger who merely holds the number can't end the handover without knowing them.)
    const existing = await runTransaction(this.prisma, (tx) => this.holdsData(tx, placeholder.id));

    // One try is reserved before the compare, so parallel guesses can't exceed the limit.
    const reserved = await runTransaction(
      this.prisma,
      (tx) => tx.$queryRaw<{ dob_check_attempts: number }[]>`
      UPDATE "profile_claims" SET "dob_check_attempts" = "dob_check_attempts" + 1
       WHERE "id" = ${claim.id}::uuid AND "status" = 'PENDING' AND "dob_check_attempts" < ${LIM.maxClaimTries}
       RETURNING "dob_check_attempts"`,
    );
    if (reserved.length === 0) throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
    const attempts = reserved[0]!.dob_check_attempts;
    const codeOk = !!claim.codeHash && (() => {
      const a = Buffer.from(FamilyService.hashCode(claim.id, typedCode));
      const b = Buffer.from(claim.codeHash!);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    })();
    // One answer for a wrong date and a wrong code, so neither can be tried on its own.
    if (isoDay(child.dateOfBirth) !== input.dateOfBirth || !codeOk) {
      if (attempts >= LIM.maxClaimTries) {
        await runTransaction(this.prisma, async (tx) => {
          // After 3 wrong tries the code stops working and every guardian gets a bell item.
          await tx.profileClaim.updateMany({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'CANCELLED', endReason: 'WRONG_TRIES' } });
          await this.tellGuardians(tx, child, claim.id, 'wrong_tries', userId);
          await this.audit(tx, userId, 'FAMILY_HANDOVER_CANCELLED', child.id, claim.id, 'PROFILE_CLAIM');
        });
        throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      }
      throw new FamilyError(400, 'WRONG_DATE_OF_BIRTH', 'Those details do not match', { attemptsLeft: LIM.maxClaimTries - attempts });
    }

    // T1-12: the birthday is one of the two secrets, so it is told only to someone who gave both correctly. That correct
    // try is handed back: asking early never uses the handover up.
    if (notYet18) {
      await runTransaction(this.prisma, (tx) => tx.$executeRaw`UPDATE "profile_claims" SET "dob_check_attempts" = "dob_check_attempts" - 1 WHERE "id" = ${claim.id}::uuid AND "dob_check_attempts" > 0`);
      throw new FamilyError(422, 'NOT_YET_18', 'This profile can be taken over from the 18th birthday', { availableOn: birthday });
    }

    if (existing) {
      // The young adult already has an account: refused for now. The code stops working, the guardians are told and keep access.
      await runTransaction(this.prisma, async (tx) => {
        await tx.profileClaim.updateMany({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'CANCELLED', endReason: 'ACCOUNT_EXISTS' } });
        await this.tellGuardians(tx, child, claim.id, 'account_exists', userId);
        await this.audit(tx, userId, 'FAMILY_HANDOVER_REFUSED_ACCOUNT_EXISTS', child.id, claim.id, 'PROFILE_CLAIM');
      });
      throw new FamilyError(409, 'CLAIM_ACCOUNT_EXISTS', 'This number already has an account with its own health records, so the profile cannot be handed over yet');
    }

    const formerGuardians = await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, child.id);
      // Nothing can be added to the account's own profile from here on, so this check holds until it is deleted.
      await this.lockProfile(tx, placeholder.id);
      if (await this.holdsData(tx, placeholder.id)) throw new FamilyError(409, 'CLAIM_ACCOUNT_EXISTS', 'This number already has an account with its own health records, so the profile cannot be handed over yet');
      // The guardian who started it must still be one, or have been until the birthday (the profile row is locked).
      if (!(await tx.profileGrant.findFirst({ where: { patientProfileId: child.id, granteeUserId: claim.initiatedByUserId, ...GUARDIAN_LINK }, select: { id: true } }))) {
        throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      }
      const won = await tx.profileClaim.updateMany({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'CLAIMED', claimedByUserId: userId, claimedAt: now } });
      if (won.count !== 1) throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      const still = await tx.patientProfile.findFirst({ where: { id: child.id, kind: 'DEPENDENT', userId: null }, select: { id: true } });
      if (!still) throw notFound();
      // The account's own profile (no health data) goes first: user_id is unique. Its sign-up details give way.
      await tx.patientProfile.deleteMany({ where: { id: placeholder.id, userId } });
      await tx.patientProfile.update({ where: { id: child.id }, data: { userId, kind: 'SELF', claimedAt: now, ...(placeholder.contactEmail ? { contactEmail: placeholder.contactEmail } : {}) } });
      await tx.patientAccess.create({ data: { userId, patientProfileId: child.id } });
      // No guardian carries over: access ended on the birthday. The young adult may allow a parent again later, through the
      // usual adult request and their own consent code.
      const grants = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, OR: [{ status: { in: ['ACTIVE', 'PENDING'] } }, { role: 'GUARDIAN', status: 'REVOKED', endReason: TURNED_18 }] } });
      for (const g of grants) {
        if (g.status === 'ACTIVE') await this.endGrant(tx, g, userId, TURNED_18, 'FAMILY_GRANT_ENDED_AT_18');
        else if (g.status === 'PENDING') await this.endGrant(tx, g, userId, 'REMOVED_AT_CLAIM', 'FAMILY_GRANT_REMOVED_AT_CLAIM', 'REMOVED_AT_CLAIM');
      }
      await tx.profileInvite.updateMany({ where: { patientProfileId: child.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      await this.audit(tx, userId, 'PROFILE_CLAIMED', child.id, claim.id, 'PROFILE_CLAIM');
      const told = [...new Set(grants.filter((x) => x.status !== 'PENDING').map((x) => x.granteeUserId))];
      for (const guardianId of told) {
        const gp = await tx.patientProfile.findUnique({ where: { userId: guardianId }, select: { id: true } });
        if (gp) await this.item(tx, gp.id, 'family_claimed', `family_claimed:${claim.id}:${gp.id}`, { outcome: 'claimed', name: patientNameOrNull(child.fullName) ?? '' });
      }
      return told;
    });
    for (const guardianId of formerGuardians) await this.opts.claimedPush?.(guardianId, patientNameOrNull(child.fullName)).catch(() => undefined);
    const session = await this.opts.phoneAuth.sessionAfterClaim(userId, deviceId);
    if (!session) throw notFound();
    return { profileId: child.id, name: patientNameOrNull(child.fullName), session };
  }

  /**
   * R3-01: has the install this session runs on ever held a session of a guardian of this profile? Device rows are kept
   * when signed out, so "ever" holds. A guardian claiming with their own account is caught the same way. No device: refused.
   */
  private async isGuardianPhone(deviceId: string, profileId: string, initiatorUserId: string): Promise<boolean> {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { installIdHmac: true } });
    if (!device) return true;
    const guardians = await this.prisma.profileGrant.findMany({ where: { patientProfileId: profileId, role: 'GUARDIAN', OR: [{ consentedAt: { not: null } }, { status: 'ACTIVE' }, { endReason: TURNED_18 }] }, select: { granteeUserId: true } });
    const ids = [initiatorUserId, ...guardians.map((g) => g.granteeUserId)];
    return (await this.prisma.device.count({ where: { installIdHmac: device.installIdHmac, userId: { in: ids } } })) > 0;
  }

  /** Keep or remove each former guardian, by the new owner. Keeping makes them a manager at the level the owner chooses. */
  async decide(ownerUserId: string, grantId: string, input: { decision: 'KEEP' | 'REMOVE'; accessLevel?: AccessLevel }) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, status: 'PENDING_OWNER_DECISION', patientProfile: { userId: ownerUserId } } });
    if (!g) throw notFound();
    if (input.decision === 'REMOVE') return this.removeAccess(ownerUserId, grantId);
    const now = this.now();
    const level = input.accessLevel ?? 'VIEW';
    await runTransaction(this.prisma, async (tx) => {
      // Keeping makes the former guardian an active manager, so the 5-profile limit applies as it does for `consent`.
      await this.lockUser(tx, g.granteeUserId);
      if ((await tx.profileGrant.count({ where: { granteeUserId: g.granteeUserId, status: 'ACTIVE' } })) >= LIM.maxManagedProfiles) {
        throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `They can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });
      }
      const r = await tx.profileGrant.updateMany({
        where: { id: g.id, status: 'PENDING_OWNER_DECISION' },
        data: { status: 'ACTIVE', role: 'MANAGER', accessLevel: level, consentMethod: 'OWNER_KEPT_AT_CLAIM', consentedByUserId: ownerUserId, consentedAt: now, consentOtpVerifiedAt: null },
      });
      if (r.count !== 1) throw notFound();
      await this.event(tx, g, 'KEPT_AT_CLAIM', ownerUserId, { accessLevel: level });
      await this.audit(tx, ownerUserId, 'FAMILY_GRANT_KEPT_AT_CLAIM', g.patientProfileId, g.id);
    });
    return { grantId: g.id, status: 'ACTIVE' as const, accessLevel: level, role: 'MANAGER' as const };
  }

  // ---------------------------------------------------------------- 5. lifecycle

  /** Children whose profile is deleted with this account: the caller is their only active guardian. */
  async deletionWarning(userId: string) {
    const mine = await this.prisma.profileGrant.findMany({ where: { granteeUserId: userId, ...GUARDIAN_LINK, patientProfile: { kind: 'DEPENDENT', userId: null } }, include: { patientProfile: { select: { id: true, fullName: true } } } });
    const sole = [];
    for (const g of mine) {
      const others = await this.prisma.profileGrant.count({ where: { patientProfileId: g.patientProfileId, ...GUARDIAN_LINK, granteeUserId: { not: userId } } });
      if (others === 0) sole.push({ profileId: g.patientProfileId, name: patientNameOrNull(g.patientProfile.fullName) });
    }
    return { deletesChildProfiles: sole.length > 0, children: sole, suggestion: sole.length > 0 ? 'ADD_SECOND_GUARDIAN' : null };
  }

  // ---------------------------------------------------------------- 6. alerts

  /**
   * My own alerts for one link, as four switches (or, for older apps, one level). Never touches the profile's own reminders.
   * A guardian can't turn "doses not confirmed yet" off. The older level is kept in step: ALL = reminders and doses,
   * CRITICAL_ONLY = doses only, NONE = no dose alerts. Sending a level sets the reminders and doses switches to match and
   * leaves records to check and Emergency card review as they were.
   */
  async setAlerts(userId: string, grantId: string, input: { alertLevel?: GrantAlertLevel } & Partial<AlertSwitches>) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, granteeUserId: userId, status: 'ACTIVE' } });
    if (!g || (g.role === 'GUARDIAN' && (await this.dependentTurned18(this.prisma, g.patientProfileId)))) throw notFound();
    const now: AlertSwitches = switchesOf(g);
    const next: AlertSwitches = { ...now };
    if (input.alertLevel) {
      next.dosesNotConfirmed = input.alertLevel !== 'NONE';
      next.medicineReminders = input.alertLevel === 'ALL';
    }
    for (const k of ['medicineReminders', 'dosesNotConfirmed', 'recordsToCheck', 'emergencyCardReview'] as const) if (typeof input[k] === 'boolean') next[k] = input[k]!;
    if (g.role === 'GUARDIAN' && !next.dosesNotConfirmed) throw new FamilyError(422, 'GUARDIAN_ALERTS_LOCKED', 'Alerts about a dose that is not confirmed yet stay on for a guardian', { minimum: 'CRITICAL_ONLY' });
    const level = levelOf(next);
    if (JSON.stringify(next) !== JSON.stringify(now) || level !== g.alertLevel) {
      await runTransaction(this.prisma, async (tx) => {
        await tx.profileGrant.update({
          where: { id: g.id },
          data: { alertLevel: level, alertMedicineReminders: next.medicineReminders, alertDosesNotConfirmed: next.dosesNotConfirmed, alertRecordsToCheck: next.recordsToCheck, alertEmergencyCardReview: next.emergencyCardReview },
        });
        await this.event(tx, g, 'ALERTS_CHANGED', userId);
        await this.audit(tx, userId, 'FAMILY_GRANT_ALERTS_CHANGED', g.patientProfileId, g.id);
      });
    }
    return { grantId: g.id, alertLevel: level, alerts: next, guardianAlertsLocked: g.role === 'GUARDIAN' };
  }

}
