/**
 * Every phone sign-in limit in one place (brief hard rules 6-7, screens S01/S02, P2, P3).
 * Rate-limit keys are keyed hashes of the number, install id and IP; never the values themselves.
 */
export const PHONE_AUTH_LIMITS = {
  codeLength: 6,
  codeTtlSeconds: 10 * 60,
  /** No new code for the same number sooner than this after the last one. */
  resendAfterSeconds: 30,
  /** Tries per code, counted before the compare; the third wrong one locks it. */
  maxAttemptsPerCode: 3,
  /** The first code plus 3 resends; the next request waits for the window to clear. */
  maxCodesPerNumber: 4,
  numberWindowSeconds: 10 * 60,
  /** Codes per number in any 24 hours, however many installs and IPs ask (review of PR #12). */
  maxCodesPerNumberPerDay: 10,
  /**
   * T2-05: the daily cap above counts the asker's own codes and the codes that were used (a real sign-in). Codes a stranger asked for
   * from other installs and IPs do not use up the owner's 10. This ceiling counts every code, whoever asked, to cap WhatsApp spend.
   */
  maxCodesPerNumberPerDayAbsolute: 30,
  /**
   * M1: two locked codes in 24 hours lock the number for 24 hours after the latest one, FOR THE ASKER (same install or
   * same IP as the locked codes). A stranger who locks codes can therefore only lock themselves out of that number.
   */
  maxLockedCodesPerNumberPerDay: 2,
  /** M1: locked codes from this many different IPs within an hour lock the number for everyone (a spread-out guessing attack) for an hour. */
  maxLockedIpsPerNumberPerHour: 3,
  numberWideLockSeconds: 60 * 60,
  numberDayWindowSeconds: 24 * 60 * 60,
  maxCodesPerInstallPerHour: 10,
  maxCodesPerIpPerHour: 20,

  // SMS is the paid backup, so it has its own, stricter limits on top of the ones above (which count
  // codes on both channels, so switching channel never gives extra tries).
  /** SMS codes per number in any 10 minutes. */
  maxSmsPerNumber: 2,
  /** SMS codes per number in any 24 hours. */
  maxSmsPerNumberPerDay: 4,
  maxSmsPerInstallPerHour: 3,
  maxSmsPerIpPerHour: 6,
  /** The WhatsApp attempt that unlocks SMS must be this recent (the current flow), from the same install. */
  smsAfterWhatsAppWindowSeconds: 10 * 60,
  /** Request rows (with the number) are deleted this long after they were made. */
  requestRetentionSeconds: 24 * 60 * 60,

  accessTokenTtlSeconds: 15 * 60,
  refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
  /** T3-08: a just-replaced refresh token gets the same new pair for this long, while the new one is unused. */
  refreshReplayGraceSeconds: 60,

  /** Wrong recovery-code tries per number, per account and per phone before a lock (P01, P02, A03): 5 tries, then 30 minutes. */
  maxRecoveryAttempts: 5,
  recoveryLockSeconds: 30 * 60,
  /** A counter nobody has touched for this long starts again. */
  recoveryAttemptWindowSeconds: 24 * 60 * 60,
  /** Across numbers: tries per install and per IP before a one-hour lock. */
  maxRecoveryAttemptsPerInstall: 10,
  maxRecoveryAttemptsPerIp: 20,
  recoveryWideLockSeconds: 60 * 60,
  /** P01: the proof that opens a change of number. P02: the recovery token. Single use, 10 minutes. */
  proofTtlSeconds: 10 * 60,
  /** H1: a recovery code made less than this long ago is not accepted as the proof for a change of number. */
  recoveryCodeProofAfterSeconds: 24 * 60 * 60,
  /** The phone model label (PR-04): control characters removed, then cut to this many characters. */
  maxDeviceModelLength: 64,

  secondFactorTtlSeconds: 10 * 60,
  maxSecondFactorAttempts: 5,
  /** P2: a new device, no passkey or recovery code, and no use for this long: records are hidden. */
  inactiveDaysBeforeSupportHold: 90,
  /** P4: under this age, S03 is refused and nothing is stored. */
  minimumAgeYears: 18,
} as const;
