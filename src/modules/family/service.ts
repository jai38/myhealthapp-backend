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
  /** Optional link put at the end of invite texts. */
  inviteUrl?: string;
  now?: () => Date;
}

const LIVE = ['PENDING', 'ACTIVE', 'PENDING_OWNER_DECISION'] as const;
const DAY_MS = 86_400_000;
const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'SELF_DESCRIBE', 'PREFER_NOT_TO_SAY'];

/** The date in India (the app is India-first), YYYY-MM-DD. */
export function indiaDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}
/** The day a person born on `dob` (YYYY-MM-DD) turns 18. */
export function eighteenthBirthday(dob: string): string {
  const [y, m, d] = dob.split('-').map(Number);
  return new Date(Date.UTC(y! + 18, m! - 1, d!)).toISOString().slice(0, 10);
}
const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
const maskNumber = (e164: string): string => `${e164.slice(0, 3)} •••••${e164.slice(-4)}`;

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
  async dailyChores(): Promise<{ expired: number; turns18: number; deleted: number }> {
    const now = this.now();
    const expired = await this.expireDue();
    const today = indiaDate(now);
    // Anyone born on or before this day is 18 today.
    const cutoff = new Date(Date.UTC(Number(today.slice(0, 4)) - 18, Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10))));
    const kids = await this.prisma.patientProfile.findMany({
      where: { kind: 'DEPENDENT', userId: null, dateOfBirth: { lte: cutoff }, grants: { some: { status: 'ACTIVE', role: 'GUARDIAN' } } },
      select: { id: true, fullName: true, dateOfBirth: true },
    });
    let turns18 = 0;
    for (const k of kids) {
      if (!k.dateOfBirth || eighteenthBirthday(isoDay(k.dateOfBirth)) > today) continue;
      await runTransaction(this.prisma, async (tx) => {
        await this.item(tx, k.id, 'family_turns_18', `turns_18:${k.id}`, { name: patientNameOrNull(k.fullName) ?? '' });
      });
      turns18 += 1;
    }
    const old = new Date(now.getTime() - LIM.closedRetentionDays * DAY_MS);
    const a = await this.prisma.profileInvite.deleteMany({ where: { status: { not: 'PENDING' }, updatedAt: { lt: old } } });
    const b = await this.prisma.profileClaim.deleteMany({ where: { status: { not: 'PENDING' }, createdAt: { lt: old } } });
    return { expired: expired.grants + expired.invites, turns18, deleted: a.count + b.count };
  }

  // ---------------------------------------------------------------- 1. adult consent

  /**
   * A manager asks to manage an adult by number. The reply never depends on whether the number is registered: the invite
   * is always written, and a pending grant is added only when the number belongs to an active account. Nothing is
   * created for the caller's own number, for a number with too many waiting requests, or for a link that already exists;
   * the caller can't tell those apart either.
   */
  async requestAccess(userId: string, input: { phone: unknown; accessLevel: AccessLevel }): Promise<NumberReply & { shareText: string }> {
    return this.withFloor(() => this.requestAccessNow(userId, input));
  }
  private async requestAccessNow(userId: string, input: { phone: unknown; accessLevel: AccessLevel }): Promise<NumberReply & { shareText: string }> {
    const e164 = this.parse(input.phone);
    const hmac = this.opts.phoneAuth.phoneHash(e164);
    const name = await this.nameOf(userId);
    const now = this.now();
    await this.expireDue();
    const requestId = await runTransaction(this.prisma, async (tx) => {
      await this.lockUser(tx, userId);
      const sent = await tx.profileInvite.count({ where: { inviterUserId: userId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
      if (sent >= LIM.maxRequestsPerDay) throw new FamilyError(429, 'RATE_LIMITED', 'Too many requests. Try again tomorrow.', { retryAfterSeconds: 3600 });
      const used = (await tx.profileGrant.count({ where: { granteeUserId: userId, status: 'ACTIVE' } })) + (await tx.profileInvite.count({ where: { inviterUserId: userId, kind: 'ADULT_MANAGE', status: 'PENDING' } }));
      if (used >= LIM.maxManagedProfiles) throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `You can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });

      const existing = await tx.profileInvite.findFirst({ where: { inviterUserId: userId, phoneHmac: hmac, kind: 'ADULT_MANAGE', status: 'PENDING' }, select: { id: true } });
      if (existing) return existing.id;
      const quiet = crypto.randomUUID();
      if ((await tx.profileInvite.count({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } } })) >= LIM.maxPendingPerNumber) return quiet;

      const target = await tx.user.findUnique({ where: { phoneE164: e164 }, select: { id: true, accountState: true, patientProfile: { select: { id: true } } } });
      if (target?.id === userId) return quiet;
      const expiresAt = new Date(now.getTime() + LIM.requestTtlDays * DAY_MS);
      let grantId: string | null = null;
      if (target && target.accountState === 'ACTIVE' && target.patientProfile) {
        const live = await tx.profileGrant.findFirst({ where: { patientProfileId: target.patientProfile.id, granteeUserId: userId, status: { in: [...LIVE] } }, select: { id: true } });
        if (live) return quiet;
        const g = await tx.profileGrant.create({
          data: { patientProfileId: target.patientProfile.id, granteeUserId: userId, role: 'MANAGER', accessLevel: input.accessLevel, status: 'PENDING', grantedByUserId: userId, expiresAt },
        });
        grantId = g.id;
        await this.event(tx, g, 'REQUESTED', userId, { accessLevel: input.accessLevel });
        await this.audit(tx, userId, 'FAMILY_REQUEST_SENT', g.patientProfileId, g.id);
        await this.item(tx, g.patientProfileId, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: name ?? '', accessLevel: input.accessLevel, role: 'MANAGER' });
      }
      const invite = await tx.profileInvite.create({
        data: { kind: 'ADULT_MANAGE', inviterUserId: userId, phoneHmac: hmac, phoneMasked: maskNumber(e164), accessLevel: input.accessLevel, grantId, expiresAt },
      });
      return invite.id;
    });
    return { requestId, shareText: this.shareText(name, 'ADULT') };
  }

  /** The invites waiting for a number that just signed up become pending requests (called once, when the account is made). */
  async onNewUser(user: { id: string; phoneE164: string; patientProfileId: string }): Promise<void> {
    const now = this.now();
    const hmac = this.opts.phoneAuth.phoneHash(user.phoneE164);
    await runTransaction(this.prisma, async (tx) => {
      const invites = await tx.profileInvite.findMany({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'asc' } });
      for (const inv of invites) {
        if (inv.inviterUserId === user.id) continue;
        const inviterName = patientNameOrNull((await tx.patientProfile.findUnique({ where: { userId: inv.inviterUserId }, select: { fullName: true } }))?.fullName);
        if (inv.kind === 'ADULT_MANAGE') {
          const g = await tx.profileGrant.create({
            data: { patientProfileId: user.patientProfileId, granteeUserId: inv.inviterUserId, role: 'MANAGER', accessLevel: inv.accessLevel, status: 'PENDING', grantedByUserId: inv.inviterUserId, expiresAt: inv.expiresAt },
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

  /** The grant the caller is the consenting person of: the adult owner (MANAGER) or the invited guardian (GUARDIAN). */
  private async consenterGrant(db: Tx | PrismaClient, userId: string, grantId: string) {
    if (!isUuid(grantId)) throw notFound();
    const g = await db.profileGrant.findUnique({ where: { id: grantId }, include: { patientProfile: { select: { userId: true, fullName: true, kind: true } } } });
    if (!g) throw notFound();
    const consenter = g.role === 'GUARDIAN' ? g.granteeUserId : g.patientProfile.userId;
    if (consenter !== userId) throw notFound();
    return g;
  }

  /** Requests waiting for the caller to answer: managers asking for their profile, and guardian invitations for a child. */
  async incoming(userId: string) {
    const now = this.now();
    const grants = await this.prisma.profileGrant.findMany({
      where: { status: 'PENDING', expiresAt: { gt: now }, OR: [{ role: 'MANAGER', patientProfile: { userId } }, { role: 'GUARDIAN', granteeUserId: userId }] },
      orderBy: { requestedAt: 'desc' },
      include: { patientProfile: { select: { id: true, fullName: true } } },
    });
    const out = [];
    for (const g of grants) {
      out.push({
        grantId: g.id,
        role: g.role,
        accessLevel: g.accessLevel,
        requestedAt: g.requestedAt.toISOString(),
        expiresAt: g.expiresAt?.toISOString() ?? null,
        requester: { name: await this.nameOf(g.grantedByUserId) },
        // Only a guardian invitation names the child; for an adult the profile is the caller's own.
        profile: g.role === 'GUARDIAN' ? { name: patientNameOrNull(g.patientProfile.fullName) } : null,
      });
    }
    return out;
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
  async consent(userId: string, grantId: string, input: { requestId: string; code: string; noticeVersion: string }) {
    const g = await this.consenterGrant(this.prisma, userId, grantId);
    const now = this.now();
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
        },
      });
      if (r.count !== 1) throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
      await this.event(tx, g, 'CONSENTED', userId, { accessLevel: g.accessLevel, noticeVersion: input.noticeVersion, otpVerifiedAt: proof.verifiedAt });
      await tx.profileInvite.updateMany({ where: { grantId: g.id, status: 'PENDING' }, data: { status: 'ACCEPTED' } });
      await this.audit(tx, userId, 'FAMILY_GRANT_CONSENTED', g.patientProfileId, g.id);
    });
    return { grantId: g.id, status: 'ACTIVE' as const, accessLevel: g.accessLevel };
  }

  /** Decline needs no code. */
  async decline(userId: string, grantId: string) {
    const g = await this.consenterGrant(this.prisma, userId, grantId);
    const now = this.now();
    const myName = await this.nameOf(userId);
    await runTransaction(this.prisma, async (tx) => {
      const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: 'PENDING' }, data: { status: 'REVOKED', endReason: 'DECLINED', revokedAt: now, revokedByUserId: userId } });
      if (r.count !== 1) throw new FamilyError(409, 'REQUEST_CLOSED', 'This request is no longer waiting');
      await this.event(tx, g, 'DECLINED', userId);
      await tx.profileInvite.updateMany({ where: { grantId: g.id, status: 'PENDING' }, data: { status: 'DECLINED' } });
      await this.audit(tx, userId, 'FAMILY_GRANT_DECLINED', g.patientProfileId, g.id);
      const requesterProfile = await tx.patientProfile.findUnique({ where: { userId: g.grantedByUserId }, select: { id: true } });
      if (requesterProfile) await this.item(tx, requesterProfile.id, 'family_access_removed', `family_declined:${g.id}`, { direction: 'declined', name: myName ?? '' });
    });
    return { grantId: g.id, status: 'REVOKED' as const };
  }

  /** The owner changes a manager's level. Lowering is at once; raising to Full needs a fresh code to the owner's number. */
  async changeAccessLevel(ownerUserId: string, grantId: string, input: { accessLevel: AccessLevel; requestId?: string; code?: string }) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, role: 'MANAGER', status: 'ACTIVE', patientProfile: { userId: ownerUserId } } });
    if (!g) throw notFound();
    if (g.accessLevel === input.accessLevel) return { grantId: g.id, accessLevel: g.accessLevel };
    const now = this.now();
    let proof: { requestId: string; verifiedAt: Date } | null = null;
    if (input.accessLevel === 'FULL') {
      if (!input.requestId || !input.code) throw new FamilyError(400, 'CODE_REQUIRED', 'Raising access to Full needs a code sent to your number');
      proof = await this.checkCode(ownerUserId, 'GRANT_CONSENT', g.id, input.requestId, input.code);
    }
    await runTransaction(this.prisma, async (tx) => {
      if (proof) await this.consumeCode(tx, proof.requestId, now);
      const r = await tx.profileGrant.updateMany({ where: { id: g.id, status: 'ACTIVE' }, data: { accessLevel: input.accessLevel } });
      if (r.count !== 1) throw notFound();
      await this.event(tx, g, 'LEVEL_CHANGED', ownerUserId, { accessLevel: input.accessLevel, ...(proof ? { otpVerifiedAt: proof.verifiedAt } : {}) });
      await this.audit(tx, ownerUserId, 'FAMILY_GRANT_LEVEL_CHANGED', g.patientProfileId, g.id);
    });
    return { grantId: g.id, accessLevel: input.accessLevel };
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
    const ownerName = await this.nameOf(ownerUserId);
    await runTransaction(this.prisma, async (tx) => {
      const atClaim = g.status === 'PENDING_OWNER_DECISION';
      if (!(await this.endGrant(tx, g, ownerUserId, atClaim ? 'REMOVED_AT_CLAIM' : 'REMOVED_BY_OWNER', atClaim ? 'FAMILY_GRANT_REMOVED_AT_CLAIM' : 'FAMILY_GRANT_REVOKED', atClaim ? 'REMOVED_AT_CLAIM' : 'REVOKED'))) throw notFound();
      const granteeProfile = await tx.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { id: true } });
      if (granteeProfile) await this.item(tx, granteeProfile.id, 'family_access_removed', `family_removed:${g.id}`, { direction: 'you_were_removed', name: ownerName ?? '' });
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
    if (!g) throw notFound();
    const myName = await this.nameOf(granteeUserId);
    await runTransaction(this.prisma, async (tx) => {
      if (g.role === 'GUARDIAN') {
        await this.lockProfile(tx, g.patientProfileId);
        const others = await tx.profileGrant.count({ where: { patientProfileId: g.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE', id: { not: g.id } } });
        if (g.status === 'ACTIVE' && others === 0) throw new FamilyError(409, 'SOLE_GUARDIAN', 'Add a second guardian before you stop managing this profile');
      }
      if (!(await this.endGrant(tx, g, granteeUserId, g.role === 'GUARDIAN' ? 'REMOVED_BY_GUARDIAN' : 'STOPPED_BY_MANAGER', 'FAMILY_GRANT_REVOKED'))) throw notFound();
      if (g.role === 'MANAGER' && g.patientProfile.userId) {
        const ownerProfile = await tx.patientProfile.findUnique({ where: { userId: g.patientProfile.userId }, select: { id: true } });
        if (ownerProfile) await this.item(tx, ownerProfile.id, 'family_access_removed', `family_stopped:${g.id}`, { direction: 'stopped', name: myName ?? '' });
      }
    });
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

  // ---------------------------------------------------------------- lists

  /** Profiles I manage, requests I have sent, and how many more I can add. */
  async managed(userId: string) {
    const now = this.now();
    const grants = await this.prisma.profileGrant.findMany({
      where: { granteeUserId: userId, status: { in: ['ACTIVE', 'PENDING_OWNER_DECISION'] } },
      orderBy: { createdAt: 'asc' },
      include: { patientProfile: { select: { id: true, fullName: true, kind: true, dateOfBirth: true, aiReadingEnabled: true, user: { select: { accountState: true } } } } },
    });
    const profiles = [];
    for (const g of grants) {
      const p = g.patientProfile;
      let dependent: Record<string, unknown> | null = null;
      if (p.kind === 'DEPENDENT') {
        const dob = p.dateOfBirth ? isoDay(p.dateOfBirth) : null;
        const guardians = await this.prisma.profileGrant.count({ where: { patientProfileId: p.id, role: 'GUARDIAN', status: 'ACTIVE' } });
        dependent = {
          dateOfBirth: dob,
          turnsEighteenOn: dob ? eighteenthBirthday(dob) : null,
          canHandOver: dob ? eighteenthBirthday(dob) <= indiaDate(now) : false,
          aiReadingEnabled: p.aiReadingEnabled,
          guardianCount: guardians,
          // The warning before this account is deleted: the child's profile is deleted with it.
          soleGuardian: g.role === 'GUARDIAN' && g.status === 'ACTIVE' && guardians <= 1,
        };
      }
      profiles.push({
        grantId: g.id,
        profileId: p.id,
        name: patientNameOrNull(p.fullName),
        kind: p.kind,
        role: g.role,
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
        status: g.status,
        // False while the owner's account is deactivated or waiting for deletion, or while the owner decides at 18.
        available: g.status === 'ACTIVE' && (!p.user || p.user.accountState === 'ACTIVE'),
        consentedAt: g.consentedAt?.toISOString() ?? null,
        dependent,
      });
    }
    const name = await this.nameOf(userId);
    const invites = await this.prisma.profileInvite.findMany({ where: { inviterUserId: userId, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    const used = profiles.filter((p) => p.status === 'ACTIVE').length + invites.filter((i) => i.kind === 'ADULT_MANAGE').length;
    return {
      profiles,
      sentRequests: invites.map((i) => ({
        requestId: i.id,
        kind: i.kind,
        phoneMasked: i.phoneMasked,
        accessLevel: i.accessLevel,
        profileId: i.patientProfileId,
        expiresAt: i.expiresAt.toISOString(),
        shareText: this.shareText(name, i.kind === 'ADULT_MANAGE' ? 'ADULT' : 'GUARDIAN'),
      })),
      limits: { maxProfiles: LIM.maxManagedProfiles, used, canAdd: used < LIM.maxManagedProfiles },
    };
  }

  /** Who can see a profile: the caller's own, or a child the caller is an active guardian of. */
  async accessList(userId: string, profileId?: string) {
    const own = await this.ownProfileId(userId);
    const target = profileId ?? own;
    if (!target || !isUuid(target)) throw notFound();
    const isOwner = target === own;
    if (!isOwner) {
      const mine = await this.prisma.profileGrant.findFirst({ where: { patientProfileId: target, granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE' }, select: { id: true } });
      if (!mine) throw notFound();
    }
    // A guardian never sees who a pending second-guardian invite went to, only the masked number, so the list can't
    // show whether the number is registered (Lead decision 2). The name appears once they consent.
    const grants = await this.prisma.profileGrant.findMany({
      where: { patientProfileId: target, status: { in: [...LIVE] }, ...(isOwner ? {} : { NOT: { role: 'GUARDIAN', status: 'PENDING' } }) },
      orderBy: { createdAt: 'asc' },
    });
    const entries: Record<string, unknown>[] = [];
    for (const g of grants) {
      entries.push({
        grantId: g.id,
        role: g.role,
        name: await this.nameOf(g.granteeUserId),
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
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
    return rows.map((r) => ({ actorId: r.userId, actorName: names.get(r.userId) ?? null, isYou: r.userId === userId, action: r.action, at: r.createdAt.toISOString() }));
  }

  // ---------------------------------------------------------------- 3. children

  private requireChildSwitch(): void {
    if (!this.opts.childProfilesEnabled()) throw notFound();
  }

  /** A fresh proof of the guardian's own number before a child profile is made. */
  async sendChildConsentCode(userId: string, input: { installId: string; ip: string; channel?: OtpChannel }): Promise<RequestCodeResult> {
    this.requireChildSwitch();
    return this.opts.phoneAuth.requestConsentCode({ userId, purpose: 'GUARDIAN_CONSENT', subjectId: userId, ...input });
  }

  async createChild(
    userId: string,
    input: { fullName: string; dateOfBirth: string; gender: string; genderSelfDescription?: string; noticeVersion: string; requestId: string; code: string },
  ) {
    this.requireChildSwitch();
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
      const used = (await tx.profileGrant.count({ where: { granteeUserId: userId, status: 'ACTIVE' } })) + (await tx.profileInvite.count({ where: { inviterUserId: userId, kind: 'ADULT_MANAGE', status: 'PENDING' } }));
      if (used >= LIM.maxManagedProfiles) throw new FamilyError(409, 'MANAGED_PROFILE_LIMIT', `You can manage up to ${LIM.maxManagedProfiles} profiles`, { max: LIM.maxManagedProfiles });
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
        },
      });
      await this.event(tx, g, 'CONSENTED', userId, { accessLevel: 'FULL', noticeVersion: input.noticeVersion, otpVerifiedAt: proof.verifiedAt });
      await this.audit(tx, userId, 'CHILD_PROFILE_CREATED', p.id, g.id);
      return { profileId: p.id, grantId: g.id };
    });
    return { ...created, name: input.fullName, role: 'GUARDIAN' as const, accessLevel: 'FULL' as const };
  }

  private async guardianGrant(userId: string, profileId: string): Promise<ProfileGrant> {
    if (!isUuid(profileId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE', patientProfile: { kind: 'DEPENDENT', userId: null } } });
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
      const expiresAt = new Date(now.getTime() + LIM.requestTtlDays * DAY_MS);
      let grantId: string | null = null;
      if (target && target.accountState === 'ACTIVE' && target.patientProfile) {
        const mine = await tx.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: target.id, status: { in: [...LIVE] } }, select: { id: true } });
        if (mine) return quiet;
        const g = await tx.profileGrant.create({ data: { patientProfileId: profileId, granteeUserId: target.id, role: 'GUARDIAN', accessLevel: 'FULL', status: 'PENDING', grantedByUserId: userId, expiresAt } });
        grantId = g.id;
        await this.event(tx, g, 'REQUESTED', userId, { accessLevel: 'FULL' });
        await this.audit(tx, userId, 'FAMILY_REQUEST_SENT', profileId, g.id);
        await this.item(tx, target.patientProfile.id, 'family_request', `family_request:${g.id}`, { grantId: g.id, requesterName: name ?? '', accessLevel: 'FULL', role: 'GUARDIAN' });
      }
      const invite = await tx.profileInvite.create({
        data: { kind: 'SECOND_GUARDIAN', inviterUserId: userId, patientProfileId: profileId, phoneHmac: hmac, phoneMasked: maskNumber(e164), accessLevel: 'FULL', grantId, expiresAt },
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
  private async tellGuardians(tx: Tx, child: { id: string; fullName: string | null }, claimId: string, outcome: 'started' | 'withdrawn' | 'objected' | 'cancelled', actorUserId: string, extra: Prisma.InputJsonObject = {}): Promise<void> {
    const guardians = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, role: 'GUARDIAN', status: 'ACTIVE' }, select: { granteeUserId: true } });
    const actorProfile = await tx.patientProfile.findUnique({ where: { userId: actorUserId }, select: { fullName: true } });
    const byName = patientNameOrNull(actorProfile?.fullName) ?? '';
    for (const gd of guardians) {
      const gp = await tx.patientProfile.findUnique({ where: { userId: gd.granteeUserId }, select: { id: true } });
      if (gp) await this.item(tx, gp.id, 'family_claimed', `family_handover:${claimId}:${outcome}:${gp.id}`, { outcome, name: patientNameOrNull(child.fullName) ?? '', byName, byYou: gd.granteeUserId === actorUserId, ...extra });
    }
  }

  /**
   * From the 18th birthday a guardian starts the handover to the young adult's own number.
   * - Only one handover can be pending. A second guardian can't replace or cancel it silently: starting another is a 409,
   *   and a pending one is cancelled only by the guardian who started it (or objected to by the other guardian).
   * - The guardian is shown a one-time handover code, once. The young adult needs it, as well as the date of birth.
   * - With a second guardian, the claim can't finish for 24 hours, and every guardian is told at once.
   */
  async startHandover(userId: string, profileId: string, input: { phone: unknown }): Promise<NumberReply & { shareText: string; handoverCode: string; expiresAt: string; claimableAfter: string | null }> {
    await this.guardianGrant(userId, profileId);
    const now = this.now();
    const profile = await this.prisma.patientProfile.findUnique({ where: { id: profileId }, select: { dateOfBirth: true, fullName: true } });
    if (!profile?.dateOfBirth || eighteenthBirthday(isoDay(profile.dateOfBirth)) > indiaDate(now)) throw new FamilyError(422, 'NOT_YET_18', 'A handover can start from the 18th birthday');
    const e164 = this.parse(input.phone);
    const name = await this.nameOf(userId);
    await this.expireDue();
    const code = FamilyService.newHandoverCode();
    const out = await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, profileId);
      // Still an active guardian once the profile row is locked.
      if (!(await tx.profileGrant.findFirst({ where: { patientProfileId: profileId, granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE' }, select: { id: true } }))) throw notFound();
      const pending = await tx.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } }, select: { initiatedByUserId: true } });
      if (pending) throw new FamilyError(409, 'HANDOVER_PENDING', 'A handover is already waiting for this profile', { startedByYou: pending.initiatedByUserId === userId });
      const started = await tx.profileClaim.count({ where: { initiatedByUserId: userId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
      if (started >= LIM.maxHandoversPerDay) throw new FamilyError(429, 'RATE_LIMITED', 'Too many handovers started. Try again tomorrow.', { retryAfterSeconds: 3600 });
      const others = await tx.profileGrant.count({ where: { patientProfileId: profileId, role: 'GUARDIAN', status: 'ACTIVE', granteeUserId: { not: userId } } });
      const claimableAfter = others > 0 ? new Date(now.getTime() + LIM.handoverCoolingOffHours * 3_600_000) : null;
      const expiresAt = new Date(now.getTime() + LIM.claimTtlDays * DAY_MS);
      const id = crypto.randomUUID();
      const c = await tx.profileClaim.create({
        data: { id, patientProfileId: profileId, initiatedByUserId: userId, phoneHmac: this.opts.phoneAuth.phoneHash(e164), phoneMasked: maskNumber(e164), expiresAt, codeHash: FamilyService.hashCode(id, code), claimableAfter },
      });
      await this.audit(tx, userId, 'FAMILY_HANDOVER_STARTED', profileId, c.id, 'PROFILE_CLAIM');
      await this.tellGuardians(tx, { id: profileId, fullName: profile.fullName }, c.id, 'started', userId, { coolingOff: claimableAfter !== null });
      return { id: c.id, expiresAt, claimableAfter };
    });
    return { requestId: out.id, shareText: this.shareText(name, 'HANDOVER'), handoverCode: code, expiresAt: out.expiresAt.toISOString(), claimableAfter: out.claimableAfter?.toISOString() ?? null };
  }

  /** The pending handover of a child, as the guardian sees it. Never includes the code. */
  async handoverStatus(userId: string, profileId: string) {
    await this.guardianGrant(userId, profileId);
    const now = this.now();
    const c = await this.prisma.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    if (!c) return { status: 'NONE' as const };
    const mine = c.initiatedByUserId === userId;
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
      canObject: !mine,
    };
  }

  private async endHandover(userId: string, profileId: string, byStarter: boolean) {
    await this.guardianGrant(userId, profileId);
    const now = this.now();
    const child = await this.prisma.patientProfile.findUnique({ where: { id: profileId }, select: { id: true, fullName: true } });
    if (!child) throw notFound();
    await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, profileId);
      const c = await tx.profileClaim.findFirst({ where: { patientProfileId: profileId, status: 'PENDING', expiresAt: { gt: now } } });
      // Cancel is the starter's; objecting is the other guardian's. Anyone else gets 404.
      if (!c || (c.initiatedByUserId === userId) !== byStarter) throw notFound();
      const r = await tx.profileClaim.updateMany({ where: { id: c.id, status: 'PENDING' }, data: { status: 'CANCELLED', cancelledByUserId: userId } });
      if (r.count !== 1) throw notFound();
      await this.audit(tx, userId, byStarter ? 'FAMILY_HANDOVER_CANCELLED' : 'FAMILY_HANDOVER_OBJECTED', profileId, c.id, 'PROFILE_CLAIM');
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

  /** Is a handover waiting for this number? (the sign-in reply's `claimAvailable`) */
  async claimAvailable(user: { phoneE164: string }): Promise<boolean> {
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
   * The young adult takes over the profile. They signed in on the claimed number (so they hold an account with an empty
   * placeholder profile) and now confirm the date of birth. Refused when that account already has its own data (no
   * merging yet). One transaction; every guardian drops to PENDING_OWNER_DECISION, which gives no access.
   */
  async claim(userId: string, deviceId: string, input: { dateOfBirth: string; handoverCode?: string }): Promise<{ profileId: string; name: string | null; session: SessionTokens }> {
    const now = this.now();
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, phoneE164: true, patientProfile: { select: { id: true, kind: true, profileCompletedAt: true } } } });
    if (!user?.phoneE164 || !user.patientProfile) throw notFound();
    const hmac = this.opts.phoneAuth.phoneHash(user.phoneE164);
    const claim = await this.prisma.profileClaim.findFirst({ where: { phoneHmac: hmac, status: 'PENDING', expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
    if (!claim) throw notFound();
    const placeholder = user.patientProfile;
    const child = await this.prisma.patientProfile.findUnique({ where: { id: claim.patientProfileId }, select: { id: true, kind: true, userId: true, dateOfBirth: true, fullName: true } });
    if (!child || child.kind !== 'DEPENDENT' || child.userId !== null || !child.dateOfBirth) throw notFound();
    if (eighteenthBirthday(isoDay(child.dateOfBirth)) > indiaDate(now)) throw new FamilyError(422, 'NOT_YET_18', 'This profile can be taken over from the 18th birthday');
    // With a second guardian the claim waits out the cooling-off, so the other guardian can object.
    // (A second guardian who joined after the handover started brings the same wait, counted from the start.)
    let readyAt = claim.claimableAfter;
    if (!readyAt && (await this.prisma.profileGrant.count({ where: { patientProfileId: claim.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE', granteeUserId: { not: claim.initiatedByUserId } } })) > 0) {
      readyAt = new Date(claim.createdAt.getTime() + LIM.handoverCoolingOffHours * 3_600_000);
    }
    if (readyAt && readyAt > now) throw new FamilyError(409, 'HANDOVER_COOLING_OFF', 'This handover can be finished later', { availableAt: readyAt.toISOString() });
    // The handover code is needed as well as the date of birth: only the young adult was given it.
    const typedCode = FamilyService.normaliseCode(input.handoverCode);
    if (!typedCode) throw new FamilyError(400, 'HANDOVER_CODE_REQUIRED', 'Enter the handover code the guardian was shown');
    // An account that already has its own details or records is refused: merging comes later.
    const existing = await runTransaction(this.prisma, async (tx) => placeholder.profileCompletedAt !== null || (await this.holdsData(tx, placeholder.id)));
    if (existing) throw new FamilyError(409, 'CLAIM_ACCOUNT_EXISTS', 'This number already has an account with its own details, so the profile cannot be handed over yet');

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
          await tx.profileClaim.updateMany({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
          const guardians = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, role: 'GUARDIAN', status: 'ACTIVE' }, select: { granteeUserId: true } });
          for (const gd of guardians) {
            const gp = await tx.patientProfile.findUnique({ where: { userId: gd.granteeUserId }, select: { id: true } });
            if (gp) await this.item(tx, gp.id, 'family_claimed', `family_claim_cancelled:${claim.id}:${gp.id}`, { outcome: 'cancelled', name: patientNameOrNull(child.fullName) ?? '' });
          }
          await this.audit(tx, userId, 'FAMILY_HANDOVER_CANCELLED', child.id, claim.id, 'PROFILE_CLAIM');
        });
        throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      }
      throw new FamilyError(400, 'WRONG_DATE_OF_BIRTH', 'Those details do not match', { attemptsLeft: LIM.maxClaimTries - attempts });
    }

    await runTransaction(this.prisma, async (tx) => {
      await this.lockProfile(tx, child.id);
      // The guardian who started it must still be a guardian (the profile row is locked, so it can't change meanwhile).
      if (!(await tx.profileGrant.findFirst({ where: { patientProfileId: child.id, granteeUserId: claim.initiatedByUserId, role: 'GUARDIAN', status: 'ACTIVE' }, select: { id: true } }))) {
        throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      }
      const won = await tx.profileClaim.updateMany({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'CLAIMED', claimedByUserId: userId, claimedAt: now } });
      if (won.count !== 1) throw new FamilyError(409, 'CLAIM_CANCELLED', 'This handover was cancelled. Ask for a new one.');
      const still = await tx.patientProfile.findFirst({ where: { id: child.id, kind: 'DEPENDENT', userId: null }, select: { id: true } });
      if (!still) throw notFound();
      // The empty placeholder goes first: user_id is unique.
      await tx.patientProfile.deleteMany({ where: { id: placeholder.id, userId } });
      await tx.patientProfile.update({ where: { id: child.id }, data: { userId, kind: 'SELF', claimedAt: now } });
      await tx.patientAccess.create({ data: { userId, patientProfileId: child.id } });
      const grants = await tx.profileGrant.findMany({ where: { patientProfileId: child.id, status: { in: ['ACTIVE', 'PENDING'] } } });
      for (const g of grants) {
        if (g.status === 'ACTIVE') await tx.profileGrant.update({ where: { id: g.id }, data: { status: 'PENDING_OWNER_DECISION' } });
        else await this.endGrant(tx, g, userId, 'REMOVED_AT_CLAIM', 'FAMILY_GRANT_REMOVED_AT_CLAIM', 'REMOVED_AT_CLAIM');
      }
      await tx.profileInvite.updateMany({ where: { patientProfileId: child.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      await this.audit(tx, userId, 'PROFILE_CLAIMED', child.id, claim.id, 'PROFILE_CLAIM');
      for (const g of grants.filter((x) => x.status === 'ACTIVE')) {
        const gp = await tx.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { id: true } });
        if (gp) await this.item(tx, gp.id, 'family_claimed', `family_claimed:${claim.id}:${gp.id}`, { outcome: 'claimed', name: patientNameOrNull(child.fullName) ?? '' });
      }
    });
    const session = await this.opts.phoneAuth.sessionAfterClaim(userId, deviceId);
    if (!session) throw notFound();
    return { profileId: child.id, name: patientNameOrNull(child.fullName), session };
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
    const mine = await this.prisma.profileGrant.findMany({ where: { granteeUserId: userId, role: 'GUARDIAN', status: 'ACTIVE' }, include: { patientProfile: { select: { id: true, fullName: true } } } });
    const sole = [];
    for (const g of mine) {
      const others = await this.prisma.profileGrant.count({ where: { patientProfileId: g.patientProfileId, role: 'GUARDIAN', status: 'ACTIVE', granteeUserId: { not: userId } } });
      if (others === 0) sole.push({ profileId: g.patientProfileId, name: patientNameOrNull(g.patientProfile.fullName) });
    }
    return { deletesChildProfiles: sole.length > 0, children: sole, suggestion: sole.length > 0 ? 'ADD_SECOND_GUARDIAN' : null };
  }

  // ---------------------------------------------------------------- 6. alerts

  /** My own alerts for one link. A guardian can't go below CRITICAL_ONLY. Never touches the profile's own reminders. */
  async setAlertLevel(userId: string, grantId: string, level: GrantAlertLevel) {
    if (!isUuid(grantId)) throw notFound();
    const g = await this.prisma.profileGrant.findFirst({ where: { id: grantId, granteeUserId: userId, status: 'ACTIVE' } });
    if (!g) throw notFound();
    if (g.role === 'GUARDIAN' && level === 'NONE') throw new FamilyError(422, 'GUARDIAN_ALERTS_LOCKED', 'Alerts about a missed or unconfirmed dose stay on for a guardian', { minimum: 'CRITICAL_ONLY' });
    if (g.alertLevel !== level) {
      await runTransaction(this.prisma, async (tx) => {
        await tx.profileGrant.update({ where: { id: g.id }, data: { alertLevel: level } });
        await this.event(tx, g, 'ALERTS_CHANGED', userId);
        await this.audit(tx, userId, 'FAMILY_GRANT_ALERTS_CHANGED', g.patientProfileId, g.id);
      });
    }
    return { grantId: g.id, alertLevel: level };
  }
}
