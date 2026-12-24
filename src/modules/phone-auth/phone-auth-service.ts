import crypto from 'node:crypto';
import { inTestNumberRange, type TestNumberRange } from '../../config/test-number-range.js';
import jwt from 'jsonwebtoken';
import { PHONE_AUTH_LIMITS as L } from './limits.js';
import { countryOf, parseAnyPhone, parsePhone } from './phone.js';
import { cleanDeviceModel } from './device-model.js';
import { reviewerWindowOpen, REVIEWER_ACCOUNT_CREATED, type ReviewerAccess } from './reviewer.js';
import type { AccountEvent } from '../notifications/service.js';
import {
  KeyedHasher,
  generateOtpCode,
  generateRecoveryCode,
  normalizeRecoveryCode,
  randomToken,
  sha256Hex,
} from './keyed-hash.js';
import type { AccountState, PhoneAuthStore, OtpChannel, OtpDelivery, OtpPurpose, PhoneUserRow, DeviceRow, ProofKind, ProofMethod, ProofRow, ProfileView } from './phone-auth-store.js';
import { AccountLifecycle, DELETION_WINDOW_DAYS, type ComeBackKind } from '../account/lifecycle.js';
import { asSystem } from '../persistence/patient-context.js';
import { getPrismaClient } from '../persistence/database.js';
import { WhatsAppSendError, type WhatsAppSender } from './whatsapp-sender.js';
import { DisabledSmsSender, type SmsSender } from './sms-sender.js';
import { checkIfMatch, type IfMatch } from '../../middleware/if-match.js';

/**
 * Phone sign-in with WhatsApp codes (Phase 5 tasks 7-9).
 *
 * Rules kept here:
 * - Codes: 6 digits from a CSPRNG, stored only as HMAC-SHA256, compared in constant time, single use,
 *   10 minutes, a new code cancels the old one, 3 wrong attempts lock the code.
 * - Limits are keyed by hashes of the number, install id and IP, never the values.
 * - The code request never looks the number up, so it answers the same for known and unknown numbers.
 * - New device (P2): recovery code if the account has one; otherwise, after 90 days unused, no session
 *   until support confirms the person.
 * - Nothing here logs. The only output is a count metric with no number, code or name in it.
 */

const DISABLED_SMS = new DisabledSmsSender();
/** Phase 10 D7: the version stored with an AI reading switch. The switch has no text of its own yet; the lawyer decides (O2). */
export { AI_READING_CONSENT_VERSION } from '../legal/notices.js';
import { AI_READING_CONSENT_VERSION, coversAiReading } from '../legal/notices.js';
import { aiReadingState } from '../legal/ai-reading.js';
const DEFAULT_SMS_DAILY_CAP = 500;

export type DevicePlatform = 'ios' | 'android' | 'web' | 'other';

export interface DeviceInfo {
  installId: string;
  name: string;
  platform: DevicePlatform;
  /** The phone's model name (PR-04). A label: cleaned and cut to 64 characters before it is stored. */
  model?: string | null;
}

/** PR-04: where the recovery code stands. */
export type RecoveryCodeState = 'none' | 'set' | 'used' | 'unconfirmed';

export function recoveryCodeState(user: Pick<PhoneUserRow, 'recoveryCodeHmac' | 'recoveryCodeConfirmedAt' | 'recoveryCodeUsedAt'>): RecoveryCodeState {
  if (!user.recoveryCodeHmac) return user.recoveryCodeUsedAt ? 'used' : 'none';
  return user.recoveryCodeConfirmedAt ? 'set' : 'unconfirmed';
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  deviceId: string;
}

export type RequestCodeResult =
  | { ok: true; requestId: string; channel: OtpChannel; smsAvailable: boolean }
  | { ok: false; error: 'INVALID_PHONE' }
  /** A valid number in a country we don't serve yet. */
  | { ok: false; error: 'UNSUPPORTED_COUNTRY' }
  /** WhatsApp is switched off. `smsAvailable` says whether SMS is on for the number's country (the backup). */
  | { ok: false; error: 'OTP_UNAVAILABLE'; smsAvailable: boolean }
  /** WhatsApp said at once that the number has no WhatsApp. The request counts, and SMS may now be asked for. */
  | { ok: false; error: 'WHATSAPP_UNAVAILABLE'; smsAvailable: boolean }
  /** SMS asked for while it is off for the country, over the daily SMS cap, or before WhatsApp was tried. */
  | { ok: false; error: 'SMS_UNAVAILABLE' }
  /** The proof or recovery token behind this request has expired or was used. */
  | { ok: false; error: 'PROOF_EXPIRED' }
  /** The proof is not this account's or this device's. */
  | { ok: false; error: 'PROOF_NOT_FOUND' }
  | {
      ok: false;
      error: 'RATE_LIMITED';
      reason: 'RESEND_TOO_SOON' | 'TOO_MANY_CODES' | 'TOO_MANY_SMS' | 'NUMBER_LOCKED' | 'DAILY_LIMIT';
      retryAfterSeconds: number;
    };

export type SignInResult =
  | { status: 'SIGNED_IN'; isNewUser: boolean; profileComplete: boolean; session: SessionTokens; recoveryCodeUsed?: boolean; claimAvailable?: boolean }
  | {
      status: 'SECOND_FACTOR_REQUIRED';
      secondFactorToken: string;
      methods: Array<'RECOVERY_CODE'>;
      expiresInSeconds: number;
      /** What "I don't have my code" leads to (A02 → A03). */
      withoutCode: 'RECORDS_HIDDEN' | 'CONTACT_SUPPORT';
    }
  | { status: 'SUPPORT_REQUIRED' }
  /**
   * Phase 10 D4: the code (and, on a new phone, the second factor) was right, but the account is deactivated or waiting
   * for deletion. No session: the single-use action token only lets the next call Reactivate or Restore (or, from the
   * other prompt, Delete Instead or Keep Deletion). `purgeAfter` comes with RESTORE_REQUIRED.
   */
  | { status: 'REACTIVATE_REQUIRED' | 'RESTORE_REQUIRED'; actionToken: string; expiresInSeconds: number; purgeAfter?: Date };

export type VerifyCodeResult =
  | { ok: true; result: SignInResult }
  | { ok: false; error: 'CODE_EXPIRED' }
  | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
  | { ok: false; error: 'LOCKED'; retryAfterSeconds: number };

export type SecondFactorResult =
  | { ok: true; result: SignInResult }
  | { ok: false; error: 'CHALLENGE_EXPIRED' }
  | { ok: false; error: 'WRONG_RECOVERY_CODE'; attemptsLeft: number }
  | { ok: false; error: 'LOCKED'; retryAfterSeconds?: number };

export interface VerifiedPhoneToken {
  userId: string;
  patientProfileId: string;
  deviceId: string;
  profileComplete: boolean;
  /** Phase 10 D1: anything but ACTIVE is answered 401 ACCOUNT_INACTIVE by the auth middleware. */
  accountState: AccountState;
  /** T5-02: true while the latest HEALTH_DATA answer is a withdrawal. Health-data routes then answer 403 CONSENT_REQUIRED. */
  healthConsentWithdrawn?: boolean;
}

export interface PhoneAuthOptions {
  store: PhoneAuthStore;
  sender: WhatsAppSender;
  /** The SMS backup (S01/S02 v1.2). Defaults to off. */
  smsSender?: SmsSender;
  /** ISO country codes whose numbers may sign in. Defaults to India only. */
  allowedCountries?: string[];
  /** ISO country codes where SMS is switched on (per-country switch). Defaults to none. */
  smsCountries?: string[];
  /** SMS codes across the whole service per UTC day; above it SMS is no longer offered. */
  smsDailyCap?: number;
  hmacSecret: string;
  jwtSecret: string;
  dailyCap: number;
  /** Local/test only (validateProductionConfig refuses both in production). */
  fixedCode?: string;
  testNumbers?: string[];
  /** Dev only: every number from `from` to `to` also counts as a test number (OTP_TEST_NUMBER_RANGE). */
  testNumberRange?: TestNumberRange | null;
  /** Counts only, never a number, code or name. Defaults to nothing. */
  metric?: (
    name: 'OtpCodesSent' | 'OtpDailyCapReached' | 'OtpSendFailed' | 'OtpSmsSent' | 'OtpSmsSendFailed' | 'OtpSmsCapReached',
    value: number,
  ) => void;
  clock?: () => Date;
  /** The store reviewer's sign-in (one number, one fixed code, only until a date). Unset: off. */
  reviewer?: ReviewerAccess | null;
  /** Phase 10: deactivate, delete, reactivate and restore. Defaults to the Prisma one. */
  lifecycle?: AccountLifecycle;
  /** Phase 8: account events for the bell (new phone, recovery code used, number changed) and push cleanup. Never throws into a sign-in. */
  onAccountEvent?: (event: AccountEvent) => Promise<void> | void;
  /** Phase 12: profiles managed by another user. Both are best effort: a sign-in never depends on them. */
  family?: {
    /** A new account was just made: waiting invites for its number become pending requests. */
    onNewUser(user: PhoneUserRow): Promise<void>;
    /** A turning-18 handover is waiting for this number. */
    claimAvailable(user: PhoneUserRow): Promise<boolean>;
  };
}

const WEB_DELETION_TOKEN_TTL_SECONDS = 10 * 60;

export class PhoneAuthService {
  private readonly hasher: KeyedHasher;
  private readonly now: () => Date;
  private readonly metric: NonNullable<PhoneAuthOptions['metric']>;

  /** Tells the bell about an account event. A failure is swallowed: sign-in never depends on it. */
  private async emit(event: AccountEvent): Promise<void> {
    try {
      await this.opts.onAccountEvent?.(event);
    } catch {
      console.error(JSON.stringify({ level: 'warn', event: 'account_event_failed', type: event.type }));
    }
  }

  constructor(private readonly opts: PhoneAuthOptions) {
    this.hasher = new KeyedHasher(opts.hmacSecret);
    this.now = opts.clock ?? (() => new Date());
    this.metric = opts.metric ?? (() => undefined);
  }

  get enabled(): boolean {
    return this.opts.sender.enabled;
  }

  /** The WhatsApp sender, for account notices (EG-03). */
  get whatsappSender(): WhatsAppSender {
    return this.opts.sender;
  }

  /** Phase 12: the family flows' sign-in hooks, attached after construction (tests build the service themselves). */
  attachFamily(hooks: NonNullable<PhoneAuthOptions['family']>): void {
    this.opts.family = hooks;
  }

  private _lifecycle?: AccountLifecycle;
  /** The account lifecycle (Phase 10). Trusted code: it works across accounts, after a token proved who is calling. */
  get lifecycle(): AccountLifecycle {
    this._lifecycle ??= this.opts.lifecycle ?? asSystem(new AccountLifecycle(getPrismaClient(), this.now));
    return this._lifecycle;
  }

  private get allowedCountries(): string[] {
    return this.opts.allowedCountries ?? ['IN'];
  }

  private get smsSender(): SmsSender {
    return this.opts.smsSender ?? DISABLED_SMS;
  }

  /** The per-country SMS switch and a working sender (not the daily cap, which needs a count). */
  private smsSwitchedOn(country: string | undefined): boolean {
    return Boolean(country) && this.smsSender.enabled && (this.opts.smsCountries ?? []).includes(country!);
  }

  /** A configured test number with a fixed code active (dev only: validateProductionConfig refuses both in production). */
  private isFixedCodeNumber(phoneE164: string): boolean {
    return Boolean(this.opts.fixedCode) && ((this.opts.testNumbers ?? []).includes(phoneE164) || inTestNumberRange(this.opts.testNumberRange, phoneE164));
  }

  /** The reviewer's number, while the review window is open. */
  private isReviewerNumber(phoneE164: string): boolean {
    return this.opts.reviewer?.number === phoneE164 && reviewerWindowOpen(this.opts.reviewer, this.now());
  }

  /** Whether SMS is on for this country right now: switched on, and today's SMS cap not reached. */
  private async smsAvailableFor(country: string | undefined, now: Date): Promise<boolean> {
    if (!this.smsSwitchedOn(country)) return false;
    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    return (await this.opts.store.countOtpRequests('all', dayStart, 'SMS')) < (this.opts.smsDailyCap ?? DEFAULT_SMS_DAILY_CAP);
  }

  // -------------------------------------------------------------------------
  // POST /auth/otp/request
  // -------------------------------------------------------------------------

  async requestCode(input: {
    phone: unknown;
    installId: string;
    ip: string;
    termsVersion: string;
    channel?: OtpChannel;
  }): Promise<RequestCodeResult> {
    const parsed = parsePhone(input.phone, this.allowedCountries);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return this.issueCode(parsed.phone.e164, parsed.phone.country, input, {
      purpose: 'SIGN_IN',
      termsVersion: input.termsVersion,
      userId: null,
      channel: input.channel ?? 'WHATSAPP',
    });
  }

  /**
   * Sends a code to a number, under every limit (by the number's keyed hash, install, IP, daily cap).
   * The number is never looked up here, so the reply is the same for known and unknown numbers.
   *
   * Limits count codes on both channels, so switching channel never gives extra tries. SMS adds its own,
   * stricter limits, is refused unless WhatsApp was tried first for this number from this install, and
   * only runs where the per-country SMS switch is on.
   */
  private async issueCode(
    phoneE164: string,
    country: string,
    input: { installId: string; ip: string },
    meta: { purpose: OtpPurpose; termsVersion: string | null; userId: string | null; channel: OtpChannel; subjectId?: string | null },
  ): Promise<RequestCodeResult> {
    const { channel } = meta;
    // A configured test number never sends, so it works while the sender is disabled (dev before Meta approval).
    const isTestNumber = this.isFixedCodeNumber(phoneE164);
    // The reviewer signs in with the fixed code, so nothing is sent. Unlike a test number, every limit still applies.
    const isReviewer = meta.purpose === 'SIGN_IN' && this.isReviewerNumber(phoneE164);
    if (channel === 'WHATSAPP' && !this.opts.sender.enabled && !isTestNumber && !isReviewer) {
      return { ok: false, error: 'OTP_UNAVAILABLE', smsAvailable: await this.smsAvailableFor(country, this.now()) };
    }

    const now = this.now();
    const { store } = this.opts;
    await store.purgeOtpRequestsBefore(new Date(now.getTime() - L.requestRetentionSeconds * 1000));

    const phoneHmac = this.hasher.hash('phone', phoneE164);
    const installIdHmac = this.hasher.hash('install', input.installId);
    const ipHmac = this.hasher.hash('ip', input.ip);

    if (channel === 'SMS') {
      if (!(await this.smsAvailableFor(country, now))) {
        if (this.smsSwitchedOn(country)) this.metric('OtpSmsCapReached', 1);
        return { ok: false, error: 'SMS_UNAVAILABLE' };
      }
      const since = new Date(now.getTime() - L.smsAfterWhatsAppWindowSeconds * 1000);
      if (!(await store.hasWhatsAppAttempt(phoneHmac, installIdHmac, meta.purpose, since))) {
        return { ok: false, error: 'SMS_UNAVAILABLE' };
      }
    }

    const limited = await this.checkRequestLimits(phoneHmac, installIdHmac, ipHmac, now, channel, isTestNumber);
    if (limited) return limited;

    const code = isTestNumber ? this.opts.fixedCode! : generateOtpCode(L.codeLength);

    await store.cancelOpenOtpRequests(phoneHmac, installIdHmac, now);
    const row = await store.createOtpRequest(
      {
        phoneHmac,
        phoneE164,
        codeHmac: this.hasher.hash('code', code),
        installIdHmac,
        ipHmac,
        termsVersion: meta.termsVersion,
        purpose: meta.purpose,
        channel,
        userId: meta.userId,
        ...(meta.subjectId ? { subjectId: meta.subjectId } : {}),
        expiresAt: new Date(now.getTime() + L.codeTtlSeconds * 1000),
      },
      now,
    );

    if (isTestNumber || isReviewer) {
      // For the reviewer the stored code is a random one nobody is told: it only answers if the window closes meanwhile.
      await store.setDelivery(row.id, 'SENT');
    } else if (channel === 'SMS') {
      try {
        const sent = await this.smsSender.sendCode(phoneE164, code);
        await store.setDelivery(row.id, 'SENT', sent.providerMessageId);
        this.metric('OtpSmsSent', 1);
      } catch {
        await store.setDelivery(row.id, 'FAILED');
        this.metric('OtpSmsSendFailed', 1);
      }
    } else {
      try {
        const sent = await this.opts.sender.sendCode(phoneE164, code);
        await store.setDelivery(row.id, 'SENT', sent.providerMessageId);
        this.metric('OtpCodesSent', 1);
      } catch (err) {
        const unavailable = err instanceof WhatsAppSendError && err.kind === 'UNAVAILABLE';
        await store.setDelivery(row.id, unavailable ? 'WHATSAPP_UNAVAILABLE' : 'FAILED');
        this.metric('OtpSendFailed', 1);
        // WhatsApp said at once that the number isn't on it: tell the app now (S01 moment 1). The code
        // request still counts toward every limit and counts as the WhatsApp attempt SMS needs.
        if (unavailable) return { ok: false, error: 'WHATSAPP_UNAVAILABLE', smsAvailable: await this.smsAvailableFor(country, now) };
        // Any other failure: the reply stays the same; the app learns the outcome from the status call.
      }
    }

    return { ok: true, requestId: row.id, channel, smsAvailable: await this.smsAvailableFor(country, now) };
  }

  private async checkRequestLimits(
    phoneHmac: string,
    installIdHmac: string,
    ipHmac: string,
    now: Date,
    channel: OtpChannel,
    isTestNumber = false,
  ): Promise<RequestCodeResult | null> {
    const { store } = this.opts;
    const t = now.getTime();

    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    if ((await store.countOtpRequests('all', dayStart)) >= this.opts.dailyCap) {
      this.metric('OtpDailyCapReached', 1);
      const nextDay = dayStart.getTime() + 24 * 60 * 60 * 1000;
      return { ok: false, error: 'RATE_LIMITED', reason: 'DAILY_LIMIT', retryAfterSeconds: Math.ceil((nextDay - t) / 1000) };
    }

    const numberLimit = await this.numberLimit(phoneHmac, now, isTestNumber, { installIdHmac, ipHmac });
    if (numberLimit) return { ok: false, error: 'RATE_LIMITED', ...numberLimit };

    const wait = Math.max(
      await this.hourlyWait({ installIdHmac }, L.maxCodesPerInstallPerHour, now),
      await this.hourlyWait({ ipHmac }, L.maxCodesPerIpPerHour, now),
    );
    if (wait > 0) return { ok: false, error: 'RATE_LIMITED', reason: 'TOO_MANY_CODES', retryAfterSeconds: wait };

    if (channel === 'SMS') return this.smsLimit(phoneHmac, installIdHmac, ipHmac, now);
    return null;
  }

  /** The stricter SMS-only limits (on top of the cross-channel ones already checked). */
  private async smsLimit(phoneHmac: string, installIdHmac: string, ipHmac: string, now: Date): Promise<RequestCodeResult | null> {
    const { store } = this.opts;
    const t = now.getTime();
    const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
    const limited = (retryAfterSeconds: number): RequestCodeResult => ({ ok: false, error: 'RATE_LIMITED', reason: 'TOO_MANY_SMS', retryAfterSeconds });

    const day = await store.otpRequestTimes(phoneHmac, new Date(t - L.numberDayWindowSeconds * 1000 + 1), 'SMS');
    const windowStart = t - L.numberWindowSeconds * 1000 + 1;
    const recent = day.filter((d) => d.getTime() >= windowStart);
    if (recent.length >= L.maxSmsPerNumber) {
      return limited(secs(recent[recent.length - L.maxSmsPerNumber]!.getTime() + L.numberWindowSeconds * 1000 - t));
    }
    if (day.length >= L.maxSmsPerNumberPerDay) {
      return limited(secs(day[day.length - L.maxSmsPerNumberPerDay]!.getTime() + L.numberDayWindowSeconds * 1000 - t));
    }
    const wait = Math.max(
      await this.hourlyWait({ installIdHmac }, L.maxSmsPerInstallPerHour, now, 'SMS'),
      await this.hourlyWait({ ipHmac }, L.maxSmsPerIpPerHour, now, 'SMS'),
    );
    return wait > 0 ? limited(wait) : null;
  }

  /** T1-06: 0 when under the hourly cap, else the real seconds until the oldest counted code is an hour old. */
  private async hourlyWait(by: { installIdHmac: string } | { ipHmac: string }, max: number, now: Date, channel?: OtpChannel): Promise<number> {
    // Windows exclude their far edge: a request exactly a window old no longer counts.
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000 + 1);
    const count = await this.opts.store.countOtpRequests(by, hourAgo, channel);
    if (count < max) return 0;
    const freeing = await this.opts.store.nthOtpRequestTime(by, hourAgo, count - max, channel);
    return Math.max(1, Math.ceil(((freeing?.getTime() ?? now.getTime()) + 60 * 60 * 1000 - now.getTime()) / 1000));
  }

  /**
   * The per-number limits, keyed by the number's hash only, so rotating installs and IPs doesn't
   * help: a 30 s gap, 4 codes in 10 minutes, 10 in 24 hours, and a 24-hour lock after 2 locked codes.
   * Windows exclude their far edge: a request exactly a window old no longer counts.
   */
  private async numberLimit(
    phoneHmac: string,
    now: Date,
    isTestNumber = false,
    asker?: { installIdHmac: string; ipHmac: string },
  ): Promise<{ reason: 'RESEND_TOO_SOON' | 'TOO_MANY_CODES' | 'NUMBER_LOCKED'; retryAfterSeconds: number } | null> {
    const { store } = this.opts;
    const t = now.getTime();
    const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
    const daySince = new Date(t - L.numberDayWindowSeconds * 1000 + 1);

    // Dev test numbers (fixed code, nothing sent) skip the 10-minute and 24-hour code caps and the
    // locked-codes lock, so testing the app can't lock them out. The resend gap still applies.
    // M1: a locked code is only a mark against whoever asked for it. A stranger who burns the victim's codes locks
    // their own install and IP out of that number for a day, not the owner. Locked codes from several different IPs in an
    // hour (a guessing attack spread out) lock the number for everyone, for an hour.
    const locked = isTestNumber ? [] : await store.lockedOtpRequests(phoneHmac, daySince);
    const mine = asker ? locked.filter((r) => r.installIdHmac === asker.installIdHmac || r.ipHmac === asker.ipHmac) : [];
    if (mine.length >= L.maxLockedCodesPerNumberPerDay) {
      const latest = mine[mine.length - 1]!.createdAt.getTime();
      return { reason: 'NUMBER_LOCKED', retryAfterSeconds: secs(latest + L.numberDayWindowSeconds * 1000 - t) };
    }
    const lastHour = locked.filter((r) => r.createdAt.getTime() > t - L.numberWideLockSeconds * 1000);
    if (new Set(lastHour.map((r) => r.ipHmac)).size >= L.maxLockedIpsPerNumberPerHour) {
      const latest = lastHour[lastHour.length - 1]!.createdAt.getTime();
      return { reason: 'NUMBER_LOCKED', retryAfterSeconds: secs(latest + L.numberWideLockSeconds * 1000 - t) };
    }

    const day = await store.otpRequestTimes(phoneHmac, daySince);
    const last = day[day.length - 1];
    if (last && t - last.getTime() < L.resendAfterSeconds * 1000) {
      return { reason: 'RESEND_TOO_SOON', retryAfterSeconds: secs(last.getTime() + L.resendAfterSeconds * 1000 - t) };
    }
    if (isTestNumber) return null;
    const windowStart = t - L.numberWindowSeconds * 1000 + 1;
    const recent = day.filter((d) => d.getTime() >= windowStart);
    if (recent.length >= L.maxCodesPerNumber) {
      const freesAt = recent[recent.length - L.maxCodesPerNumber]!.getTime() + L.numberWindowSeconds * 1000;
      return { reason: 'TOO_MANY_CODES', retryAfterSeconds: secs(freesAt - t) };
    }
    // T2-05: a stranger who asks for the owner's codes from other installs and IPs must not use up the owner's day. The cap of 10
    // counts the asker's own requests and the codes that were used; an overall ceiling still counts every code.
    const dayRows = await store.otpRequestsForNumber(phoneHmac, daySince);
    const attributed = asker ? dayRows.filter((r) => r.consumedAt !== null || r.installIdHmac === asker.installIdHmac || r.ipHmac === asker.ipHmac) : dayRows;
    if (attributed.length >= L.maxCodesPerNumberPerDay) {
      const freesAt = attributed[attributed.length - L.maxCodesPerNumberPerDay]!.createdAt.getTime() + L.numberDayWindowSeconds * 1000;
      return { reason: 'TOO_MANY_CODES', retryAfterSeconds: secs(freesAt - t) };
    }
    if (dayRows.length >= L.maxCodesPerNumberPerDayAbsolute) {
      const freesAt = dayRows[dayRows.length - L.maxCodesPerNumberPerDayAbsolute]!.createdAt.getTime() + L.numberDayWindowSeconds * 1000;
      return { reason: 'TOO_MANY_CODES', retryAfterSeconds: secs(freesAt - t) };
    }
    return null;
  }

  /** Seconds until this number may ask for a new code (0 when it can now). */
  private async secondsUntilNextCode(phoneHmac: string, now: Date, phoneE164: string, asker?: { installIdHmac: string; ipHmac: string }): Promise<number> {
    return (await this.numberLimit(phoneHmac, now, this.isFixedCodeNumber(phoneE164), asker))?.retryAfterSeconds ?? 0;
  }

  /** Deletes code requests (and the numbers in them) older than a day. Run hourly by the API. */
  async purgeExpired(): Promise<void> {
    const now = this.now().getTime();
    await this.opts.store.purgeOtpRequestsBefore(new Date(now - L.requestRetentionSeconds * 1000));
    await this.opts.store.purgeRecoveryAttemptsBefore(new Date(now - L.recoveryAttemptWindowSeconds * 1000));
    await this.opts.store.purgeProofsBefore(new Date(now - L.requestRetentionSeconds * 1000));
  }

  // -------------------------------------------------------------------------
  // GET /auth/otp/request/:requestId and the delivery webhook
  // -------------------------------------------------------------------------

  async deliveryStatus(requestId: string): Promise<{ delivery: OtpDelivery; channel: OtpChannel; smsAvailable: boolean } | null> {
    const row = await this.opts.store.getOtpRequest(requestId);
    if (!row) return null;
    return {
      delivery: row.delivery,
      channel: row.channel,
      smsAvailable: await this.smsAvailableFor(countryOf(row.phoneE164), this.now()),
    };
  }

  async recordDelivery(providerMessageId: string, delivery: OtpDelivery): Promise<void> {
    await this.opts.store.setDeliveryByProviderId(providerMessageId, delivery);
  }

  // -------------------------------------------------------------------------
  // POST /auth/otp/verify
  // -------------------------------------------------------------------------

  async verifyCode(input: { requestId: string; code: string; device: DeviceInfo }): Promise<VerifyCodeResult> {
    const out = await this.verifyCodeInner(input);
    // Phase 12: tell the app a turning-18 handover is waiting for this number (the claim itself is POST /auth/claim).
    if (out.ok && out.result.status === 'SIGNED_IN' && this.opts.family) {
      try {
        const row = await this.opts.store.getOtpRequest(input.requestId);
        const user = row ? await this.opts.store.findUserByPhone(row.phoneE164) : null;
        if (user && (await this.claimWaiting(user))) return { ok: true, result: { ...out.result, claimAvailable: true } };
      } catch {
        console.error(JSON.stringify({ level: 'warn', event: 'claim_available_failed' }));
      }
    }
    return out;
  }

  /** Is a turning-18 handover waiting for this account's number? Best effort: a failure reads as no. */
  private async claimWaiting(user: PhoneUserRow): Promise<boolean> {
    try {
      return (await this.opts.family?.claimAvailable(user)) ?? false;
    } catch {
      console.error(JSON.stringify({ level: 'warn', event: 'claim_available_failed' }));
      return false;
    }
  }

  private async verifyCodeInner(input: { requestId: string; code: string; device: DeviceInfo }): Promise<VerifyCodeResult> {
    const { store } = this.opts;
    const now = this.now();
    const row = await store.getOtpRequest(input.requestId);
    // A phone-change code never signs anyone in.
    if (!row || row.purpose !== 'SIGN_IN' || row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, error: 'CODE_EXPIRED' };
    }
    const locked = async (): Promise<VerifyCodeResult> => ({
      ok: false,
      error: 'LOCKED',
      retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }),
    });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();

    // Reserve the try first, then compare: parallel requests can't get more than the limit.
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode
        ? locked()
        : { ok: false, error: 'CODE_EXPIRED' };
    }

    // In the review window the reviewer's number answers to the fixed code only (checked again here, so a closed window
    // ends it at once), and only for the account that sign-in itself made: never an account that existed before.
    const isReviewer = this.isReviewerNumber(row.phoneE164);
    let right: boolean;
    if (isReviewer) {
      const existing = await store.findUserByPhone(row.phoneE164);
      right =
        this.hasher.matches('reviewer_code', input.code, this.opts.reviewer!.codeHash) &&
        (!existing || (await store.hasAudit(existing.id, REVIEWER_ACCOUNT_CREATED)));
    } else {
      right = this.hasher.matches('code', input.code, row.codeHmac);
    }
    if (!right) {
      if (attempts >= L.maxAttemptsPerCode) return locked();
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }

    if (!(await store.consumeOtpRequest(row.id, now))) return { ok: false, error: 'CODE_EXPIRED' };

    const installIdHmac = this.hasher.hash('install', input.device.installId);
    const { user, created } = await store.createPhoneUser(row.phoneE164, now);

    // Terms were accepted on S01, before the code was sent. Record each new version once.
    const terms = await store.latestConsent(user.id, 'TERMS');
    if (row.termsVersion && (!terms || terms.version !== row.termsVersion)) await store.addConsent(user.id, 'TERMS', row.termsVersion, now);

    if (created) {
      await store.audit(user.id, 'USER_SIGNED_UP', 'USER', user.id);
      // Marks the account for good: it takes part in no family link, and only it may be signed in by the reviewer's code.
      if (isReviewer) await store.audit(user.id, REVIEWER_ACCOUNT_CREATED, 'USER', user.id);
      // Phase 12: invites waiting for this number become pending requests. Never stops a sign-up.
      try {
        await this.opts.family?.onNewUser(user);
      } catch {
        console.error(JSON.stringify({ level: 'warn', event: 'family_invite_match_failed' }));
      }
      if (isReviewer) await store.audit(user.id, 'REVIEWER_SIGN_IN', 'USER', user.id);
      return { ok: true, result: await this.signIn(user, installIdHmac, input.device, { isNewUser: true, now }) };
    }

    if (isReviewer) await store.audit(user.id, 'REVIEWER_SIGN_IN', 'USER', user.id);

    // A deactivated or pending-deletion account has had every phone signed out. The phone it was on when that happened
    // still counts as known (it is the same phone); any other is new, and A03 applies (D4).
    const known =
      user.accountState === 'ACTIVE'
        ? await store.findActiveDevice(user.id, installIdHmac)
        : await this.knownDeviceOfInactive(user, installIdHmac);
    if (known) {
      return { ok: true, result: await this.finishSignIn(user, installIdHmac, input.device, { now, device: known }) };
    }

    // The reviewer has one code and several phones: a recovery code set during a review must not lock the next one out.
    // This account was made by the reviewer's sign-in and holds synthetic data only.
    if (isReviewer) return { ok: true, result: await this.finishSignIn(user, installIdHmac, input.device, { now }) };

    // A new device for an existing account (P2).
    const inactive = this.isInactive(user, now);
    // T3-34: only a code the person confirmed saving is asked for. One that was shown and skipped counts as no code, or
    // they would be locked out by a code they never kept.
    if (recoveryCodeState(user) === 'set') {
      const token = randomToken();
      await store.createChallenge({
        userId: user.id,
        tokenHash: sha256Hex(token),
        installIdHmac,
        deviceName: input.device.name,
        devicePlatform: input.device.platform,
        deviceModel: cleanDeviceModel(input.device.model),
        expiresAt: new Date(now.getTime() + L.secondFactorTtlSeconds * 1000),
      });
      await store.audit(user.id, 'NEW_DEVICE_SECOND_FACTOR_REQUIRED', 'USER', user.id);
      return {
        ok: true,
        result: {
          status: 'SECOND_FACTOR_REQUIRED',
          secondFactorToken: token,
          methods: ['RECOVERY_CODE'],
          expiresInSeconds: L.secondFactorTtlSeconds,
          withoutCode: inactive ? 'RECORDS_HIDDEN' : 'CONTACT_SUPPORT',
        },
      };
    }
    if (inactive) {
      await store.audit(user.id, 'NEW_DEVICE_SUPPORT_HOLD', 'USER', user.id);
      return { ok: true, result: { status: 'SUPPORT_REQUIRED' } };
    }
    return { ok: true, result: await this.finishSignIn(user, installIdHmac, input.device, { now }) };
  }

  // -------------------------------------------------------------------------
  // Phase 12: consent codes. A code goes to the consenting person's OWN number and confirms one grant (or one child
  // creation): `subject_id` ties it, so it can't be replayed on another. Every sign-in limit applies (issueCode).
  // -------------------------------------------------------------------------

  async requestConsentCode(input: {
    userId: string;
    purpose: 'GRANT_CONSENT' | 'GUARDIAN_CONSENT';
    subjectId: string;
    installId: string;
    ip: string;
    channel?: OtpChannel;
  }): Promise<RequestCodeResult> {
    const user = await this.opts.store.getUser(input.userId);
    if (!user || user.accountState !== 'ACTIVE') return { ok: false, error: 'INVALID_PHONE' };
    return this.issueCode(user.phoneE164, countryOf(user.phoneE164) ?? 'IN', input, {
      purpose: input.purpose,
      termsVersion: null,
      userId: user.id,
      channel: input.channel ?? 'WHATSAPP',
      subjectId: input.subjectId,
    });
  }

  /**
   * Checks a consent code: the right account, the right purpose and the right subject (anything else is not found), three
   * tries, ten minutes. It does NOT use the code up: the caller consumes it (`consumeConsentCode`) inside the transaction
   * that records the consent, so the consent and the use of the code are one step and a code works once.
   */
  async checkConsentCode(input: { userId: string; purpose: 'GRANT_CONSENT' | 'GUARDIAN_CONSENT'; subjectId: string; requestId: string; code: string }): Promise<
    | { ok: true; requestId: string; verifiedAt: Date }
    | { ok: false; error: 'NOT_FOUND' | 'CODE_EXPIRED' }
    | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const row = await store.getOtpRequest(input.requestId);
    if (!row || row.purpose !== input.purpose || row.userId !== input.userId || row.subjectId !== input.subjectId) return { ok: false, error: 'NOT_FOUND' };
    if (row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()) return { ok: false, error: 'CODE_EXPIRED' };
    const locked = async () => ({ ok: false as const, error: 'LOCKED' as const, retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }) });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode ? locked() : { ok: false, error: 'CODE_EXPIRED' };
    }
    if (!this.hasher.matches('code', input.code, row.codeHmac)) {
      if (attempts >= L.maxAttemptsPerCode) return locked();
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }
    return { ok: true, requestId: row.id, verifiedAt: now };
  }

  // -------------------------------------------------------------------------
  // EG-11: web account deletion (Play requirement). A person with no app can start deletion from a page on the website:
  // number, code, then "delete". The number is never looked up before the code is right, so a known and an unknown
  // number get the same replies at every step. The token that comes out can only start deletion.
  // -------------------------------------------------------------------------

  async requestWebDeletionCode(input: { phone: unknown; installId: string; ip: string; channel?: OtpChannel }): Promise<RequestCodeResult> {
    const parsed = parsePhone(input.phone, this.allowedCountries);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return this.issueCode(parsed.phone.e164, parsed.phone.country, input, {
      purpose: 'WEB_DELETION',
      termsVersion: null,
      userId: null,
      channel: input.channel ?? 'WHATSAPP',
    });
  }

  /** Checks the code (three tries, ten minutes, as at sign-in), uses it up, and returns a ten-minute deletion-only token. */
  async verifyWebDeletionCode(input: { requestId: string; code: string }): Promise<
    | { ok: true; token: string; expiresInSeconds: number }
    | { ok: false; error: 'CODE_EXPIRED' }
    | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const row = await store.getOtpRequest(input.requestId);
    if (!row || row.purpose !== 'WEB_DELETION' || row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, error: 'CODE_EXPIRED' };
    }
    const locked = async () => ({
      ok: false as const,
      error: 'LOCKED' as const,
      retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }),
    });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode ? locked() : { ok: false, error: 'CODE_EXPIRED' };
    }
    if (!this.hasher.matches('code', input.code, row.codeHmac)) {
      if (attempts >= L.maxAttemptsPerCode) return locked();
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }
    if (!(await store.consumeOtpRequest(row.id, now))) return { ok: false, error: 'CODE_EXPIRED' };
    const token = jwt.sign({ typ: 'web-deletion', rid: row.id, exp: Math.floor(now.getTime() / 1000) + WEB_DELETION_TOKEN_TTL_SECONDS }, this.opts.jwtSecret, { algorithm: 'HS256' });
    return { ok: true, token, expiresInSeconds: WEB_DELETION_TOKEN_TTL_SECONDS };
  }

  /**
   * Starts deletion for the number the token was issued for: the same lifecycle (and 30-day wait) as the app. The reply is
   * the same whether or not an account exists, so the page can't be used to find out who has one.
   */
  async requestWebDeletion(token: string): Promise<{ ok: true; purgeAfter: Date } | { ok: false; error: 'TOKEN_EXPIRED' }> {
    let decoded: { typ?: string; rid?: string };
    try {
      decoded = jwt.verify(token, this.opts.jwtSecret, { algorithms: ['HS256'], clockTimestamp: Math.floor(this.now().getTime() / 1000) }) as typeof decoded;
    } catch {
      return { ok: false, error: 'TOKEN_EXPIRED' };
    }
    if (decoded.typ !== 'web-deletion' || !decoded.rid) return { ok: false, error: 'TOKEN_EXPIRED' };
    const { store } = this.opts;
    const row = await store.getOtpRequest(decoded.rid);
    if (!row || row.purpose !== 'WEB_DELETION' || !row.consumedAt) return { ok: false, error: 'TOKEN_EXPIRED' };
    // T2-03: the token is single-use. Any later use is expired, whatever the account's state.
    if (!(await store.useWebDeletionToken(row.id, this.now()))) return { ok: false, error: 'TOKEN_EXPIRED' };
    const generic = new Date(this.now().getTime() + DELETION_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const user = await store.findUserByPhone(row.phoneE164);
    if (!user) return { ok: true, purgeAfter: generic };
    // A deactivated account is put up for deletion the same way (it used to answer "scheduled" and schedule nothing).
    const done = user.accountState === 'DEACTIVATED' ? await this.lifecycle.requestDeletionOfDeactivated(user.id) : await this.lifecycle.requestDeletion(user.id);
    if (done.ok) {
      await store.audit(user.id, 'ACCOUNT_DELETION_REQUESTED_WEB', 'USER', user.id);
      return { ok: true, purgeAfter: done.purgeAfter };
    }
    // Already waiting for deletion (or paused): the date it already has.
    return { ok: true, purgeAfter: user.purgeAfter ?? generic };
  }

  /** The keyed hash of a number, as stored in otp_requests, invites and claims. */
  phoneHash(phoneE164: string): string {
    return this.hasher.hash('phone', phoneE164);
  }

  /** Normalises a number the way sign-in does (India only for now). */
  parseNumber(phone: unknown): { ok: true; e164: string } | { ok: false; error: 'INVALID_PHONE' | 'UNSUPPORTED_COUNTRY' } {
    const parsed = parsePhone(phone, this.allowedCountries);
    return parsed.ok ? { ok: true, e164: parsed.phone.e164 } : { ok: false, error: parsed.error };
  }

  /** A fresh session after the turning-18 claim: the token's profile changed, so the old one stops working. */
  async sessionAfterClaim(userId: string, deviceId: string): Promise<SessionTokens | null> {
    const user = await this.opts.store.getUser(userId);
    if (!user || user.accountState !== 'ACTIVE') return null;
    return this.issueSession(user, deviceId, crypto.randomUUID(), this.now());
  }

  /** The phone an inactive account was on when it was deactivated or put up for deletion (signed out by that very change). */
  private async knownDeviceOfInactive(user: PhoneUserRow, installIdHmac: string): Promise<DeviceRow | null> {
    const since = user.deactivatedAt ?? user.deletionRequestedAt;
    return since ? this.opts.store.findDeviceRevokedSince(user.id, installIdHmac, since) : null;
  }

  /**
   * A right code on a phone the account may sign in on. An ACTIVE account gets its session; a deactivated or pending-
   * deletion one gets the action token instead and no session (D4: coming back is never silent).
   */
  private async finishSignIn(
    user: PhoneUserRow,
    installIdHmac: string,
    device: DeviceInfo,
    ctx: { now: Date; device?: DeviceRow },
  ): Promise<SignInResult> {
    if (user.accountState !== 'ACTIVE') {
      return this.actionRequired(user, installIdHmac, { name: device.name, platform: device.platform, model: device.model }, ctx.now, { method: 'SIGN_IN_CODE' });
    }
    return this.signIn(user, installIdHmac, device, { isNewUser: false, now: ctx.now, ...(ctx.device ? { device: ctx.device } : {}) });
  }

  private async actionRequired(
    user: PhoneUserRow,
    installIdHmac: string,
    device: { name: string; platform: string; model?: string | null },
    now: Date,
    how: { method: ProofMethod; recoveryHmac?: string | null },
  ): Promise<SignInResult> {
    const restore = user.accountState === 'PENDING_DELETION';
    const proof = await this.newProof(
      user.id,
      restore ? 'RESTORE' : 'REACTIVATE',
      how.method,
      { recoveryHmac: how.recoveryHmac ?? undefined, device: { installIdHmac, name: device.name, platform: device.platform, model: cleanDeviceModel(device.model) } },
      now,
    );
    return {
      status: restore ? 'RESTORE_REQUIRED' : 'REACTIVATE_REQUIRED',
      actionToken: proof.proofToken,
      expiresInSeconds: proof.expiresInSeconds,
      ...(restore && user.purgeAfter ? { purgeAfter: user.purgeAfter } : {}),
    };
  }

  private isInactive(user: PhoneUserRow, now: Date): boolean {
    const lastUse = (user.lastActiveAt ?? user.createdAt).getTime();
    return now.getTime() - lastUse >= L.inactiveDaysBeforeSupportHold * 24 * 60 * 60 * 1000;
  }

  // -------------------------------------------------------------------------
  // POST /auth/second-factor
  // -------------------------------------------------------------------------

  async completeSecondFactor(input: { secondFactorToken: string; recoveryCode: string }): Promise<SecondFactorResult> {
    const { store } = this.opts;
    const now = this.now();
    const challenge = await store.findChallenge(sha256Hex(input.secondFactorToken));
    if (!challenge || challenge.consumedAt || challenge.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, error: 'CHALLENGE_EXPIRED' };
    }
    if (challenge.attempts >= L.maxSecondFactorAttempts) return { ok: false, error: 'LOCKED' };

    const user = await store.getUser(challenge.userId);
    if (!user) return { ok: false, error: 'CHALLENGE_EXPIRED' };

    // Reserve the try first, then compare (as for codes).
    const attempts = await store.reserveChallengeAttempt(challenge.id, now);
    if (attempts === null) {
      const fresh = await store.findChallenge(challenge.tokenHash);
      return fresh && !fresh.consumedAt && fresh.attempts >= L.maxSecondFactorAttempts
        ? { ok: false, error: 'LOCKED' }
        : { ok: false, error: 'CHALLENGE_EXPIRED' };
    }

    // The account's own recovery-code counter is shared by every way of using the code, so new challenges
    // can't be used to start the five tries again.
    const tries = await this.reserveRecoveryTries([this.userTryKey(user.id)], now);
    if (!tries.ok) {
      await store.audit(user.id, 'RECOVERY_CODE_LOCKED', 'USER', user.id);
      return { ok: false, error: 'LOCKED', retryAfterSeconds: tries.retryAfterSeconds };
    }

    const normalized = normalizeRecoveryCode(input.recoveryCode);
    const matches = Boolean(normalized && user.recoveryCodeHmac && this.hasher.matches('recovery', normalized, user.recoveryCodeHmac));
    if (!matches) {
      if (attempts >= L.maxSecondFactorAttempts || tries.attempts >= L.maxRecoveryAttempts) {
        await store.audit(user.id, 'SECOND_FACTOR_LOCKED', 'USER', user.id);
        return { ok: false, error: 'LOCKED' };
      }
      return {
        ok: false,
        error: 'WRONG_RECOVERY_CODE',
        attemptsLeft: Math.min(L.maxSecondFactorAttempts - attempts, L.maxRecoveryAttempts - tries.attempts),
      };
    }

    if (!(await store.consumeChallenge(challenge.id, now))) return { ok: false, error: 'CHALLENGE_EXPIRED' };
    if (user.accountState !== 'ACTIVE') {
      // D4: the code was right, but the account is not active. The recovery code is used up only if the person really
      // comes back (Reactivate or Restore), so Keep Deletion and Delete Instead cost them nothing.
      await this.clearRecoveryTries([this.userTryKey(user.id)]);
      const result = await this.actionRequired(
        user,
        challenge.installIdHmac,
        { name: challenge.deviceName, platform: challenge.devicePlatform, model: challenge.deviceModel },
        now,
        { method: 'RECOVERY_CODE', recoveryHmac: user.recoveryCodeHmac },
      );
      return { ok: true, result };
    }
    // A recovery code works once; the app asks the patient to make a new one (A02).
    if (!(await store.consumeRecoveryCode(user.id, user.recoveryCodeHmac!, now))) return { ok: false, error: 'CHALLENGE_EXPIRED' };
    await this.clearRecoveryTries([this.userTryKey(user.id)]);
    await store.audit(user.id, 'RECOVERY_CODE_USED', 'USER', user.id);
    await this.emit({ type: 'recovery_code_used', userId: user.id, patientProfileId: user.patientProfileId, at: now });

    const result = await this.signIn(
      user,
      challenge.installIdHmac,
      { installId: '', name: challenge.deviceName, platform: challenge.devicePlatform as DevicePlatform, model: challenge.deviceModel },
      { isNewUser: false, now },
    );
    return { ok: true, result: { ...result, recoveryCodeUsed: true } as SignInResult };
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  private async signIn(
    user: PhoneUserRow,
    installIdHmac: string,
    device: DeviceInfo,
    ctx: { isNewUser: boolean; now: Date; device?: DeviceRow },
  ): Promise<SignInResult> {
    const { store } = this.opts;
    const model = cleanDeviceModel(device.model);
    const deviceRow =
      ctx.device ?? (await store.createDevice({ userId: user.id, installIdHmac, name: device.name, platform: device.platform, model }, ctx.now));
    if (ctx.device) {
      await store.touchDevice(deviceRow.id, ctx.now);
      if (model && model !== deviceRow.model) await store.setDeviceModel(deviceRow.id, model);
    }
    if (!ctx.device) await store.audit(user.id, 'DEVICE_ADDED', 'DEVICE', deviceRow.id);
    // A new phone for an existing account (not the first phone of a new account) is an Attention item and a generic push (D9, D10).
    if (!ctx.device && !ctx.isNewUser) await this.emit({ type: 'new_phone', userId: user.id, patientProfileId: user.patientProfileId, deviceId: deviceRow.id });
    await store.touchUser(user.id, ctx.now);
    await store.audit(user.id, 'LOGIN', 'USER', user.id);

    const session = await this.issueSession(user, deviceRow.id, crypto.randomUUID(), ctx.now);
    return { status: 'SIGNED_IN', isNewUser: ctx.isNewUser, profileComplete: user.profileCompletedAt !== null, session };
  }

  /**
   * `fam` names the refresh family, so logout and reuse detection end the access token too. `issuedAt` (whole seconds)
   * makes the token repeatable: a replayed refresh gets the same pair as the first reply (T3-08).
   */
  private signAccessToken(user: { id: string; patientProfileId: string }, deviceId: string, familyId: string, issuedAt?: number): string {
    return jwt.sign(
      { typ: 'phone', userId: user.id, patientProfileId: user.patientProfileId, did: deviceId, fam: familyId, ...(issuedAt === undefined ? {} : { iat: issuedAt }) },
      this.opts.jwtSecret,
      { algorithm: 'HS256', expiresIn: L.accessTokenTtlSeconds },
    );
  }

  /**
   * T3-08: the refresh token that replaces `previous`. It is derived, not random, so the server can give it again within
   * the grace window without ever storing a raw token. Without the server secret it cannot be worked out.
   */
  private nextRefreshToken(previous: string): string {
    return crypto.createHmac('sha256', this.opts.jwtSecret).update(`refresh-successor:${previous}`).digest('base64url');
  }

  /** The pair for a rotation made at `rotatedAt`. */
  private rotatedSession(user: { id: string; patientProfileId: string }, deviceId: string, familyId: string, refreshToken: string, rotatedAt: Date): SessionTokens {
    const issuedAt = Math.floor(rotatedAt.getTime() / 1000);
    return {
      accessToken: this.signAccessToken(user, deviceId, familyId, issuedAt),
      refreshToken,
      expiresAt: (issuedAt + L.accessTokenTtlSeconds) * 1000,
      deviceId,
    };
  }

  private async issueSession(user: { id: string; patientProfileId: string }, deviceId: string, familyId: string, now: Date): Promise<SessionTokens> {
    const accessToken = this.signAccessToken(user, deviceId, familyId);
    const refreshToken = randomToken();
    await this.opts.store.createRefreshToken({
      userId: user.id,
      deviceId,
      familyId,
      tokenHash: sha256Hex(refreshToken),
      expiresAt: new Date(now.getTime() + L.refreshTokenTtlSeconds * 1000),
    });
    return { accessToken, refreshToken, expiresAt: now.getTime() + L.accessTokenTtlSeconds * 1000, deviceId };
  }

  /**
   * Rotates a phone-session refresh token. Returns null when the token isn't a phone session (the
   * email adapter handles it). A token that was already rotated revokes its whole family, except in the
   * short grace window of T3-08: while its replacement is unused, it gets that same replacement again
   * (a lost reply, or the same refresh sent twice).
   */
  async refresh(
    refreshToken: string,
  ): Promise<{ ok: true; session: SessionTokens & { userId: string; patientProfileId: string } } | { ok: false } | null> {
    if (!refreshToken) return null;
    const { store } = this.opts;
    const now = this.now();
    const tokenHash = sha256Hex(refreshToken);
    let record = await store.findRefreshToken(tokenHash);
    if (!record || !record.deviceId) return null;
    const next = this.nextRefreshToken(refreshToken);

    if (!record.revokedAt) {
      if (record.expiresAt.getTime() <= now.getTime()) return { ok: false };
      const owner = await this.sessionOwner(record.userId, record.deviceId);
      if (!owner) {
        await store.revokeFamily(record.familyId, now);
        return { ok: false };
      }
      const rotated = await store.rotateRefreshToken(record.id, now, {
        userId: record.userId,
        deviceId: record.deviceId,
        familyId: record.familyId,
        tokenHash: sha256Hex(next),
        expiresAt: new Date(now.getTime() + L.refreshTokenTtlSeconds * 1000),
      });
      if (rotated) {
        await store.touchDevice(owner.deviceId, now);
        await store.touchUser(owner.user.id, now);
        const session = this.rotatedSession(owner.user, owner.deviceId, record.familyId, next, now);
        return { ok: true, session: { ...session, userId: owner.user.id, patientProfileId: owner.user.patientProfileId } };
      }
      // Another request rotated it first: from here it is a replay.
      record = await store.findRefreshToken(tokenHash);
      if (!record?.revokedAt || !record.deviceId) return { ok: false };
    }

    const rotatedAt = record.revokedAt!;
    if (now.getTime() - rotatedAt.getTime() <= L.refreshReplayGraceSeconds * 1000) {
      // Only the direct, still unused replacement counts. A revoked one (used, logged out, device removed) does not.
      const successor = await store.findRefreshToken(sha256Hex(next));
      if (successor && !successor.revokedAt && successor.familyId === record.familyId && successor.expiresAt.getTime() > now.getTime()) {
        const owner = await this.sessionOwner(record.userId, record.deviceId!);
        if (owner) {
          const session = this.rotatedSession(owner.user, owner.deviceId, record.familyId, next, rotatedAt);
          return { ok: true, session: { ...session, userId: owner.user.id, patientProfileId: owner.user.patientProfileId } };
        }
      }
    }
    await store.revokeFamily(record.familyId, now);
    await store.audit(record.userId, 'REFRESH_TOKEN_REUSE_DETECTED', 'USER', record.userId);
    return { ok: false };
  }

  /** The account and phone behind a session, or null when either may no longer refresh. */
  private async sessionOwner(userId: string, deviceId: string) {
    const [user, device] = await Promise.all([this.opts.store.getUser(userId), this.opts.store.getDevice(deviceId)]);
    if (!user || !device || device.revokedAt || device.userId !== user.id || user.accountState !== 'ACTIVE') return null;
    return { user, deviceId: device.id };
  }

  /** True when the token was a phone session and is now revoked. */
  async signOut(refreshToken: string): Promise<boolean> {
    if (!refreshToken) return false;
    const record = await this.opts.store.findRefreshToken(sha256Hex(refreshToken));
    if (!record || !record.deviceId) return false;
    await this.opts.store.revokeFamily(record.familyId, this.now());
    return true;
  }

  /**
   * Checks a phone-session access token. Returns null for tokens that aren't phone sessions (left to
   * the other verifier); throws for a phone token that is invalid, expired or from a revoked device.
   */
  async verifyAccessToken(token: string): Promise<VerifiedPhoneToken | null> {
    let decoded: { typ?: string; userId?: string; patientProfileId?: string; did?: string; fam?: string };
    try {
      decoded = jwt.verify(token, this.opts.jwtSecret, { algorithms: ['HS256'] }) as typeof decoded;
    } catch (err) {
      // An expired phone token must not fall through to another verifier.
      if (err instanceof jwt.TokenExpiredError) {
        const peek = jwt.decode(token) as { typ?: string } | null;
        if (peek?.typ === 'phone') throw new Error('Invalid or expired session token');
      }
      return null;
    }
    if (decoded.typ !== 'phone') return null;
    if (!decoded.userId || !decoded.patientProfileId || !decoded.did) throw new Error('Invalid or expired session token');

    const { userId, did, fam } = decoded;
    // Read fresh on every request (revocation takes effect at once), in one transaction.
    const [user, device, healthConsent, familyLive] = await this.together(() => Promise.all([
      this.opts.store.getUser(userId),
      this.opts.store.getDevice(did),
      this.opts.store.latestConsent(userId, 'HEALTH_DATA'),
      // Tokens issued before `fam` existed live out their 15 minutes.
      fam ? this.opts.store.hasLiveRefreshToken(fam) : Promise.resolve(true),
    ]));
    // D1: a still-valid token of a deactivated or pending-deletion account is answered ACCOUNT_INACTIVE (the change
    // itself signed every phone out, so this is checked before the device is).
    if (user && user.patientProfileId === decoded.patientProfileId && user.accountState !== 'ACTIVE' && device?.userId === user.id) {
      return { userId: user.id, patientProfileId: user.patientProfileId, deviceId: device.id, profileComplete: user.profileCompletedAt !== null, accountState: user.accountState };
    }
    if (!user || !device || device.revokedAt || device.userId !== user.id || user.patientProfileId !== decoded.patientProfileId || !familyLive) {
      throw new Error('Invalid or expired session token');
    }
    return {
      userId: user.id,
      patientProfileId: user.patientProfileId,
      deviceId: device.id,
      profileComplete: user.profileCompletedAt !== null,
      accountState: user.accountState,
      // T5-02: the latest health-data answer is a withdrawal (the person came back without agreeing again).
      healthConsentWithdrawn: healthConsent?.action === 'WITHDRAWN',
    };
  }

  // -------------------------------------------------------------------------
  // Recovery-code tries (P01, P02, new-device sign-in) and proofs
  // -------------------------------------------------------------------------

  /** The account's counter, shared by every way of trying its recovery code. */
  private userTryKey(userId: string): { key: string; max: number; lock: number } {
    return { key: this.hasher.hash('recovery_limit', `user:${userId}`), max: L.maxRecoveryAttempts, lock: L.recoveryLockSeconds };
  }

  private wideTryKeys(installId: string | undefined, ip: string): Array<{ key: string; max: number; lock: number }> {
    const keys: Array<{ key: string; max: number; lock: number }> = [{ key: this.hasher.hash('recovery_limit', `ip:${ip}`), max: L.maxRecoveryAttemptsPerIp, lock: L.recoveryWideLockSeconds }];
    if (installId) {
      keys.push({ key: this.hasher.hash('recovery_limit', `install:${installId}`), max: L.maxRecoveryAttemptsPerInstall, lock: L.recoveryWideLockSeconds });
    }
    return keys;
  }

  /**
   * Reserves one try on every counter before the code is compared. The first key's count is reported (the
   * most specific one); any locked key stops the try. Counters are keyed hashes, so unknown numbers and known
   * ones are counted alike and nothing readable is stored.
   */
  private async reserveRecoveryTries(
    keys: Array<{ key: string; max: number; lock: number }>,
    now: Date,
  ): Promise<{ ok: true; attempts: number } | { ok: false; retryAfterSeconds: number }> {
    let first = 0;
    let blocked: number | null = null;
    for (const [i, k] of keys.entries()) {
      const r = await this.opts.store.reserveRecoveryAttempt(k.key, now, k.max, k.lock, L.recoveryAttemptWindowSeconds);
      if (!r.ok) blocked = Math.max(blocked ?? 0, r.retryAfterSeconds);
      else if (i === 0) first = r.attempts;
    }
    return blocked !== null ? { ok: false, retryAfterSeconds: blocked } : { ok: true, attempts: first };
  }

  private async clearRecoveryTries(keys: Array<{ key: string }>): Promise<void> {
    for (const k of keys) await this.opts.store.clearRecoveryAttempts(k.key);
  }

  private async newProof(
    userId: string,
    kind: ProofKind,
    method: ProofMethod,
    extra: { deviceId?: string; recoveryHmac?: string; device?: { installIdHmac: string; name: string; platform: string; model: string | null } },
    now: Date,
  ): Promise<{ proofToken: string; expiresInSeconds: number }> {
    const token = randomToken();
    await this.opts.store.createProof(
      {
        userId,
        kind,
        method,
        tokenHash: sha256Hex(token),
        deviceId: extra.deviceId ?? null,
        recoveryHmac: extra.recoveryHmac ?? null,
        installIdHmac: extra.device?.installIdHmac ?? null,
        deviceName: extra.device?.name ?? null,
        devicePlatform: extra.device?.platform ?? null,
        deviceModel: extra.device?.model ?? null,
        expiresAt: new Date(now.getTime() + L.proofTtlSeconds * 1000),
      },
      now,
    );
    return { proofToken: token, expiresInSeconds: L.proofTtlSeconds };
  }

  /**
   * A proof for a signed-in phone. Someone else's, another phone's and an unknown one are all "not found"
   * (rule 4); this phone's own, used or past its time, is "expired".
   */
  private async ownProof(proofToken: string, userId: string, deviceId: string, now: Date): Promise<{ ok: true; proof: ProofRow } | { ok: false; error: 'PROOF_EXPIRED' | 'PROOF_NOT_FOUND' }> {
    const proof = await this.opts.store.findProof(sha256Hex(proofToken));
    if (!proof || proof.kind !== 'PHONE_CHANGE' || proof.userId !== userId || proof.deviceId !== deviceId) return { ok: false, error: 'PROOF_NOT_FOUND' };
    if (proof.consumedAt || proof.expiresAt.getTime() <= now.getTime()) return { ok: false, error: 'PROOF_EXPIRED' };
    return { ok: true, proof };
  }

  // -------------------------------------------------------------------------
  // Change of phone number (Phase 6 task 7, decision R3; P01 in Plan v2 T4)
  // -------------------------------------------------------------------------

  /**
   * P01 step 1: a code to the account's CURRENT number, for the signed-in account only. Same limits as every
   * code, keyed on that number.
   */
  async requestCurrentNumberCode(input: { userId: string; installId: string; ip: string; channel?: OtpChannel }): Promise<RequestCodeResult> {
    const user = await this.opts.store.getUser(input.userId);
    if (!user) return { ok: false, error: 'INVALID_PHONE' };
    const result = await this.issueCode(user.phoneE164, countryOf(user.phoneE164) ?? 'IN', input, {
      purpose: 'CURRENT_NUMBER',
      termsVersion: null,
      userId: user.id,
      channel: input.channel ?? 'WHATSAPP',
    });
    if (result.ok) await this.opts.store.audit(user.id, 'PHONE_CHANGE_CURRENT_CODE_REQUESTED', 'USER', user.id);
    return result;
  }

  /** P01 step 1, answered: three tries per code, and a right one gives the proof that opens the change. */
  async confirmCurrentNumberCode(input: { userId: string; deviceId: string; requestId: string; code: string }): Promise<
    | { ok: true; proofToken: string; expiresInSeconds: number }
    | { ok: false; error: 'NOT_FOUND' | 'CODE_EXPIRED' }
    | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const row = await store.getOtpRequest(input.requestId);
    // Nobody else's request, and no other kind of code, is visible here (rule 4).
    if (!row || row.purpose !== 'CURRENT_NUMBER' || row.userId !== input.userId) return { ok: false, error: 'NOT_FOUND' };
    if (row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()) return { ok: false, error: 'CODE_EXPIRED' };
    const locked = async () => ({ ok: false as const, error: 'LOCKED' as const, retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }) });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode ? locked() : { ok: false, error: 'CODE_EXPIRED' };
    }
    if (!this.hasher.matches('code', input.code, row.codeHmac)) {
      if (attempts >= L.maxAttemptsPerCode) {
        await store.audit(input.userId, 'PHONE_CHANGE_LOCKED', 'USER', input.userId);
        return locked();
      }
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }
    if (!(await store.consumeOtpRequest(row.id, now))) return { ok: false, error: 'CODE_EXPIRED' };
    await store.audit(input.userId, 'PHONE_CHANGE_PROVED_CURRENT_NUMBER', 'USER', input.userId);
    return { ok: true, ...(await this.newProof(input.userId, 'PHONE_CHANGE', 'CURRENT_NUMBER_CODE', { deviceId: input.deviceId }, now)) };
  }

  /**
   * P01 step 1, the other way: the recovery code instead of the current number. Five wrong tries lock the
   * account's recovery code for 30 minutes, however they are spread over sign-ins and phones.
   */
  async proveWithRecoveryCode(input: { userId: string; deviceId: string; recoveryCode: unknown; installId?: string; ip: string }): Promise<
    | { ok: true; proofToken: string; expiresInSeconds: number }
    | { ok: false; error: 'NO_RECOVERY_CODE' }
    | { ok: false; error: 'RECOVERY_CODE_TOO_NEW' }
    | { ok: false; error: 'WRONG_RECOVERY_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const user = await store.getUser(input.userId);
    if (!user?.recoveryCodeHmac) return { ok: false, error: 'NO_RECOVERY_CODE' };
    // H1: a code made in the last 24 hours is not proof of anything yet: someone holding a session could have just made it.
    if (user.recoveryCodeCreatedAt && now.getTime() - user.recoveryCodeCreatedAt.getTime() < L.recoveryCodeProofAfterSeconds * 1000) {
      return { ok: false, error: 'RECOVERY_CODE_TOO_NEW' };
    }
    const keys = [this.userTryKey(user.id), ...this.wideTryKeys(input.installId, input.ip)];
    const tries = await this.reserveRecoveryTries(keys, now);
    if (!tries.ok) {
      await store.audit(user.id, 'RECOVERY_CODE_LOCKED', 'USER', user.id);
      return { ok: false, error: 'LOCKED', retryAfterSeconds: tries.retryAfterSeconds };
    }
    const normalized = normalizeRecoveryCode(input.recoveryCode);
    if (!normalized || !this.hasher.matches('recovery', normalized, user.recoveryCodeHmac)) {
      if (tries.attempts >= L.maxRecoveryAttempts) {
        await store.audit(user.id, 'RECOVERY_CODE_LOCKED', 'USER', user.id);
        return { ok: false, error: 'LOCKED', retryAfterSeconds: L.recoveryLockSeconds };
      }
      return { ok: false, error: 'WRONG_RECOVERY_CODE', attemptsLeft: L.maxRecoveryAttempts - tries.attempts };
    }
    await this.clearRecoveryTries([keys[0]!]);
    await store.audit(user.id, 'PHONE_CHANGE_PROVED_RECOVERY_CODE', 'USER', user.id);
    return { ok: true, ...(await this.newProof(user.id, 'PHONE_CHANGE', 'RECOVERY_CODE', { deviceId: input.deviceId, recoveryHmac: user.recoveryCodeHmac }, now)) };
  }

  /**
   * P01 step 2: a code to the new number, only for a phone that holds a proof. Same limits as sign-in, keyed
   * on the new number. It doesn't say whether another account has the number: that only shows at confirm,
   * to someone who proved they hold it.
   */
  async requestPhoneChange(input: {
    userId: string;
    deviceId: string;
    proofToken: string;
    newPhone: unknown;
    installId: string;
    ip: string;
    channel?: OtpChannel;
  }): Promise<RequestCodeResult | { ok: false; error: 'SAME_NUMBER' }> {
    const proof = await this.ownProof(input.proofToken, input.userId, input.deviceId, this.now());
    if (!proof.ok) return proof;
    const parsed = parsePhone(input.newPhone, this.allowedCountries);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const user = await this.opts.store.getUser(input.userId);
    if (!user) return { ok: false, error: 'INVALID_PHONE' };
    if (user.phoneE164 === parsed.phone.e164) return { ok: false, error: 'SAME_NUMBER' };
    return this.issueCode(parsed.phone.e164, parsed.phone.country, input, {
      purpose: 'PHONE_CHANGE',
      termsVersion: null,
      userId: input.userId,
      channel: input.channel ?? 'WHATSAPP',
    });
  }

  /**
   * P01 step 3: moves the account to the new number with the code sent to it, on the strength of the proof
   * from step 1. Three tries per code. On success every other device is signed out, the proof is used up,
   * and, if the recovery code was the proof, it stops working and a new one (unconfirmed) is returned once.
   */
  async confirmPhoneChange(input: {
    userId: string;
    deviceId: string;
    proofToken: string;
    requestId: string;
    code: string;
  }): Promise<
    | { ok: true; phone: string; otherDevicesSignedOut: number; recoveryCode?: string }
    | { ok: false; error: 'NOT_FOUND' | 'CODE_EXPIRED' | 'PROOF_EXPIRED' | 'PROOF_NOT_FOUND' | 'PHONE_IN_USE' }
    | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const proof = await this.ownProof(input.proofToken, input.userId, input.deviceId, now);
    if (!proof.ok) return proof;
    const row = await store.getOtpRequest(input.requestId);
    // Someone else's change request, or any other kind of code, is not found (rule 4).
    if (!row || row.purpose !== 'PHONE_CHANGE' || row.userId !== input.userId) return { ok: false, error: 'NOT_FOUND' };
    if (row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()) return { ok: false, error: 'CODE_EXPIRED' };
    const locked = async () => ({ ok: false as const, error: 'LOCKED' as const, retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }) });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode ? locked() : { ok: false, error: 'CODE_EXPIRED' };
    }

    const user = await store.getUser(input.userId);
    if (!user) return { ok: false, error: 'CODE_EXPIRED' };
    if (!this.hasher.matches('code', input.code, row.codeHmac)) {
      if (attempts >= L.maxAttemptsPerCode) {
        await store.audit(user.id, 'PHONE_CHANGE_LOCKED', 'USER', user.id);
        return locked();
      }
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }

    if (!(await store.consumeOtpRequest(row.id, now))) return { ok: false, error: 'CODE_EXPIRED' };
    // The recovery code proved the change: it is used up with the move, and a new one comes back (A02, before Done).
    const usedRecovery = proof.proof.method === 'RECOVERY_CODE' && proof.proof.recoveryHmac !== null;
    const newCode = usedRecovery ? generateRecoveryCode() : null;
    // One transaction: the proof, the number, the other devices' sign-out, the recovery code and the audit rows (review M3).
    const changed = await store.changePhone(user.id, row.phoneE164, input.deviceId, now, {
      proofId: proof.proof.id,
      ...(usedRecovery ? { consumeRecoveryHmac: proof.proof.recoveryHmac!, newRecoveryHmac: this.hasher.hash('recovery', normalizeRecoveryCode(newCode)!) } : {}),
    });
    if (changed.status === 'taken') return { ok: false, error: 'PHONE_IN_USE' };
    if (changed.status === 'expired') return { ok: false, error: 'PROOF_EXPIRED' };
    const patientProfileId = user.patientProfileId;
    // The alert goes to the number the account just left (the person who owns it may not be the one who changed it).
    this.sendSecurityAlert(user.phoneE164);
    await this.emit({ type: 'phone_changed', userId: user.id, patientProfileId, at: now });
    if (usedRecovery) await this.emit({ type: 'recovery_code_used', userId: user.id, patientProfileId, at: now });
    await this.emit({ type: 'other_devices_revoked', userId: user.id, currentDeviceId: input.deviceId });
    return { ok: true, phone: row.phoneE164, otherDevicesSignedOut: changed.signedOut, ...(newCode ? { recoveryCode: newCode } : {}) };
  }

  // -------------------------------------------------------------------------
  // Recover an account on a new number (P02, Plan v2 T4)
  // -------------------------------------------------------------------------

  /**
   * R1: the OLD number and the recovery code. The account is found by the number, and the code must be that
   * account's: codes alone find nothing. A wrong code answers the same whether or not the number has an
   * account, with the same counting and the same work, and five wrong tries lock the number (and the account)
   * for 30 minutes. Per install and per IP limits sit on top.
   */
  async startRecovery(input: { oldPhone: unknown; recoveryCode: unknown; installId: string; ip: string }): Promise<
    | { ok: true; recoveryToken: string; expiresInSeconds: number }
    | { ok: false; error: 'INVALID_PHONE' }
    | { ok: false; error: 'RECOVERY_CODE_MISMATCH'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const parsed = parseAnyPhone(input.oldPhone);
    if (!parsed.ok) return parsed;
    const now = this.now();
    const e164 = parsed.phone.e164;
    const user = await store.findUserByPhone(e164);

    // The same four counters and the same work for a known and an unknown number.
    const phoneKey = { key: this.hasher.hash('recovery_limit', `phone:${e164}`), max: L.maxRecoveryAttempts, lock: L.recoveryLockSeconds };
    const subjectKey = user
      ? this.userTryKey(user.id)
      : { key: this.hasher.hash('recovery_limit', `nobody:${e164}`), max: L.maxRecoveryAttempts, lock: L.recoveryLockSeconds };
    const keys = [phoneKey, subjectKey, ...this.wideTryKeys(input.installId, input.ip)];
    const tries = await this.reserveRecoveryTries(keys, now);
    if (!tries.ok) {
      if (user) await store.audit(user.id, 'RECOVERY_CODE_LOCKED', 'USER', user.id);
      return { ok: false, error: 'LOCKED', retryAfterSeconds: tries.retryAfterSeconds };
    }

    const normalized = normalizeRecoveryCode(input.recoveryCode);
    const stored = user?.recoveryCodeHmac ?? this.hasher.hash('recovery', 'NO-ACCOUNT');
    const compared = this.hasher.matches('recovery', normalized ?? 'INVALID', stored);
    // T2-01: a code made in the last 24 hours is not yet a proof of anything (a session could have just made it), as for P01.
    // It answers like a wrong code, so a number's answer never says whether it has an account or how old its code is.
    const tooNew = !!user?.recoveryCodeCreatedAt && now.getTime() - user.recoveryCodeCreatedAt.getTime() < L.recoveryCodeProofAfterSeconds * 1000;
    if (!(compared && normalized && user?.recoveryCodeHmac) || tooNew) {
      if (tries.attempts >= L.maxRecoveryAttempts) {
        if (user) await store.audit(user.id, 'RECOVERY_CODE_LOCKED', 'USER', user.id);
        return { ok: false, error: 'LOCKED', retryAfterSeconds: L.recoveryLockSeconds };
      }
      return { ok: false, error: 'RECOVERY_CODE_MISMATCH', attemptsLeft: L.maxRecoveryAttempts - tries.attempts };
    }

    await this.clearRecoveryTries([phoneKey, subjectKey]);
    await store.audit(user.id, 'ACCOUNT_RECOVERY_STARTED', 'USER', user.id);
    const { proofToken, expiresInSeconds } = await this.newProof(user.id, 'RECOVERY', 'RECOVERY_CODE', { recoveryHmac: user.recoveryCodeHmac }, now);
    return { ok: true, recoveryToken: proofToken, expiresInSeconds };
  }

  private async recoveryProof(token: string, now: Date): Promise<ProofRow | null> {
    const proof = await this.opts.store.findProof(sha256Hex(token));
    if (!proof || proof.kind !== 'RECOVERY' || proof.consumedAt || proof.expiresAt.getTime() <= now.getTime()) return null;
    return proof;
  }

  /** R2: a code to the NEW number, for a holder of the recovery token (10 minutes, single use). */
  async requestRecoveryCode(input: {
    recoveryToken: string;
    newPhone: unknown;
    installId: string;
    ip: string;
    channel?: OtpChannel;
  }): Promise<RequestCodeResult | { ok: false; error: 'SAME_NUMBER' }> {
    const proof = await this.recoveryProof(input.recoveryToken, this.now());
    if (!proof) return { ok: false, error: 'PROOF_EXPIRED' };
    const parsed = parsePhone(input.newPhone, this.allowedCountries);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const user = await this.opts.store.getUser(proof.userId);
    if (!user) return { ok: false, error: 'PROOF_EXPIRED' };
    if (user.phoneE164 === parsed.phone.e164) return { ok: false, error: 'SAME_NUMBER' };
    return this.issueCode(parsed.phone.e164, parsed.phone.country, input, {
      purpose: 'RECOVERY',
      termsVersion: null,
      userId: proof.userId,
      channel: input.channel ?? 'WHATSAPP',
    });
  }

  /**
   * R3 and R5: the code from the new number, then the move, all or nothing: the account is on the new number,
   * every phone is signed out, the old recovery code is used up, a NEW one is made, and this phone signs in
   * with it. The new code is in this reply only; it is unconfirmed until the patient ticks "I've saved it".
   */
  async completeRecovery(input: { recoveryToken: string; requestId: string; code: string; device: DeviceInfo }): Promise<
    | {
        ok: true;
        phone: string;
        session: SessionTokens;
        recoveryCode: string;
        profileComplete: boolean;
        otherDevicesSignedOut: number;
      }
    | { ok: false; error: 'RECOVERY_EXPIRED' | 'CODE_EXPIRED' | 'PHONE_IN_USE' }
    | { ok: false; error: 'WRONG_CODE'; attemptsLeft: number }
    | { ok: false; error: 'LOCKED'; retryAfterSeconds: number }
  > {
    const { store } = this.opts;
    const now = this.now();
    const proof = await this.recoveryProof(input.recoveryToken, now);
    if (!proof || !proof.recoveryHmac) return { ok: false, error: 'RECOVERY_EXPIRED' };
    const row = await store.getOtpRequest(input.requestId);
    if (
      !row || row.purpose !== 'RECOVERY' || row.userId !== proof.userId ||
      row.consumedAt || row.cancelledAt || row.expiresAt.getTime() <= now.getTime()
    ) {
      return { ok: false, error: 'CODE_EXPIRED' };
    }
    const locked = async () => ({ ok: false as const, error: 'LOCKED' as const, retryAfterSeconds: await this.secondsUntilNextCode(row.phoneHmac, now, row.phoneE164, { installIdHmac: row.installIdHmac, ipHmac: row.ipHmac }) });
    if (row.attempts >= L.maxAttemptsPerCode) return locked();
    const attempts = await store.reserveAttempt(row.id, now);
    if (attempts === null) {
      const fresh = await store.getOtpRequest(row.id);
      return fresh && !fresh.consumedAt && !fresh.cancelledAt && fresh.attempts >= L.maxAttemptsPerCode ? locked() : { ok: false, error: 'CODE_EXPIRED' };
    }
    if (!this.hasher.matches('code', input.code, row.codeHmac)) {
      if (attempts >= L.maxAttemptsPerCode) return locked();
      return { ok: false, error: 'WRONG_CODE', attemptsLeft: L.maxAttemptsPerCode - attempts };
    }
    if (!(await store.consumeOtpRequest(row.id, now))) return { ok: false, error: 'CODE_EXPIRED' };

    const user = await store.getUser(proof.userId);
    if (!user) return { ok: false, error: 'RECOVERY_EXPIRED' };
    const recoveryCode = generateRecoveryCode();
    const refreshToken = randomToken();
    const familyId = crypto.randomUUID();
    const done = await store.recoverAccount({
      userId: user.id,
      proofId: proof.id,
      phoneE164: row.phoneE164,
      oldRecoveryHmac: proof.recoveryHmac,
      newRecoveryHmac: this.hasher.hash('recovery', normalizeRecoveryCode(recoveryCode)!),
      device: {
        installIdHmac: this.hasher.hash('install', input.device.installId),
        name: input.device.name,
        platform: input.device.platform,
        model: cleanDeviceModel(input.device.model),
      },
      refresh: { tokenHash: sha256Hex(refreshToken), familyId, expiresAt: new Date(now.getTime() + L.refreshTokenTtlSeconds * 1000) },
      now,
    });
    if (done.status === 'taken') return { ok: false, error: 'PHONE_IN_USE' };
    if (done.status === 'expired') return { ok: false, error: 'RECOVERY_EXPIRED' };
    const session: SessionTokens = {
      accessToken: this.signAccessToken(user, done.device.id, familyId),
      refreshToken,
      expiresAt: now.getTime() + L.accessTokenTtlSeconds * 1000,
      deviceId: done.device.id,
    };
    this.sendSecurityAlert(user.phoneE164);
    await this.emit({ type: 'phone_changed', userId: user.id, patientProfileId: user.patientProfileId, at: now });
    await this.emit({ type: 'recovery_code_used', userId: user.id, patientProfileId: user.patientProfileId, at: now });
    await this.emit({ type: 'other_devices_revoked', userId: user.id, currentDeviceId: done.device.id });
    return { ok: true, phone: row.phoneE164, session, recoveryCode, profileComplete: user.profileCompletedAt !== null, otherDevicesSignedOut: done.signedOut };
  }

  // -------------------------------------------------------------------------
  // Devices, recovery code, account (authenticated phone sessions)
  // -------------------------------------------------------------------------

  async listDevices(userId: string, currentDeviceId: string) {
    const devices = await this.opts.store.listActiveDevices(userId);
    return devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      model: d.model,
      createdAt: d.createdAt.toISOString(),
      lastSeenAt: d.lastSeenAt.toISOString(),
      current: d.id === currentDeviceId,
    }));
  }

  async revokeDevice(userId: string, deviceId: string): Promise<boolean> {
    const done = await this.opts.store.revokeDevice(userId, deviceId, this.now());
    if (done) {
      await this.opts.store.audit(userId, 'DEVICE_REVOKED', 'DEVICE', deviceId);
      await this.emit({ type: 'device_revoked', userId, deviceId });
    }
    return done;
  }

  /** PR-04 "Sign out all other phones": every other session of this account, never the caller's. */
  async revokeOtherDevices(userId: string, currentDeviceId: string): Promise<number> {
    const revoked = await this.opts.store.revokeOtherDevices(userId, currentDeviceId, this.now());
    await this.opts.store.audit(userId, 'DEVICES_REVOKED_OTHERS', 'DEVICE', currentDeviceId);
    await this.emit({ type: 'other_devices_revoked', userId, currentDeviceId });
    return revoked;
  }

  /**
   * Makes a new recovery code and returns it once. H1 (December 2026 review): REPLACING a code needs fresh proof that
   * the person holds the current number (the `changeToken` from a code sent to it). A stolen session alone can't swap
   * the owner's saved code for one it knows. Making the first code (or one after the old one was used up) replaces
   * nothing, so it needs no proof. A replacement tells the bell and the account's other phones.
   */
  /**
   * A fixed-text WhatsApp alert ("your recovery code or number changed"), so a person whose account was changed by someone
   * else finds out. Never blocks or fails the change: skipped quietly when WhatsApp is off, the number is a dev test number or
   * no alert template is set. Carries no code, name or detail.
   */
  private sendSecurityAlert(phoneE164: string): void {
    const sender = this.opts.sender;
    if (!sender.enabled || !sender.sendNotice || this.isFixedCodeNumber(phoneE164)) return;
    sender.sendNotice(phoneE164, 'SECURITY_ALERT').catch(() => undefined);
  }

  async createRecoveryCode(
    userId: string,
    deviceId: string,
    changeToken?: string,
  ): Promise<{ ok: true; code: string } | { ok: false; error: 'PROOF_REQUIRED' | 'PROOF_NOT_FOUND' | 'PROOF_EXPIRED' }> {
    const { store } = this.opts;
    const now = this.now();
    const user = await store.getUser(userId);
    if (!user) return { ok: false, error: 'PROOF_REQUIRED' };
    const replacing = user.recoveryCodeHmac !== null;
    if (replacing) {
      if (!changeToken) return { ok: false, error: 'PROOF_REQUIRED' };
      const proof = await this.ownProof(changeToken, userId, deviceId, now);
      if (!proof.ok) return proof;
      // Only a code sent to the current number counts. A recovery code (which this very call would replace) does not.
      if (proof.proof.method !== 'CURRENT_NUMBER_CODE') return { ok: false, error: 'PROOF_REQUIRED' };
      if (!(await store.consumeProof(proof.proof.id, userId, now))) return { ok: false, error: 'PROOF_EXPIRED' };
    }
    const code = generateRecoveryCode();
    await store.setRecoveryCode(userId, this.hasher.hash('recovery', normalizeRecoveryCode(code)!), now);
    await store.audit(userId, replacing ? 'RECOVERY_CODE_REPLACED' : 'RECOVERY_CODE_CREATED', 'USER', userId);
    // T2-01: the first code is alerted too (bell, push, WhatsApp), so the owner hears of a code someone made from a borrowed
    // session. A brand-new account (first 15 minutes) is not alerted about its own onboarding.
    const onboarding = !replacing && now.getTime() - user.createdAt.getTime() < 15 * 60_000;
    if (!onboarding) this.sendSecurityAlert(user.phoneE164);
    if (!onboarding) await this.emit({ type: 'recovery_code_changed', userId, patientProfileId: user.patientProfileId, at: now, currentDeviceId: deviceId, ...(replacing ? {} : { first: true }) });
    return { ok: true, code };
  }

  /** PR-04 / A02: "I've saved my recovery code". Null when the account has no code to confirm. */
  async confirmRecoveryCode(userId: string): Promise<NonNullable<ReturnType<PhoneAuthService['recoveryCodeView']>> | null> {
    const before = await this.opts.store.getUser(userId);
    if (!before) return null;
    const outcome = await this.opts.store.confirmRecoveryCode(userId, this.now());
    if (outcome === 'none') return null;
    if (!before.recoveryCodeConfirmedAt) await this.opts.store.audit(userId, 'RECOVERY_CODE_CONFIRMED', 'USER', userId);
    return this.recoveryCodeView(await this.opts.store.getUser(userId));
  }

  recoveryCodeView(user: PhoneUserRow | null) {
    if (!user) return null;
    // Times are left out when they don't apply (the contract's `madeAt?`, `confirmedAt?`, `usedAt?`).
    return {
      state: recoveryCodeState(user),
      ...(user.recoveryCodeCreatedAt ? { madeAt: user.recoveryCodeCreatedAt.toISOString() } : {}),
      ...(user.recoveryCodeConfirmedAt ? { confirmedAt: user.recoveryCodeConfirmedAt.toISOString() } : {}),
      ...(user.recoveryCodeUsedAt ? { usedAt: user.recoveryCodeUsedAt.toISOString() } : {}),
    };
  }

  private together<T>(fn: () => Promise<T>): Promise<T> {
    return this.opts.store.readTogether ? this.opts.store.readTogether(fn) : fn();
  }

  async accountSummary(userId: string) {
    const [user, profile] = await this.together(() => Promise.all([this.opts.store.getUser(userId), this.opts.store.getProfile(userId)]));
    if (!user) return null;
    return {
      phone: user.phoneE164,
      hasRecoveryCode: user.recoveryCodeHmac !== null,
      recoveryCode: this.recoveryCodeView(user)!,
      profileComplete: user.profileCompletedAt !== null,
      profile,
    };
  }

  /** GET /auth/account (Phase 10 D7): the summary plus the consents, the AI reading switch, the state and the support reference. */
  async accountDetails(userId: string) {
    const summary = await this.accountSummary(userId);
    if (!summary) return null;
    const { store } = this.opts;
    const [user, health, terms, ai] = await this.together(() => Promise.all([
      store.getUser(userId),
      store.latestConsent(userId, 'HEALTH_DATA'),
      store.latestConsent(userId, 'TERMS'),
      store.latestConsent(userId, 'AI_READING'),
    ]));
    // Outside the group: it may write, and it retries after a unique violation.
    const supportReference = await store.ensureSupportReference(userId);
    return {
      ...summary,
      ...(user && (await this.claimWaiting(user)) ? { claimAvailable: true } : {}),
      accountState: user?.accountState ?? ('ACTIVE' as AccountState),
      // Left out until recorded, and while the latest answer is a withdrawal (the person must agree again).
      ...(health && health.action === 'GRANTED' ? { healthDataConsent: { version: health.version, recordedAt: health.acceptedAt.toISOString() } } : {}),
      ...(terms && terms.action === 'GRANTED' ? { termsConsent: { version: terms.version, recordedAt: terms.acceptedAt.toISOString() } } : {}),
      // The same rule the reading gate uses, so the Settings switch shows what will happen.
      aiReading: aiReadingState(ai, health),
      supportReference,
    };
  }

  /**
   * PATCH /auth/account/profile (D7): the S03 rules, and no consent side effect. Under 18 is refused and nothing is
   * stored. Only the keys sent change; `email: null` clears the email.
   */
  async patchProfile(
    userId: string,
    input: { fullName?: string; dateOfBirth?: string; gender?: string; genderSelfDescription?: string; email?: string | null },
    ifMatch?: IfMatch,
  ): Promise<
    | { ok: true; profile: ProfileView }
    | { ok: false; error: 'UNDER_18' | 'INVALID_DATE_OF_BIRTH' | 'SELF_DESCRIPTION_REQUIRED' | 'PROFILE_INCOMPLETE' | 'NOT_FOUND' }
  > {
    const { store } = this.opts;
    const now = this.now();
    const current = await store.getProfile(userId);
    if (!current) return { ok: false, error: 'NOT_FOUND' };
    if (!current.profileCompletedAt) return { ok: false, error: 'PROFILE_INCOMPLETE' };
    // D15: a stale If-Match answers 409 before anything else about the body is weighed, and the write is checked again under a lock.
    checkIfMatch(ifMatch, current.updatedAt);
    if (input.dateOfBirth !== undefined) {
      const age = ageInYears(input.dateOfBirth, now);
      if (age === null) return { ok: false, error: 'INVALID_DATE_OF_BIRTH' };
      if (age < L.minimumAgeYears) return { ok: false, error: 'UNDER_18' };
    }
    const gender = input.gender ?? current.gender;
    let selfDescription: string | null | undefined;
    if (input.gender !== undefined && input.gender !== 'SELF_DESCRIBE') selfDescription = null;
    else if (gender === 'SELF_DESCRIBE') {
      const text = (input.genderSelfDescription !== undefined ? input.genderSelfDescription : current.genderSelfDescription)?.trim();
      if (!text) return { ok: false, error: 'SELF_DESCRIPTION_REQUIRED' };
      selfDescription = text;
    }
    await store.patchProfile(userId, {
      ...(input.fullName !== undefined ? { fullName: input.fullName.trim() } : {}),
      ...(input.dateOfBirth !== undefined ? { dateOfBirth: input.dateOfBirth } : {}),
      ...(input.gender !== undefined ? { gender: input.gender } : {}),
      ...(selfDescription !== undefined ? { genderSelfDescription: selfDescription } : {}),
      ...(input.email !== undefined ? { contactEmail: input.email === null ? null : input.email.trim().toLowerCase() || null } : {}),
    }, ifMatch);
    await store.audit(userId, 'PROFILE_UPDATED', 'USER', userId);
    return { ok: true, profile: (await store.getProfile(userId))! };
  }

  /** POST /auth/account/consents/health-data (D7): agree again (after a withdrawal, or to a newer text). Add-only. */
  // -------------------------------------------------------------------------
  // H3: the email-and-password routes share the phone flow's counters and consent record
  // -------------------------------------------------------------------------

  /**
   * Reserves one try for an email sign-up or sign-in before it is made, per address and per IP, with the same
   * keyed-hash counters as recovery codes (nothing readable is stored). A wrong password isn't separated from a
   * right one here: the caller clears the address counter after a success. Five tries per address lock it for 30
   * minutes; 20 sign-in tries (5 sign-ups) per IP lock it for an hour.
   */
  async reserveEmailAuthTry(action: 'login' | 'signup', email: string, ip: string): Promise<{ ok: true; clear: () => Promise<void> } | { ok: false; retryAfterSeconds: number }> {
    const emailKey = this.hasher.hash('email_limit', `${action}:email:${email.trim().toLowerCase()}`);
    const ipKey = this.hasher.hash('email_limit', `${action}:ip:${ip}`);
    const keys = [
      { key: emailKey, max: action === 'login' ? L.maxRecoveryAttempts : 3, lock: L.recoveryLockSeconds },
      { key: ipKey, max: action === 'login' ? L.maxRecoveryAttemptsPerIp : 5, lock: L.recoveryWideLockSeconds },
    ];
    const tries = await this.reserveRecoveryTries(keys, this.now());
    if (!tries.ok) return { ok: false, retryAfterSeconds: tries.retryAfterSeconds };
    return { ok: true, clear: () => this.clearRecoveryTries([{ key: emailKey }]) };
  }

  /** H3: an email account that signs up records the terms and health-data consent the app showed, like a phone account. */
  async recordEmailSignupConsents(userId: string, input: { termsVersion: string; healthDataConsentVersion: string }): Promise<void> {
    const now = this.now();
    await this.opts.store.addConsent(userId, 'TERMS', input.termsVersion, now);
    await this.opts.store.addConsent(userId, 'HEALTH_DATA', input.healthDataConsentVersion, now);
    await this.grantAiReadingWith(userId, input.healthDataConsentVersion, now);
    await this.opts.store.audit(userId, 'CONSENT_GRANTED', 'CONSENT');
  }

  /**
   * H3 and T01-23: what an account that did not sign up by phone still lacks before health data: the latest terms and
   * health-data answers GRANTED, then finished details (S03) with a date of birth of 18 or over.
   */
  async signupGap(userId: string): Promise<'CONSENT_REQUIRED' | 'ACCOUNT_INCOMPLETE' | null> {
    const [terms, health] = await Promise.all([this.opts.store.latestConsent(userId, 'TERMS'), this.opts.store.latestConsent(userId, 'HEALTH_DATA')]);
    if (terms?.action !== 'GRANTED' || health?.action !== 'GRANTED') return 'CONSENT_REQUIRED';
    const profile = await this.opts.store.getProfile(userId);
    const age = profile?.profileCompletedAt && profile.dateOfBirth ? ageInYears(profile.dateOfBirth, this.now()) : null;
    return age !== null && age >= L.minimumAgeYears ? null : 'ACCOUNT_INCOMPLETE';
  }

  async grantHealthDataConsent(userId: string, version: string): Promise<{ version: string; recordedAt: string }> {
    const now = this.now();
    const before = await this.opts.store.latestConsent(userId, 'HEALTH_DATA');
    await this.opts.store.addConsent(userId, 'HEALTH_DATA', version, now, 'GRANTED');
    // A repeat of an agreement that already stands must not undo a later withdrawal of AI reading.
    if (before?.action !== 'GRANTED' || before.version !== version) await this.grantAiReadingWith(userId, version, now);
    await this.lifecycle.clearWithdrawalClock(userId);
    await this.opts.store.audit(userId, 'CONSENT_GRANTED', 'CONSENT');
    return { version, recordedAt: now.toISOString() };
  }

  /** POST /auth/account/consents/health-data/withdraw (D7): the withdrawal and the deactivation are one transaction. */
  async withdrawHealthDataConsent(userId: string): Promise<{ ok: true; purgeAfter: Date } | { ok: false }> {
    const done = await this.lifecycle.deactivate(userId, { withdrawHealthConsent: true });
    return done.ok && done.purgeAfter ? { ok: true, purgeAfter: done.purgeAfter } : { ok: false };
  }

  /**
   * A new agreement to a health-data notice that covers AI reading also records AI_READING granted, with the same
   * version and time. It stays a row of its own, so it can be withdrawn on its own.
   */
  private async grantAiReadingWith(userId: string, healthDataVersion: string, now: Date): Promise<void> {
    if (!coversAiReading(healthDataVersion)) return;
    await this.opts.store.addConsent(userId, 'AI_READING', healthDataVersion, now);
    await this.opts.store.audit(userId, 'AI_READING_ON', 'CONSENT');
  }

  /** PUT /auth/account/ai-reading (D7). Add-only; asking for the state it already has changes nothing, unless no answer was recorded yet. */
  async setAiReading(userId: string, enabled: boolean): Promise<{ enabled: boolean; changedAt: string }> {
    const { store } = this.opts;
    const now = this.now();
    const latest = await store.latestConsent(userId, 'AI_READING');
    if (latest && (latest.action === 'GRANTED') === enabled) return { enabled, changedAt: latest.acceptedAt.toISOString() };
    await store.addConsent(userId, 'AI_READING', AI_READING_CONSENT_VERSION, now, enabled ? 'GRANTED' : 'WITHDRAWN');
    await store.audit(userId, enabled ? 'AI_READING_ON' : 'AI_READING_OFF', 'CONSENT');
    return { enabled, changedAt: now.toISOString() };
  }

  // -------------------------------------------------------------------------
  // Coming back to a deactivated or pending-deletion account (Phase 10 D4)
  // -------------------------------------------------------------------------

  /** The action token's row, if it is one of ours for this step: unknown or another kind is "not found"; used or past its time is "expired". */
  private async actionProof(
    actionToken: string,
    kind: ComeBackKind,
    now: Date,
  ): Promise<{ ok: true; proof: ProofRow; user: PhoneUserRow } | { ok: false; error: 'NOT_FOUND' | 'TOKEN_EXPIRED' }> {
    const proof = await this.opts.store.findProof(sha256Hex(actionToken));
    if (!proof || proof.kind !== kind) return { ok: false, error: 'NOT_FOUND' };
    if (proof.consumedAt || proof.expiresAt.getTime() <= now.getTime()) return { ok: false, error: 'TOKEN_EXPIRED' };
    const user = await this.opts.store.getUser(proof.userId);
    if (!user) return { ok: false, error: 'NOT_FOUND' };
    // The token was made for the state the account was in. If that changed, there is nothing to come back to.
    const wanted: AccountState = kind === 'RESTORE' ? 'PENDING_DELETION' : 'DEACTIVATED';
    if (user.accountState !== wanted) return { ok: false, error: 'NOT_FOUND' };
    return { ok: true, proof, user };
  }

  /** POST /auth/account/reactivate and /restore: the person chose to come back. Restore after `purge_after` is not found. */
  async comeBack(
    kind: ComeBackKind,
    actionToken: string,
  ): Promise<
    | { ok: true; session: SessionTokens; profileComplete: boolean; recoveryCodeUsed: boolean }
    | { ok: false; error: 'NOT_FOUND' | 'TOKEN_EXPIRED' }
  > {
    const now = this.now();
    const found = await this.actionProof(actionToken, kind, now);
    if (!found.ok) return found;
    const { proof, user } = found;
    if (kind === 'RESTORE' && (!user.purgeAfter || user.purgeAfter.getTime() <= now.getTime())) return { ok: false, error: 'NOT_FOUND' };
    if (!proof.installIdHmac || !proof.deviceName || !proof.devicePlatform) return { ok: false, error: 'NOT_FOUND' };

    const refreshToken = randomToken();
    const familyId = crypto.randomUUID();
    const done = await this.lifecycle.comeBack({
      userId: user.id,
      proofId: proof.id,
      kind,
      device: { installIdHmac: proof.installIdHmac, name: proof.deviceName, platform: proof.devicePlatform, model: proof.deviceModel ?? null },
      refresh: { tokenHash: sha256Hex(refreshToken), familyId, expiresAt: new Date(now.getTime() + L.refreshTokenTtlSeconds * 1000) },
      consumeRecoveryHmac: proof.method === 'RECOVERY_CODE' ? proof.recoveryHmac : null,
    });
    if (done.status === 'expired') return { ok: false, error: 'TOKEN_EXPIRED' };
    if (done.status === 'not_found') return { ok: false, error: 'NOT_FOUND' };
    const session: SessionTokens = {
      accessToken: this.signAccessToken({ id: user.id, patientProfileId: done.patientProfileId }, done.device.id, familyId),
      refreshToken,
      expiresAt: now.getTime() + L.accessTokenTtlSeconds * 1000,
      deviceId: done.device.id,
    };
    if (done.recoveryCodeUsed) await this.emit({ type: 'recovery_code_used', userId: user.id, patientProfileId: done.patientProfileId, at: now });
    return { ok: true, session, profileComplete: done.profileComplete, recoveryCodeUsed: done.recoveryCodeUsed };
  }

  /** POST /auth/account/delete-instead: from the Reactivate prompt. The deactivated account goes to the 30-day deletion. No session. */
  async deleteInstead(actionToken: string): Promise<{ ok: true; purgeAfter: Date } | { ok: false; error: 'NOT_FOUND' | 'TOKEN_EXPIRED' }> {
    const found = await this.actionProof(actionToken, 'REACTIVATE', this.now());
    if (!found.ok) return found;
    const done = await this.lifecycle.deleteInstead(found.user.id, found.proof.id);
    if (done.status === 'ok') return { ok: true, purgeAfter: done.purgeAfter };
    return { ok: false, error: done.status === 'expired' ? 'TOKEN_EXPIRED' : 'NOT_FOUND' };
  }

  /** POST /auth/account/keep-deletion: from the Restore prompt. The token is used up and nothing changes. */
  async keepDeletion(actionToken: string): Promise<{ ok: true; purgeAfter: Date | null } | { ok: false; error: 'NOT_FOUND' | 'TOKEN_EXPIRED' }> {
    const found = await this.actionProof(actionToken, 'RESTORE', this.now());
    if (!found.ok) return found;
    const done = await this.lifecycle.keepDeletion(found.user.id, found.proof.id);
    if (done.status === 'ok') return { ok: true, purgeAfter: done.purgeAfter };
    return { ok: false, error: done.status === 'expired' ? 'TOKEN_EXPIRED' : 'NOT_FOUND' };
  }

  /**
   * S03. Under 18 (P4) is refused and nothing is stored. Health-data consent is recorded with the
   * version the app showed.
   */
  async completeAccount(
    userId: string,
    input: {
      fullName: string;
      dateOfBirth: string;
      gender: string;
      genderSelfDescription?: string;
      email?: string;
      healthDataConsentVersion: string;
      /** Older app builds (health-data v1) send this: true records an AI_READING grant. A v2 agreement grants it anyway. */
      aiReading?: boolean;
    },
  ): Promise<{ ok: true } | { ok: false; error: 'UNDER_18' | 'INVALID_DATE_OF_BIRTH' }> {
    const now = this.now();
    const age = ageInYears(input.dateOfBirth, now);
    if (age === null) return { ok: false, error: 'INVALID_DATE_OF_BIRTH' };
    if (age < L.minimumAgeYears) return { ok: false, error: 'UNDER_18' };

    await this.opts.store.updateProfile(userId, {
      fullName: input.fullName.trim(),
      dateOfBirth: input.dateOfBirth,
      gender: input.gender,
      genderSelfDescription: input.gender === 'SELF_DESCRIBE' ? input.genderSelfDescription?.trim() || null : null,
      contactEmail: input.email?.trim().toLowerCase() || null,
      completedAt: now,
    });
    const consent = await this.opts.store.latestConsent(userId, 'HEALTH_DATA');
    if (!consent || consent.action === 'WITHDRAWN' || consent.version !== input.healthDataConsentVersion) {
      await this.opts.store.addConsent(userId, 'HEALTH_DATA', input.healthDataConsentVersion, now);
      await this.grantAiReadingWith(userId, input.healthDataConsentVersion, now);
      await this.lifecycle.clearWithdrawalClock(userId);
    }
    if (input.aiReading === true) await this.setAiReading(userId, true);
    await this.opts.store.audit(userId, 'PROFILE_COMPLETED', 'USER', userId);
    return { ok: true };
  }
}

/** Whole years from a YYYY-MM-DD date to today (the India date); null for an invalid or future date. */
export function ageInYears(dateOfBirth: string, now: Date): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dob = new Date(Date.UTC(y, mo - 1, d));
  if (dob.getUTCFullYear() !== y || dob.getUTCMonth() !== mo - 1 || dob.getUTCDate() !== d) return null;
  // T5-24: today is the India date (UTC+5:30), so a person born on this date is 18 from 00:00 IST, not from 05:30 IST.
  const ist = new Date(now.getTime() + 330 * 60_000);
  if (dob.getTime() > Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) || y < 1900) return null;
  let age = ist.getUTCFullYear() - y;
  const beforeBirthday = ist.getUTCMonth() < mo - 1 || (ist.getUTCMonth() === mo - 1 && ist.getUTCDate() < d);
  if (beforeBirthday) age -= 1;
  return age;
}

/**
 * Runs purgeExpired at start and then every hour inside the API, so numbers in code requests never
 * outlive a day even when no new code is asked for. Failures are swallowed: no number or code is
 * ever logged, and the next run tries again. Returns a stop function.
 */
export function startOtpPurge(service: Pick<PhoneAuthService, 'purgeExpired'>, intervalMs = 60 * 60 * 1000): () => void {
  const run = () => void service.purgeExpired().catch(() => undefined);
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
