import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthError, AuthProviderAdapter } from './auth-adapter.js';
import { fieldErrors } from '../../middleware/validation.js';
import type { PatientProfileRepository } from './patient-profile-repository.js';
import { isKnownNotice } from '../legal/notices.js';
import { isUuid } from '../../middleware/ids.js';
import { clientIp } from '../phone-auth/routes.js';
import type { PhoneAuthService } from '../phone-auth/phone-auth-service.js';

// bcrypt only uses the first 72 bytes, so longer passwords would be silently truncated.
const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters long')
  .max(72, 'Password must be at most 72 characters long');

const signupSchema = z.object({
  email: z.string().email('Invalid email address').max(254),
  password: passwordSchema,
  fullName: z.string().max(200).optional(),
  // H3: the same terms and health-data consent a phone account gives, checked against the server's notice registry (EG-04).
  termsVersion: z.string().trim().min(1).max(40),
  healthDataConsentVersion: z.string().trim().min(1).max(40),
}).strict();

const loginSchema = z.object({
  email: z.string().email('Invalid email address').max(254),
  password: z.string().min(1, 'Password is required').max(1024),
}).strict();

const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required').max(512),
}).strict();
/** Sign-out always succeeds and must not be skipped over an extra key. */
const logoutSchema = refreshSchema.strip();

export interface AuthRouterOptions {
  /** Supplies fullName for GET /auth/me. Without it, fullName is left out. */
  patientProfileRepo?: PatientProfileRepository;
  /** Phone sign-in (Phase 5): refresh, logout and /me also serve phone sessions. */
  phoneAuth?: PhoneAuthService;
  /** T6-03: false answers 404 on POST /signup and /login (production). Default true. Refresh, logout and /me are unaffected. */
  emailSignIn?: boolean;
}

function sendRateLimited(res: Response, retryAfterSeconds: number): void {
  res.setHeader('Retry-After', String(Math.max(1, retryAfterSeconds)));
  res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.', details: { retryAfterSeconds } } });
}

function validationError(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: {
      code: 'VALIDATION_ERROR',
      message: error.issues.map((e) => e.message).join(', '),
      fields: fieldErrors(error),
    },
  });
}

export function createAuthRouter(
  authAdapter: AuthProviderAdapter,
  authMiddleware?: (req: Request, res: Response, next: NextFunction) => void,
  options: AuthRouterOptions = {},
): Router {
  const router = Router();

  if (options.emailSignIn === false) {
    router.post(['/signup', '/login'], (_req: Request, res: Response): void => {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    });
  }

  // POST /auth/signup
  // The response is identical whether or not the email is already registered.
  router.post('/signup', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        validationError(res, parsed.error);
        return;
      }

      const { email, password, fullName } = parsed.data;
      if (!isKnownNotice('TERMS', parsed.data.termsVersion) || !isKnownNotice('HEALTH_DATA', parsed.data.healthDataConsentVersion)) {
        res.status(400).json({ error: { code: 'UNKNOWN_NOTICE_VERSION', message: 'That notice version is not recognised. Update the app.' } });
        return;
      }
      // H3: attempt limits per address and per IP, before any work is done.
      const limit = await options.phoneAuth?.reserveEmailAuthTry('signup', email, clientIp(req));
      if (limit && !limit.ok) return sendRateLimited(res, limit.retryAfterSeconds);
      const result = await authAdapter.signUpWithEmail(email, password, fullName);
      if (result.session && isUuid(result.userId)) {
        await options.phoneAuth?.recordEmailSignupConsents(result.userId, { termsVersion: parsed.data.termsVersion, healthDataConsentVersion: parsed.data.healthDataConsentVersion });
      }

      const user: Record<string, unknown> = { email };
      if (result.session) {
        user.id = result.userId;
        user.patientProfileId = result.patientProfileId;
      }

      res.status(201).json({
        data: {
          user,
          ...(result.session ? { session: result.session } : {}),
          requiresVerification: result.requiresVerification,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /auth/login
  router.post('/login', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        validationError(res, parsed.error);
        return;
      }

      const { email, password } = parsed.data;
      // H3: 5 tries per address (then 30 minutes) and 20 per IP (then an hour); a right password clears the address counter.
      const limit = await options.phoneAuth?.reserveEmailAuthTry('login', email, clientIp(req));
      if (limit && !limit.ok) return sendRateLimited(res, limit.retryAfterSeconds);
      const session = await authAdapter.signInWithEmail(email, password);
      if (limit?.ok) await limit.clear();

      res.status(200).json({
        data: {
          user: {
            id: session.userId,
            email,
            patientProfileId: session.patientProfileId,
          },
          session,
        },
      });
    } catch (err: unknown) {
      if (err instanceof AuthError && err.code === 'INVALID_CREDENTIALS') {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Invalid email or password' },
        });
        return;
      }
      if (err instanceof AuthError && err.code === 'EMAIL_NOT_VERIFIED') {
        res.status(403).json({
          error: {
            code: 'EMAIL_NOT_VERIFIED',
            message: 'Please verify your email address before logging in. Check your inbox for the verification link.',
          },
        });
        return;
      }
      next(err);
    }
  });

  // POST /auth/refresh - rotates the refresh token; a reused token ends the whole session family
  router.post('/refresh', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) {
        validationError(res, parsed.error);
        return;
      }

      // Phone sessions first; a token that isn't one goes to the email adapter.
      const phone = options.phoneAuth ? await options.phoneAuth.refresh(parsed.data.refreshToken) : null;
      if (phone) {
        if (!phone.ok) {
          res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' } });
          return;
        }
        res.status(200).json({ data: { session: phone.session } });
        return;
      }

      const session = await authAdapter.refreshToken(parsed.data.refreshToken);
      res.status(200).json({ data: { session } });
    } catch (err: unknown) {
      if (err instanceof AuthError) {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Invalid or expired refresh token' },
        });
        return;
      }
      next(err);
    }
  });

  // POST /auth/logout - revokes the refresh-token family; always succeeds
  router.post('/logout', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const parsed = logoutSchema.safeParse(req.body);
      if (parsed.success) {
        const wasPhone = options.phoneAuth ? await options.phoneAuth.signOut(parsed.data.refreshToken) : false;
        if (!wasPhone) await authAdapter.signOut(parsed.data.refreshToken);
      }
      res.status(200).json({ data: { message: 'Signed out.' } });
    } catch (err) {
      next(err);
    }
  });

  if (authMiddleware) {
    // GET /auth/me
    router.get('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const { userId, email, patientProfileId, authMethod } = req.authContext!;
        // The patient's own name, looked up by the token's profile id. Left out when none was given.
        // Phone accounts have no email; they get their number and whether S03 is done instead.
        const phone = authMethod === 'phone' && options.phoneAuth ? await options.phoneAuth.accountSummary(userId) : null;
        const fullName =
          (phone?.profileComplete ? phone.profile?.fullName : undefined) ??
          (await options.patientProfileRepo?.findFullName(patientProfileId)) ??
          undefined;
        res.status(200).json({
          data: {
            userId,
            ...(email ? { email } : {}),
            patientProfileId,
            ...(fullName ? { fullName } : {}),
            ...(phone ? { phone: phone.phone, profileComplete: phone.profileComplete } : {}),
          },
        });
      } catch (err) {
        next(err);
      }
    });
  }

  return router;
}
