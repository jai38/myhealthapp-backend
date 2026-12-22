import type { IfMatch } from '../../middleware/if-match.js';
export type OtpDelivery = 'PENDING' | 'SENT' | 'DELIVERED' | 'WHATSAPP_UNAVAILABLE' | 'FAILED';
export type ConsentKind = 'TERMS' | 'HEALTH_DATA' | 'AI_READING';
export type ConsentAction = 'GRANTED' | 'WITHDRAWN';
/** Phase 10 D1. Anything but ACTIVE answers 401 ACCOUNT_INACTIVE on every authenticated route. */
export type AccountState = 'ACTIVE' | 'DEACTIVATED' | 'PENDING_DELETION';
export type OtpPurpose = 'SIGN_IN' | 'PHONE_CHANGE' | 'CURRENT_NUMBER' | 'RECOVERY' | 'GRANT_CONSENT' | 'GUARDIAN_CONSENT' | 'WEB_DELETION';
export type OtpChannel = 'WHATSAPP' | 'SMS';

export interface OtpRequestRow {
  id: string;
  phoneHmac: string;
  phoneE164: string;
  codeHmac: string;
  installIdHmac: string;
  ipHmac: string;
  /** SIGN_IN only. */
  termsVersion: string | null;
  purpose: OtpPurpose;
  channel: OtpChannel;
  /** PHONE_CHANGE only: the account moving to this number. */
  userId: string | null;
  /** GRANT_CONSENT and GUARDIAN_CONSENT (Phase 12): the one grant (or child creation) this code can confirm. */
  subjectId?: string | null;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  cancelledAt: Date | null;
  delivery: OtpDelivery;
  providerMessageId: string | null;
  createdAt: Date;
}

export interface PhoneUserRow {
  id: string;
  phoneE164: string;
  patientProfileId: string;
  createdAt: Date;
  lastActiveAt: Date | null;
  recoveryCodeHmac: string | null;
  recoveryCodeCreatedAt: Date | null;
  recoveryCodeConfirmedAt: Date | null;
  recoveryCodeUsedAt: Date | null;
  profileCompletedAt: Date | null;
  accountState: AccountState;
  deactivatedAt: Date | null;
  deletionRequestedAt: Date | null;
  purgeAfter: Date | null;
}

export interface DeviceRow {
  id: string;
  userId: string;
  installIdHmac: string;
  name: string;
  platform: string;
  /** The phone's model name (label only), or null. */
  model: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}

export interface RefreshRow {
  id: string;
  userId: string;
  deviceId: string | null;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface ChallengeRow {
  id: string;
  userId: string;
  tokenHash: string;
  installIdHmac: string;
  deviceName: string;
  devicePlatform: string;
  deviceModel: string | null;
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
}

/** REACTIVATE and RESTORE are the single-use action tokens of a sign-in that found a deactivated or pending-deletion account (Phase 10 D4). */
export type ProofKind = 'PHONE_CHANGE' | 'RECOVERY' | 'REACTIVATE' | 'RESTORE';
export type ProofMethod = 'CURRENT_NUMBER_CODE' | 'RECOVERY_CODE' | 'SIGN_IN_CODE';

export interface ProofRow {
  id: string;
  userId: string;
  kind: ProofKind;
  method: ProofMethod;
  tokenHash: string;
  deviceId: string | null;
  /** RECOVERY_CODE proofs: the keyed hash of the code that was proven. */
  recoveryHmac: string | null;
  /** REACTIVATE and RESTORE proofs: the phone that proved the code (Phase 10 D4). */
  installIdHmac?: string | null;
  deviceName?: string | null;
  devicePlatform?: string | null;
  deviceModel?: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
}

/** What a recovery-code try reserved, or when the key unlocks. */
export type AttemptReservation = { ok: true; attempts: number } | { ok: false; retryAfterSeconds: number };

/** The refresh token a recovery sign-in starts with (the store links it to the new device). */
export interface NewRefreshToken {
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
}

export interface ProfileUpdate {
  fullName: string;
  dateOfBirth: string; // YYYY-MM-DD
  gender: string;
  genderSelfDescription: string | null;
  contactEmail: string | null;
  completedAt: Date;
}

/** Only the keys present are changed. */
export interface ProfilePatch {
  fullName?: string;
  dateOfBirth?: string; // YYYY-MM-DD
  gender?: string;
  genderSelfDescription?: string | null;
  contactEmail?: string | null;
}

export interface ProfileView {
  fullName: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  genderSelfDescription: string | null;
  contactEmail: string | null;
  profileCompletedAt: Date | null;
  /** Phase 10 D15: when the details last changed. */
  updatedAt: Date;
}

export type CountKey = { phoneHmac: string } | { installIdHmac: string } | { ipHmac: string } | 'all';

/**
 * Storage for phone sign-in. Prisma in production, memory in tests. Every write that guards a
 * security rule (consuming a code, claiming a refresh token) is a single conditional update, so two
 * concurrent callers can't both win.
 */
export interface PhoneAuthStore {
  // Codes
  createOtpRequest(
    row: Omit<OtpRequestRow, 'id' | 'createdAt' | 'attempts' | 'consumedAt' | 'cancelledAt' | 'delivery' | 'providerMessageId' | 'purpose' | 'userId'> &
      Partial<Pick<OtpRequestRow, 'purpose' | 'userId' | 'channel' | 'subjectId'>>,
    now: Date,
  ): Promise<OtpRequestRow>;
  /** M1: cancels this number's open codes that were asked for by the same install only; another phone's open code stays valid. */
  cancelOpenOtpRequests(phoneHmac: string, installIdHmac: string, now: Date): Promise<void>;
  /** Without `channel`, counts codes on both channels. */
  countOtpRequests(key: CountKey, since: Date, channel?: OtpChannel): Promise<number>;
  /** The creation time of the request after `skip` older ones counted by `countOtpRequests`, or null. */
  nthOtpRequestTime(key: CountKey, since: Date, skip: number, channel?: OtpChannel): Promise<Date | null>;
  /** Creation times of this number's requests since `since`, oldest first. Without `channel`, both channels. */
  otpRequestTimes(phoneHmac: string, since: Date, channel?: OtpChannel): Promise<Date[]>;
  /** T2-05: the code requests of a number since `since`, oldest first, with who asked (hashes) and whether the code was used. */
  otpRequestsForNumber(phoneHmac: string, since: Date): Promise<Array<{ createdAt: Date; installIdHmac: string; ipHmac: string; consumedAt: Date | null }>>;
  /** True when a WhatsApp code was requested for this number from this install, for this purpose, since `since`. */
  hasWhatsAppAttempt(phoneHmac: string, installIdHmac: string, purpose: OtpPurpose, since: Date): Promise<boolean>;
  getOtpRequest(id: string): Promise<OtpRequestRow | null>;
  /**
   * Reserves one try before the code is compared: adds 1 to attempts only while the code is open,
   * unexpired and under the limit. Returns the new count, or null when no try is left. Parallel
   * requests therefore can't compare more than the limit allows.
   */
  reserveAttempt(id: string, now: Date): Promise<number | null>;
  /** Marks the code used. True only for the single caller that consumed it. */
  consumeOtpRequest(id: string, now: Date): Promise<boolean>;
  /** T2-03: marks a verified web-deletion request as used (its token is single-use). True only for the first call. */
  useWebDeletionToken(id: string, now: Date): Promise<boolean>;
  /** Creation times of this number's codes since `since` that were locked (every try used, never consumed). */
  /** Codes of this number that ended locked (3 wrong tries), oldest first, with who asked for each (keyed hashes). */
  lockedOtpRequests(phoneHmac: string, since: Date): Promise<Array<{ createdAt: Date; installIdHmac: string; ipHmac: string }>>;
  setDelivery(id: string, delivery: OtpDelivery, providerMessageId?: string): Promise<void>;
  /** Webhook update. Never moves a request back from a final state to an earlier one. */
  setDeliveryByProviderId(providerMessageId: string, delivery: OtpDelivery): Promise<void>;
  purgeOtpRequestsBefore(cutoff: Date): Promise<void>;

  // Users
  findUserByPhone(phoneE164: string): Promise<PhoneUserRow | null>;
  getUser(userId: string): Promise<PhoneUserRow | null>;
  /** Creates the user and an empty profile; returns the existing user if the number won a race. */
  createPhoneUser(phoneE164: string, now: Date): Promise<{ user: PhoneUserRow; created: boolean }>;
  touchUser(userId: string, now: Date): Promise<void>;
  /**
   * Change of number, all or nothing in one transaction: the account moves to the new verified
   * number, every other device is revoked with its refresh tokens, and a PHONE_CHANGED audit row
   * (ids only) is written. 'taken' (and nothing changed) when another account has the number.
   */
  changePhone(
    userId: string,
    phoneE164: string,
    keepDeviceId: string,
    now: Date,
    /**
     * P01: the proof the change rests on is consumed in the same transaction ('expired' when it no longer can be, and
     * nothing changes). With a recovery-code proof the old recovery code is used up and `newRecoveryHmac` stored
     * (unconfirmed) in the same transaction.
     */
    proof?: { proofId: string; consumeRecoveryHmac?: string; newRecoveryHmac?: string },
  ): Promise<{ status: 'taken' } | { status: 'expired' } | { status: 'ok'; signedOut: number }>;
  /**
   * P02, all or nothing: consumes the recovery proof, moves the account to the new number, signs out EVERY device,
   * uses up the old recovery code and stores the new one (unconfirmed), adds the new phone's device and its first
   * refresh token, and writes the audit rows (ids only). 'taken' or 'expired' change nothing.
   */
  recoverAccount(input: {
    userId: string;
    proofId: string;
    phoneE164: string;
    oldRecoveryHmac: string;
    newRecoveryHmac: string;
    device: { installIdHmac: string; name: string; platform: string; model: string | null };
    refresh: NewRefreshToken;
    now: Date;
  }): Promise<{ status: 'taken' } | { status: 'expired' } | { status: 'ok'; device: DeviceRow; signedOut: number }>;
  /** Makes a new recovery code the current one: unconfirmed, and no longer "used". `null` removes it. */
  setRecoveryCode(userId: string, hmac: string | null, now: Date): Promise<void>;
  /** Uses the code up only if it is still the one given (state "used"); true for the caller that did it. */
  consumeRecoveryCode(userId: string, hmac: string, now: Date): Promise<boolean>;
  /** The patient ticked "I've saved my recovery code". 'none' when no code is set. */
  confirmRecoveryCode(userId: string, now: Date): Promise<'confirmed' | 'none'>;

  // Recovery-code try counters (P01, P02, new-device sign-in)
  /**
   * Reserves one try on a counter before the code is compared, in one conditional write, so parallel guesses
   * can't exceed `max`. The try that reaches `max` is still compared, and locks the key for `lockSeconds`.
   * A counter idle for `windowSeconds` or past its lock starts again.
   */
  reserveRecoveryAttempt(keyHmac: string, now: Date, max: number, lockSeconds: number, windowSeconds: number): Promise<AttemptReservation>;
  /** Forgets a counter after a right code. */
  clearRecoveryAttempts(keyHmac: string): Promise<void>;
  purgeRecoveryAttemptsBefore(cutoff: Date): Promise<void>;

  // Proofs
  createProof(row: Omit<ProofRow, 'id' | 'consumedAt'>, now: Date): Promise<ProofRow>;
  findProof(tokenHash: string): Promise<ProofRow | null>;
  /** Uses a proof up once (single use). False when it was already used, expired or is not this user's. */
  consumeProof(proofId: string, userId: string, now: Date): Promise<boolean>;
  purgeProofsBefore(cutoff: Date): Promise<void>;
  getProfile(userId: string): Promise<ProfileView | null>;
  updateProfile(userId: string, update: ProfileUpdate): Promise<void>;
  /** Phase 10 D7: an edit with no consent side effect and no change to when the profile was completed. */
  /** With `ifMatch` (D15) the row is locked and compared in the same transaction; a stale one writes nothing and throws ChangedElsewhere. */
  patchProfile(userId: string, patch: ProfilePatch, ifMatch?: IfMatch): Promise<void>;
  /** The support reference (D7), made on first read for accounts that have none. */
  ensureSupportReference(userId: string): Promise<string>;
  /** A device of this account with this install id that was signed out at or after `since` (the lifecycle change itself). */
  findDeviceRevokedSince(userId: string, installIdHmac: string, since: Date): Promise<DeviceRow | null>;

  // Consent
  addConsent(userId: string, kind: ConsentKind, version: string, now: Date, action?: ConsentAction): Promise<void>;
  /** The latest row of a kind: the current answer (Phase 10 D7). */
  latestConsent(userId: string, kind: ConsentKind): Promise<{ version: string; acceptedAt: Date; action: ConsentAction } | null>;

  /** T7-04: runs a group of reads as one database transaction. Optional: without it they run one by one. */
  readTogether?<T>(fn: () => Promise<T>): Promise<T>;

  // Devices
  findActiveDevice(userId: string, installIdHmac: string): Promise<DeviceRow | null>;
  getDevice(deviceId: string): Promise<DeviceRow | null>;
  createDevice(row: { userId: string; installIdHmac: string; name: string; platform: string; model: string | null }, now: Date): Promise<DeviceRow>;
  /** Keeps the model fresh when a known phone signs in again. */
  setDeviceModel(deviceId: string, model: string): Promise<void>;
  listActiveDevices(userId: string): Promise<DeviceRow[]>;
  touchDevice(deviceId: string, now: Date): Promise<void>;
  /** Revokes the device and its refresh tokens. False if it wasn't the user's active device. */
  revokeDevice(userId: string, deviceId: string, now: Date): Promise<boolean>;
  /** Revokes every other active device of the user with its refresh tokens, never `keepDeviceId`; returns how many. */
  revokeOtherDevices(userId: string, keepDeviceId: string, now: Date): Promise<number>;

  // Refresh tokens
  createRefreshToken(row: Omit<RefreshRow, 'id' | 'revokedAt'>): Promise<void>;
  findRefreshToken(tokenHash: string): Promise<RefreshRow | null>;
  /** Revokes the token and stores its replacement in one transaction. False: it was already revoked, nothing written. */
  rotateRefreshToken(id: string, now: Date, next: Omit<RefreshRow, 'id' | 'revokedAt'>): Promise<boolean>;
  hasLiveRefreshToken(familyId: string): Promise<boolean>;
  revokeFamily(familyId: string, now: Date): Promise<void>;

  // Second factor (P2)
  createChallenge(row: Omit<ChallengeRow, 'id' | 'attempts' | 'consumedAt'>): Promise<ChallengeRow>;
  findChallenge(tokenHash: string): Promise<ChallengeRow | null>;
  /** Reserves one recovery-code try before the compare; null when none is left. */
  reserveChallengeAttempt(id: string, now: Date): Promise<number | null>;
  consumeChallenge(id: string, now: Date): Promise<boolean>;

  /** IDs, action codes and timestamps only (rule 8). */
  audit(userId: string, action: string, resourceType: string, resourceId?: string): Promise<void>;
  /** Whether an audit row with this action exists for the user. */
  hasAudit(userId: string, action: string): Promise<boolean>;
}

/** Placeholder name signup stores until S03; never shown or exported as a name. */
export const PROFILE_NAME_PLACEHOLDER = 'Patient Profile';
