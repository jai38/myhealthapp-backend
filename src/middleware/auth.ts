import { Request, Response, NextFunction } from 'express';
import { isUuid } from './ids.js';
import { isBusy } from './busy.js';
import { AuthProviderAdapter, MockAuthProviderAdapter } from '../modules/auth/auth-adapter.js';

export interface AuthenticatedContext {
  userId: string;
  /** Email accounts only. Phone accounts have no login email. */
  email?: string;
  patientProfileId: string;
  /** Set for phone sessions (Phase 5): the signed-in device and whether S03 is done. */
  authMethod?: 'phone';
  deviceId?: string;
  profileComplete?: boolean;
  /** T5-02: the latest health-data consent answer is a withdrawal; health-data routes refuse until it is given again. */
  healthConsentWithdrawn?: boolean;
  /**
   * Phase 12, set by resolveActingProfile on patient routes. `patientProfileId` above is then the ACTING profile (so every
   * service keeps working unchanged) and `ownProfileId` is the signed-in user's own. `userId` is always the verified
   * token's user, the actor. Before the guard runs, `patientProfileId` is the token's own profile.
   */
  actingUserId?: string;
  ownProfileId?: string;
  access?: 'OWNER' | 'FULL' | 'VIEW';
  grantId?: string;
  grantRole?: 'MANAGER' | 'GUARDIAN';
}

/** Checks phone-session tokens. Null means "not a phone token"; a throw means a bad phone token. */
export type PhoneTokenVerifier = (token: string) => Promise<{
  userId: string;
  patientProfileId: string;
  deviceId: string;
  profileComplete: boolean;
  healthConsentWithdrawn?: boolean;
  /** Phase 10 D1. Left out by older test doubles, which count as ACTIVE. */
  accountState?: AccountStateName;
} | null>;

export type AccountStateName = 'ACTIVE' | 'DEACTIVATED' | 'PENDING_DELETION';

/**
 * Phase 10 D1: the account's state, read on every request, for sessions that did not come through the phone verifier
 * (email and mock sessions). Null for an account it can't find, which counts as active (the access guard decides next).
 */
export type AccountStateLookup = (userId: string) => Promise<AccountStateName | null>;

/** The answer to a still-valid access token of an account that is deactivated or waiting for deletion (D1). */
export function sendAccountInactive(res: Response): void {
  res.status(401).json({ error: { code: 'ACCOUNT_INACTIVE', message: 'This account is not active' } });
}

declare global {
  namespace Express {
    interface Request {
      authContext?: AuthenticatedContext;
    }
  }
}

// In-memory or database-backed resolver mapping userId -> patientProfileId
const patientProfileResolver = async (userId: string): Promise<string> => {
  try {
    const { getPrismaClient } = await import('../modules/persistence/database.js');
    const client = getPrismaClient();
    const { runAsSystem } = await import('../modules/persistence/patient-context.js');
    // Resolves the caller's own profile before any patient scope exists: trusted lookup by verified userId.
    // Awaited inside the scope: a Prisma query is lazy and would otherwise run after the scope ended.
    const profile = await runAsSystem(async () => await client.patientProfile.findUnique({ where: { userId } }));
    if (profile) return profile.id;
  } catch (err) {
    if (isBusy(err)) throw err;
    // Database unavailable: fall through to an id no access row matches, so the guard answers 404.
  }
  return `pat_${userId}`;
};

export const createAuthMiddleware = (
  authAdapter: AuthProviderAdapter = new MockAuthProviderAdapter(),
  phoneVerifier?: PhoneTokenVerifier,
  accountState?: AccountStateLookup,
) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Missing or malformed Authorization header',
        },
      });
      return;
    }

    const token = authHeader.slice(7);

    try {
      // A phone-session token is checked only by the phone verifier (device revocation included). It
      // never falls through to the email verifier.
      const phone = phoneVerifier ? await phoneVerifier(token) : null;
      if (phone) {
        if (phone.accountState && phone.accountState !== 'ACTIVE') {
          sendAccountInactive(res);
          return;
        }
        req.authContext = {
          userId: phone.userId,
          patientProfileId: phone.patientProfileId,
          authMethod: 'phone',
          deviceId: phone.deviceId,
          profileComplete: phone.profileComplete,
          healthConsentWithdrawn: phone.healthConsentWithdrawn === true,
        };
        next();
        return;
      }

      const verified = await authAdapter.verifySessionToken(token);
      const state = accountState ? await accountState(verified.userId) : null;
      if (state && state !== 'ACTIVE') {
        sendAccountInactive(res);
        return;
      }
      const patientProfileId = verified.patientProfileId || await patientProfileResolver(verified.userId);

      // Invariant: Derive patientProfileId exclusively from verified session, never client headers
      req.authContext = {
        userId: verified.userId,
        email: verified.email,
        patientProfileId,
      };

      next();
    } catch (err) {
      // A full server says so (503): a 401 here would sign the person out.
      if (isBusy(err)) return next(err);
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or expired session token',
        },
      });
      return;
    }
  };
};

export const requireOwnership = (paramKey: string = 'patientProfileId') => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authContext) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      return;
    }

    const requestedId = req.params[paramKey] || req.query[paramKey] || req.body[paramKey];

    // If an explicit ID is requested, it MUST strictly match the authenticated patientProfileId
    if (requestedId && requestedId !== req.authContext.patientProfileId) {
      // Return 404 to prevent ID enumeration
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Resource not found',
        },
      });
      return;
    }

    next();
  };
};

/**
 * Health-data routes need a finished account for phone sign-ins: S03 done and health-data consent
 * recorded. Email accounts and tests pass through unchanged.
 */
export const requireCompletedAccount = (req: Request, res: Response, next: NextFunction): void => {
  if (req.authContext?.authMethod === 'phone' && !req.authContext.profileComplete) {
    res.status(403).json({
      error: { code: 'ACCOUNT_INCOMPLETE', message: 'Finish creating your account first' },
    });
    return;
  }
  if (req.authContext?.authMethod === 'phone' && req.authContext.healthConsentWithdrawn) {
    res.status(403).json({ error: { code: 'CONSENT_REQUIRED', message: 'Agree to the health-data consent again to carry on' } });
    return;
  }
  next();
};

/**
 * H3 and T01-23: the same gate for sessions that are not phone sessions (email accounts). Their account needs what every
 * phone account has by the end of S03: recorded terms and health-data consent, and finished details with a date of birth
 * of 18 or over. It does not depend on configuration. `enforce` is false only for the mock adapter (local runs and
 * tests), whose sessions are not database accounts and which can't be built in production.
 */
export type SignupGap = 'CONSENT_REQUIRED' | 'ACCOUNT_INCOMPLETE';
export type SignupGapLookup = (userId: string) => Promise<SignupGap | null>;
export const createRequireCompletedAccount = (signupGap: SignupGapLookup, enforce = true) => {
  const consentRequired = { error: { code: 'CONSENT_REQUIRED', message: 'Accept the terms and health-data consent first' } };
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const ctx = req.authContext;
      if (enforce && ctx && ctx.authMethod !== 'phone' && isUuid(ctx.userId)) {
        const gap = await signupGap(ctx.userId);
        if (gap) {
          res.status(403).json(gap === 'CONSENT_REQUIRED' ? consentRequired : { error: { code: 'ACCOUNT_INCOMPLETE', message: 'Finish creating your account first' } });
          return;
        }
      }
    } catch (err) {
      if (isBusy(err)) return next(err);
      res.status(403).json(consentRequired);
      return;
    }
    requireCompletedAccount(req, res, next);
  };
};
