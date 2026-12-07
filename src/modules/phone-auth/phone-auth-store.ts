export type OtpDelivery = 'PENDING' | 'SENT' | 'DELIVERED' | 'WHATSAPP_UNAVAILABLE' | 'FAILED';
export type ConsentKind = 'TERMS' | 'HEALTH_DATA';
export type OtpPurpose = 'SIGN_IN' | 'PHONE_CHANGE';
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
  profileCompletedAt: Date | null;
}

export interface DeviceRow {
  id: string;
  userId: string;
  installIdHmac: string;
  name: string;
  platform: string;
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
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface ProfileUpdate {
  fullName: string;
  dateOfBirth: string; // YYYY-MM-DD
  gender: string;
  genderSelfDescription: string | null;
  contactEmail: string | null;
  completedAt: Date;
}

export interface ProfileView {
  fullName: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  genderSelfDescription: string | null;
  contactEmail: string | null;
  profileCompletedAt: Date | null;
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
      Partial<Pick<OtpRequestRow, 'purpose' | 'userId' | 'channel'>>,
    now: Date,
  ): Promise<OtpRequestRow>;
  cancelOpenOtpRequests(phoneHmac: string, now: Date): Promise<void>;
  /** Without `channel`, counts codes on both channels. */
  countOtpRequests(key: CountKey, since: Date, channel?: OtpChannel): Promise<number>;
  /** Creation times of this number's requests since `since`, oldest first. Without `channel`, both channels. */
  otpRequestTimes(phoneHmac: string, since: Date, channel?: OtpChannel): Promise<Date[]>;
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
  /** Creation times of this number's codes since `since` that were locked (every try used, never consumed). */
  lockedOtpRequestTimes(phoneHmac: string, since: Date): Promise<Date[]>;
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
  changePhone(userId: string, phoneE164: string, keepDeviceId: string, now: Date): Promise<{ status: 'taken' } | { status: 'ok'; signedOut: number }>;
  setRecoveryCode(userId: string, hmac: string | null, now: Date): Promise<void>;
  /** Clears the recovery code only if it is still the one given; true for the caller that cleared it. */
  consumeRecoveryCode(userId: string, hmac: string): Promise<boolean>;
  getProfile(userId: string): Promise<ProfileView | null>;
  updateProfile(userId: string, update: ProfileUpdate): Promise<void>;

  // Consent
  addConsent(userId: string, kind: ConsentKind, version: string, now: Date): Promise<void>;
  latestConsent(userId: string, kind: ConsentKind): Promise<{ version: string; acceptedAt: Date } | null>;

  // Devices
  findActiveDevice(userId: string, installIdHmac: string): Promise<DeviceRow | null>;
  getDevice(deviceId: string): Promise<DeviceRow | null>;
  createDevice(row: { userId: string; installIdHmac: string; name: string; platform: string }, now: Date): Promise<DeviceRow>;
  listActiveDevices(userId: string): Promise<DeviceRow[]>;
  touchDevice(deviceId: string, now: Date): Promise<void>;
  /** Revokes the device and its refresh tokens. False if it wasn't the user's active device. */
  revokeDevice(userId: string, deviceId: string, now: Date): Promise<boolean>;

  // Refresh tokens
  createRefreshToken(row: Omit<RefreshRow, 'id' | 'revokedAt'>): Promise<void>;
  findRefreshToken(tokenHash: string): Promise<RefreshRow | null>;
  claimRefreshToken(id: string, now: Date): Promise<boolean>;
  revokeFamily(familyId: string, now: Date): Promise<void>;

  // Second factor (P2)
  createChallenge(row: Omit<ChallengeRow, 'id' | 'attempts' | 'consumedAt'>): Promise<ChallengeRow>;
  findChallenge(tokenHash: string): Promise<ChallengeRow | null>;
  /** Reserves one recovery-code try before the compare; null when none is left. */
  reserveChallengeAttempt(id: string, now: Date): Promise<number | null>;
  consumeChallenge(id: string, now: Date): Promise<boolean>;

  /** IDs, action codes and timestamps only (rule 8). */
  audit(userId: string, action: string, resourceType: string, resourceId?: string): Promise<void>;
}

/** Placeholder name signup stores until S03; never shown or exported as a name. */
export const PROFILE_NAME_PLACEHOLDER = 'Patient Profile';
