/** A refusal the family flows know how to say. `details` holds plain facts only (counts, seconds), never health data. */
export class FamilyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Not found'): FamilyError => new FamilyError(404, 'NOT_FOUND', what);

/** Every limit of the family flows in one place. */
export const FAMILY_LIMITS = {
  /** Profiles one account may manage (adults and children together). */
  maxManagedProfiles: 5,
  /** Guardians of one child. */
  maxGuardians: 2,
  /** A request to manage waits this long for an answer. */
  requestTtlDays: 7,
  /** A turning-18 handover waits this long for the young adult. */
  claimTtlDays: 14,
  /** New requests (adult or second guardian) one account may send in 24 hours. */
  maxRequestsPerDay: 10,
  /** Waiting requests to one number, from everyone. Past it a request is quietly not added (the reply never changes). */
  maxPendingPerNumber: 3,
  /** Handovers one account may start in 24 hours. */
  maxHandoversPerDay: 5,
  /** Claim invites a former guardian may still send for a profile once another former guardian has objected to one. */
  maxInvitesAfter18: 2,
  /** Wrong date-of-birth tries before the handover is cancelled. */
  maxClaimTries: 3,
  /** The lead-in a handover waits before the young adult can finish the claim when the profile has a second guardian. */
  handoverCoolingOffHours: 24,
  /** A request or invite by number takes at least this long to answer, so timing doesn't show whether the number is registered. */
  responseFloorMs: 300,
  /** Closed invites and claims are deleted after this many days. */
  closedRetentionDays: 30,
} as const;
