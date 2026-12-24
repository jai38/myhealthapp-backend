import { isIP } from 'node:net';
import crypto from 'node:crypto';
import express, { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { fieldErrors } from '../../middleware/validation.js';
import { PHONE_AUTH_LIMITS as L } from './limits.js';
import type { PhoneAuthService, SignInResult } from './phone-auth-service.js';
import type { OtpDelivery } from './phone-auth-store.js';
import { isUuid, sendIdNotFound } from '../../middleware/ids.js';
import { isKnownNotice, type NoticeKind } from '../legal/notices.js';
import { readIfMatch } from '../../middleware/if-match.js';

const uuid = z.string().uuid();
const version = z.string().trim().min(1).max(40);

const channel = z.enum(['WHATSAPP', 'SMS']);

// T14-01: every sign-in, recovery and change-of-number body takes only the keys listed here.
const RequestSchema = z.object({
  phone: z.string().max(32),
  installId: uuid,
  termsVersion: version,
  /** Optional; WhatsApp when left out (the earlier contract). SMS only as the backup. */
  channel: channel.optional(),
}).strict();

const DeviceSchema = z.object({
  installId: uuid,
  name: z.string().trim().min(1).max(80),
  platform: z.enum(['ios', 'android', 'web', 'other']),
  /** PR-04: the phone's model name, a label only. Cleaned and cut to 64 characters when stored. */
  model: z.string().max(256).nullish(),
}).strict();

const VerifySchema = z.object({
  requestId: uuid,
  code: z.string().regex(/^\d{6}$/, 'code must be 6 digits'),
  device: DeviceSchema,
}).strict();

const token = z.string().min(1).max(200);
const sixDigits = z.string().regex(/^\d{6}$/, 'code must be 6 digits');

const CurrentNumberRequestSchema = z.object({ installId: uuid, channel: channel.optional() }).strict();
/** Step 1 of a change of number is answered one of two ways: the code sent to the current number, or the recovery code. */
const CurrentVerifySchema = z
  .object({
    requestId: uuid.optional(),
    code: sixDigits.optional(),
    recoveryCode: z.string().min(1).max(64).optional(),
    /** Optional: adds a per-install limit on recovery-code tries. */
    installId: uuid.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const byCode = v.requestId !== undefined && v.code !== undefined;
    const byRecovery = v.recoveryCode !== undefined;
    if (byCode === byRecovery) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['recoveryCode'], message: 'Send { requestId, code } or { recoveryCode }, not both and not neither' });
    }
  });
const PhoneChangeRequestSchema = z.object({ changeToken: token, newPhone: z.string().max(32), installId: uuid, channel: channel.optional() }).strict();
const PhoneChangeConfirmSchema = z.object({ changeToken: token, requestId: uuid, code: sixDigits }).strict();

const RecoverStartSchema = z.object({ phone: z.string().max(32), recoveryCode: z.string().min(1).max(64), installId: uuid }).strict();
const RecoverCodeSchema = z.object({ recoveryToken: token, newPhone: z.string().max(32), installId: uuid, channel: channel.optional() }).strict();
const RecoverCompleteSchema = z.object({ recoveryToken: token, requestId: uuid, code: sixDigits, device: DeviceSchema }).strict();

/** Phase 10 D4: the single-use action token of a sign-in that found a deactivated or pending-deletion account. */
const ActionTokenSchema = z.object({ actionToken: z.string().min(1).max(200) }).strict();

const SecondFactorSchema = z.object({
  secondFactorToken: z.string().min(1).max(200),
  recoveryCode: z.string().min(1).max(64),
}).strict();

/** H1: replacing a recovery code needs the `changeToken` from a code sent to the current number. */
const RecoveryCodeCreateSchema = z.object({ changeToken: z.string().min(1).max(200).optional() }).strict();

export const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'SELF_DESCRIBE', 'PREFER_NOT_TO_SAY'] as const;

const AccountSchema = z
  .object({
    fullName: z.string().trim().min(1, 'Please enter your full name.').max(100),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD'),
    gender: z.enum(GENDERS),
    genderSelfDescription: z.string().trim().max(60).optional(),
    email: z.string().trim().email().max(254).optional(),
    healthDataConsentVersion: version,
    /** EG-01: optional opt-in to AI reading of documents. Left out or false: reading stays off. */
    aiReading: z.boolean().optional(),
  })
  // T1-22: as on PATCH, `patientProfileId` and any other unknown key is a 400.
  .strict()
  .superRefine((v, ctx) => {
    if (v.gender === 'SELF_DESCRIBE' && !v.genderSelfDescription) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['genderSelfDescription'], message: 'Required when gender is SELF_DESCRIBE' });
    }
  });

/** Phase 10 D7: only the keys sent change. `patientProfileId` and any other unknown key is a 400. */
const ProfilePatchSchema = z
  .object({
    fullName: z.string().trim().min(1, 'Please enter your full name.').max(100).optional(),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD').optional(),
    gender: z.enum(GENDERS).optional(),
    genderSelfDescription: z.string().trim().max(60).optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one field to change' });

const HealthConsentSchema = z.object({ version }).strict();
const EmptyBodySchema = z.object({}).strict();
const AiReadingSchema = z.object({ enabled: z.boolean() }).strict();

export function validationError(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) },
  });
}

/**
 * The client's IP for per-IP limits.
 *
 * Deployed (`CLIENT_IP_HEADER` set): read only that header, which the infrastructure overwrites on every request.
 * X-Forwarded-For is not used: an API Gateway HTTP API turns it into `Forwarded` and never passes it on. A missing or
 * malformed value falls back to the socket address, never to anything else the caller sent.
 *
 * Unset (local, tests): the X-Forwarded-For entry `TRUST_PROXY_HOPS` from the right, else the socket address.
 */
export function clientIp(req: Request, hops: number = env.TRUST_PROXY_HOPS, ipHeader: string | undefined = env.CLIENT_IP_HEADER): string {
  const socket = req.socket.remoteAddress || 'unknown';
  if (ipHeader) {
    const raw = req.headers[ipHeader];
    let value = (typeof raw === 'string' ? raw : '').trim();
    // CloudFront-Viewer-Address is "address:port", IPv6 included, so the port is what follows the last colon.
    if (ipHeader === 'cloudfront-viewer-address') value = value.replace(/:\d+$/, '');
    return isIP(value) ? value : socket;
  }
  const xff = req.headers['x-forwarded-for'];
  const header = Array.isArray(xff) ? xff.join(',') : xff;
  const entries = header?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  const picked = hops > 0 ? entries[Math.max(entries.length - hops, 0)] : undefined;
  return picked || socket;
}


type CodeRequestFailure = Exclude<Awaited<ReturnType<PhoneAuthService['requestCode']>>, { ok: true }>;

/** Sends the error reply shared by sign-in and phone-change code requests. */
export function sendCodeFailure(res: Response, result: CodeRequestFailure): void {
  switch (result.error) {
    case 'INVALID_PHONE':
      res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Enter a valid mobile number' } });
      return;
    case 'UNSUPPORTED_COUNTRY':
      res.status(422).json({ error: { code: 'COUNTRY_NOT_SUPPORTED', message: 'Numbers from this country are not supported yet' } });
      return;
    case 'PROOF_EXPIRED':
      res.status(410).json({ error: { code: 'CHANGE_TOKEN_EXPIRED', message: 'That step has expired. Start the change again.' } });
      return;
    case 'PROOF_NOT_FOUND':
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    case 'OTP_UNAVAILABLE':
      res.status(503).json({
        error: {
          code: 'OTP_UNAVAILABLE',
          message: 'Sign-in codes are not available yet',
          details: { smsAvailable: result.smsAvailable },
        },
      });
      return;
    case 'WHATSAPP_UNAVAILABLE':
      res.status(422).json({
        error: { code: 'WHATSAPP_UNAVAILABLE', message: 'This number is not on WhatsApp', details: { smsAvailable: result.smsAvailable } },
      });
      return;
    case 'SMS_UNAVAILABLE':
      res.status(422).json({ error: { code: 'SMS_UNAVAILABLE', message: 'SMS codes are not available for this number', details: { smsAvailable: false } } });
      return;
    default:
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many codes. Try again later.',
          details: { reason: result.reason, retryAfterSeconds: result.retryAfterSeconds },
        },
      });
  }
}

export function sendLocked(res: Response, retryAfterSeconds: number): void {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(429).json({ error: { code: 'LOCKED', message: 'Too many tries. Try again later.', details: { retryAfterSeconds } } });
}

export function codeRequestBody(result: { requestId: string; channel: string; smsAvailable: boolean }) {
  return {
    requestId: result.requestId,
    codeLength: L.codeLength,
    expiresInSeconds: L.codeTtlSeconds,
    resendAfterSeconds: L.resendAfterSeconds,
    channel: result.channel,
    smsAvailable: result.smsAvailable,
  };
}

type CodeAnswerFailure = {
  error: 'NOT_FOUND' | 'CODE_EXPIRED' | 'PROOF_EXPIRED' | 'PROOF_NOT_FOUND' | 'WRONG_CODE' | 'LOCKED' | 'PHONE_IN_USE';
  attemptsLeft?: number;
  retryAfterSeconds?: number;
};

/** The shared failure replies of the steps that check a code a signed-in phone was sent. */
function sendCodeAnswerFailure(res: Response, result: CodeAnswerFailure): void {
  switch (result.error) {
    case 'NOT_FOUND':
    case 'PROOF_NOT_FOUND':
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    case 'PROOF_EXPIRED':
      res.status(410).json({ error: { code: 'CHANGE_TOKEN_EXPIRED', message: 'That step has expired. Start the change again.' } });
      return;
    case 'WRONG_CODE':
      res.status(400).json({ error: { code: 'WRONG_CODE', message: 'That code is not right', details: { attemptsLeft: result.attemptsLeft } } });
      return;
    case 'LOCKED':
      return sendLocked(res, result.retryAfterSeconds ?? 0);
    default:
      res.status(410).json({ error: { code: 'CODE_EXPIRED', message: 'This code has expired. Ask for a new one.' } });
  }
}

function signInBody(result: SignInResult) {
  if (result.status === 'SIGNED_IN') {
    return {
      status: result.status,
      needsSecondFactor: false,
      isNewUser: result.isNewUser,
      profileComplete: result.profileComplete,
      ...(result.claimAvailable ? { claimAvailable: true } : {}),
      accessToken: result.session.accessToken,
      refreshToken: result.session.refreshToken,
      expiresAt: result.session.expiresAt,
      deviceId: result.session.deviceId,
      ...(result.recoveryCodeUsed ? { recoveryCodeUsed: true } : {}),
    };
  }
  if (result.status === 'SECOND_FACTOR_REQUIRED') {
    return {
      status: result.status,
      needsSecondFactor: true,
      secondFactorToken: result.secondFactorToken,
      methods: result.methods,
      expiresInSeconds: result.expiresInSeconds,
      withoutCode: result.withoutCode,
    };
  }
  if (result.status === 'REACTIVATE_REQUIRED' || result.status === 'RESTORE_REQUIRED') {
    // No session. `outcome` is the Phase 10 name; `status` keeps the one-discriminant shape of this reply.
    return {
      status: result.status,
      needsSecondFactor: false,
      outcome: result.status === 'RESTORE_REQUIRED' ? 'restore_required' : 'reactivate_required',
      actionToken: result.actionToken,
      expiresInSeconds: result.expiresInSeconds,
      ...(result.purgeAfter ? { purgeAfter: result.purgeAfter.toISOString() } : {}),
    };
  }
  return { status: result.status, needsSecondFactor: false };
}

/** EG-04: a version the server's notice registry doesn't list is refused, so a receipt never names a text we can't show. */
export function unknownNoticeVersion(res: Response, kind: NoticeKind, version: string): boolean {
  if (isKnownNotice(kind, version)) return false;
  res.status(400).json({ error: { code: 'UNKNOWN_NOTICE_VERSION', message: 'That notice version is not recognised. Update the app.', fields: [{ path: 'version', message: 'Unknown notice version' }] } });
  return true;
}

/** Public routes under /auth: request and verify a code, check delivery, complete the second factor. */
export function createPhoneAuthRouter(service: PhoneAuthService): Router {
  const router = Router();

  router.post('/otp/request', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RequestSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      if (unknownNoticeVersion(res, 'TERMS', parsed.data.termsVersion)) return;

      const result = await service.requestCode({ ...parsed.data, ip: clientIp(req) });
      if (!result.ok) return sendCodeFailure(res, result);
      res.status(200).json({
        data: {
          requestId: result.requestId,
          codeLength: L.codeLength,
          expiresInSeconds: L.codeTtlSeconds,
          resendAfterSeconds: L.resendAfterSeconds,
          channel: result.channel,
          smsAvailable: result.smsAvailable,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/otp/request/:requestId', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = String(req.params.requestId ?? '');
      const status = uuid.safeParse(requestId).success ? await service.deliveryStatus(requestId) : null;
      if (!status) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Code request not found' } });
        return;
      }
      res.status(200).json({ data: status });
    } catch (err) {
      next(err);
    }
  });

  router.post('/otp/verify', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = VerifySchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);

      const outcome = await service.verifyCode(parsed.data);
      if (outcome.ok) {
        res.status(200).json({ data: signInBody(outcome.result) });
        return;
      }
      if (outcome.error === 'WRONG_CODE') {
        res.status(400).json({
          error: { code: 'WRONG_CODE', message: 'That code is not right', details: { attemptsLeft: outcome.attemptsLeft } },
        });
        return;
      }
      if (outcome.error === 'LOCKED') {
        res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
        res.status(429).json({
          error: { code: 'LOCKED', message: 'Too many wrong codes. Ask for a new one.', details: { retryAfterSeconds: outcome.retryAfterSeconds } },
        });
        return;
      }
      res.status(410).json({ error: { code: 'CODE_EXPIRED', message: 'This code has expired. Ask for a new one.' } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/second-factor', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = SecondFactorSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);

      const outcome = await service.completeSecondFactor(parsed.data);
      if (outcome.ok) {
        res.status(200).json({ data: signInBody(outcome.result) });
        return;
      }
      if (outcome.error === 'WRONG_RECOVERY_CODE') {
        res.status(400).json({
          error: {
            code: 'WRONG_RECOVERY_CODE',
            message: 'That code doesn’t match',
            details: { attemptsLeft: outcome.attemptsLeft },
          },
        });
        return;
      }
      if (outcome.error === 'LOCKED') {
        if (outcome.retryAfterSeconds) res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
        res.status(429).json({
          error: {
            code: 'LOCKED',
            message: 'Too many wrong recovery codes. Sign in again.',
            ...(outcome.retryAfterSeconds ? { details: { retryAfterSeconds: outcome.retryAfterSeconds } } : {}),
          },
        });
        return;
      }
      res.status(410).json({ error: { code: 'CHALLENGE_EXPIRED', message: 'Sign in again' } });
    } catch (err) {
      next(err);
    }
  });

  // P02: recover an account on a new number with the recovery code (the old phone is lost).
  router.post('/recover/start', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RecoverStartSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.startRecovery({ oldPhone: parsed.data.phone, recoveryCode: parsed.data.recoveryCode, installId: parsed.data.installId, ip: clientIp(req) });
      res.setHeader('Cache-Control', 'no-store');
      if (result.ok) {
        res.status(200).json({ data: { recoveryToken: result.recoveryToken, expiresInSeconds: result.expiresInSeconds } });
        return;
      }
      if (result.error === 'INVALID_PHONE') {
        res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Enter a valid mobile number' } });
        return;
      }
      if (result.error === 'LOCKED') return sendLocked(res, result.retryAfterSeconds);
      // The same answer whether or not the number has an account.
      res.status(400).json({
        error: { code: 'RECOVERY_NO_MATCH', message: 'This recovery code doesn’t match', details: { attemptsLeft: result.attemptsLeft } },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/recover/request', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RecoverCodeSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.requestRecoveryCode({ ...parsed.data, ip: clientIp(req) });
      if (result.ok) {
        res.status(200).json({ data: codeRequestBody(result) });
        return;
      }
      if (result.error === 'PROOF_EXPIRED') {
        res.status(410).json({ error: { code: 'RECOVERY_EXPIRED', message: 'This recovery step has expired. Start again.' } });
        return;
      }
      if (result.error === 'SAME_NUMBER') {
        res.status(400).json({ error: { code: 'SAME_NUMBER', message: 'That is already the number on your account' } });
        return;
      }
      return sendCodeFailure(res, result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/recover/confirm', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RecoverCompleteSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.completeRecovery(parsed.data);
      if (result.ok) {
        // The new recovery code is in this reply only.
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
          data: {
            // The SIGNED_IN shape of /auth/otp/verify, plus the moved number and the NEW recovery code.
            status: 'SIGNED_IN',
            needsSecondFactor: false,
            isNewUser: false,
            profileComplete: result.profileComplete,
            accessToken: result.session.accessToken,
            refreshToken: result.session.refreshToken,
            expiresAt: result.session.expiresAt,
            deviceId: result.session.deviceId,
            recoveryCodeUsed: true,
            phone: result.phone,
            recoveryCode: result.recoveryCode,
            otherDevicesSignedOut: result.otherDevicesSignedOut,
          },
        });
        return;
      }
      if (result.error === 'WRONG_CODE') {
        res.status(400).json({ error: { code: 'WRONG_CODE', message: 'That code is not right', details: { attemptsLeft: result.attemptsLeft } } });
        return;
      }
      if (result.error === 'LOCKED') return sendLocked(res, result.retryAfterSeconds);
      if (result.error === 'PHONE_IN_USE') {
        res.status(409).json({ error: { code: 'PHONE_IN_USE', message: 'This number can’t be used' } });
        return;
      }
      if (result.error === 'RECOVERY_EXPIRED') {
        res.status(410).json({ error: { code: 'RECOVERY_EXPIRED', message: 'This recovery step has expired. Start again.' } });
        return;
      }
      res.status(410).json({ error: { code: 'CODE_EXPIRED', message: 'This code has expired. Ask for a new one.' } });
    } catch (err) {
      next(err);
    }
  });

  // Phase 10 D4: coming back is never silent. Each call needs the action token from a sign-in; the token is single use.
  const actionFailure = (res: Response, error: 'NOT_FOUND' | 'TOKEN_EXPIRED'): void => {
    if (error === 'TOKEN_EXPIRED') {
      res.status(410).json({ error: { code: 'ACTION_TOKEN_EXPIRED', message: 'This step has expired. Sign in again.' } });
      return;
    }
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  };
  for (const [path, kind] of [['/account/reactivate', 'REACTIVATE'], ['/account/restore', 'RESTORE']] as const) {
    router.post(path, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = ActionTokenSchema.safeParse(req.body);
        if (!parsed.success) return validationError(res, parsed.error);
        const result = await service.comeBack(kind, parsed.data.actionToken);
        if (!result.ok) return actionFailure(res, result.error);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
          data: {
            status: 'SIGNED_IN',
            needsSecondFactor: false,
            isNewUser: false,
            profileComplete: result.profileComplete,
            accessToken: result.session.accessToken,
            refreshToken: result.session.refreshToken,
            expiresAt: result.session.expiresAt,
            deviceId: result.session.deviceId,
            ...(result.recoveryCodeUsed ? { recoveryCodeUsed: true } : {}),
          },
        });
      } catch (err) {
        next(err);
      }
    });
  }

  router.post('/account/delete-instead', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ActionTokenSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.deleteInstead(parsed.data.actionToken);
      if (!result.ok) return actionFailure(res, result.error);
      res.status(200).json({ data: { accountState: 'PENDING_DELETION', purgeAfter: result.purgeAfter.toISOString() } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/account/keep-deletion', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ActionTokenSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.keepDeletion(parsed.data.actionToken);
      if (!result.ok) return actionFailure(res, result.error);
      res.status(200).json({ data: { accountState: 'PENDING_DELETION', ...(result.purgeAfter ? { purgeAfter: result.purgeAfter.toISOString() } : {}) } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** Routes under /auth that need a phone session: devices, recovery code, account (S03). */
export function createPhoneAccountRouter(
  service: PhoneAuthService,
  authMiddleware: (req: Request, res: Response, next: NextFunction) => void,
  /** Phase 10 D3: the "Deletion waiting for your file" banner, from the export service. */
  deletionWaiting?: (userId: string) => Promise<{ exportId: string } | null>,
): Router {
  const router = Router();

  const phoneOnly = (req: Request, res: Response, next: NextFunction): void => {
    if (req.authContext?.authMethod !== 'phone') {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    next();
  };

  router.get('/devices', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = req.authContext!;
      res.status(200).json({ data: await service.listDevices(ctx.userId, ctx.deviceId!) });
    } catch (err) {
      next(err);
    }
  });

  // PR-04: sign out every other phone, never this one.
  router.post('/devices/revoke-others', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = req.authContext!;
      res.status(200).json({ data: { revoked: await service.revokeOtherDevices(ctx.userId, ctx.deviceId!) } });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/devices/:deviceId', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const deviceId = String(req.params.deviceId ?? '');
      if (!isUuid(deviceId)) {
        sendIdNotFound(res, 'NOT_FOUND', 'Device not found');
        return;
      }
      // Another user's device, or one already removed, is "not found" (rule 4).
      if (!(await service.revokeDevice(req.authContext!.userId, deviceId))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Device not found' } });
        return;
      }
      res.status(200).json({ data: { revoked: true } });
    } catch (err) {
      next(err);
    }
  });

  // Change of phone number. P01: first prove it is you (a code to the current number, or the recovery code),
  // then a code to the new number.
  router.post('/phone-change/current/request', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = CurrentNumberRequestSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const result = await service.requestCurrentNumberCode({ userId: req.authContext!.userId, ...parsed.data, ip: clientIp(req) });
      if (result.ok) {
        res.status(200).json({ data: codeRequestBody(result) });
        return;
      }
      return sendCodeFailure(res, result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/phone-change/current/verify', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = CurrentVerifySchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const ctx = req.authContext!;
      const body = parsed.data;
      if (body.recoveryCode === undefined) {
        const result = await service.confirmCurrentNumberCode({ userId: ctx.userId, deviceId: ctx.deviceId!, requestId: body.requestId!, code: body.code! });
        if (result.ok) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(200).json({ data: { changeToken: result.proofToken, expiresInSeconds: result.expiresInSeconds } });
          return;
        }
        return sendCodeAnswerFailure(res, result);
      }
      const result = await service.proveWithRecoveryCode({
        userId: ctx.userId,
        deviceId: ctx.deviceId!,
        recoveryCode: body.recoveryCode,
        installId: body.installId,
        ip: clientIp(req),
      });
      if (result.ok) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ data: { changeToken: result.proofToken, expiresInSeconds: result.expiresInSeconds } });
        return;
      }
      if (result.error === 'NO_RECOVERY_CODE') {
        res.status(409).json({ error: { code: 'NO_RECOVERY_CODE', message: 'This account has no recovery code' } });
        return;
      }
      if (result.error === 'RECOVERY_CODE_TOO_NEW') {
        res.status(409).json({ error: { code: 'RECOVERY_CODE_TOO_NEW', message: 'A recovery code made in the last 24 hours can’t be used here yet. Use a code sent to your number.' } });
        return;
      }
      if (result.error === 'LOCKED') return sendLocked(res, result.retryAfterSeconds);
      res.status(400).json({
        error: { code: 'WRONG_RECOVERY_CODE', message: 'That recovery code doesn’t match', details: { attemptsLeft: result.attemptsLeft } },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/phone-change/request', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = PhoneChangeRequestSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const ctx = req.authContext!;
      const result = await service.requestPhoneChange({
        userId: ctx.userId,
        deviceId: ctx.deviceId!,
        proofToken: parsed.data.changeToken,
        newPhone: parsed.data.newPhone,
        installId: parsed.data.installId,
        channel: parsed.data.channel,
        ip: clientIp(req),
      });
      if (result.ok) {
        res.status(200).json({ data: codeRequestBody(result) });
        return;
      }
      if (result.error === 'SAME_NUMBER') {
        res.status(400).json({ error: { code: 'SAME_NUMBER', message: 'That is already your number' } });
        return;
      }
      return sendCodeFailure(res, result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/phone-change/confirm', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = PhoneChangeConfirmSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const ctx = req.authContext!;
      const result = await service.confirmPhoneChange({ userId: ctx.userId, deviceId: ctx.deviceId!, proofToken: parsed.data.changeToken, requestId: parsed.data.requestId, code: parsed.data.code });
      if (result.ok) {
        // A new recovery code (when the old one was the proof) is in this reply only.
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
          data: {
            phone: result.phone,
            otherDevicesSignedOut: result.otherDevicesSignedOut,
            recoveryCodeUsed: Boolean(result.recoveryCode),
            ...(result.recoveryCode ? { recoveryCode: result.recoveryCode } : {}),
          },
        });
        return;
      }
      if (result.error === 'PHONE_IN_USE') {
        res.status(409).json({ error: { code: 'PHONE_IN_USE', message: 'Another account uses this number' } });
        return;
      }
      return sendCodeAnswerFailure(res, result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/recovery-code', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RecoveryCodeCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return validationError(res, parsed.error);
      const ctx = req.authContext!;
      const made = await service.createRecoveryCode(ctx.userId, ctx.deviceId!, parsed.data.changeToken);
      if (!made.ok) {
        if (made.error === 'PROOF_REQUIRED') {
          res.status(403).json({ error: { code: 'FRESH_PROOF_REQUIRED', message: 'Confirm a code sent to your current number first' } });
          return;
        }
        return sendCodeAnswerFailure(res, made as { ok: false; error: 'PROOF_NOT_FOUND' | 'PROOF_EXPIRED' });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({ data: { recoveryCode: made.code } });
    } catch (err) {
      next(err);
    }
  });

  // A02 / PR-04: "I've saved my recovery code".
  router.post('/recovery-code/confirm', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const view = await service.confirmRecoveryCode(req.authContext!.userId);
      if (!view) {
        res.status(409).json({ error: { code: 'NO_RECOVERY_CODE', message: 'There is no recovery code to confirm' } });
        return;
      }
      res.status(200).json({ data: { confirmed: true, ...view } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/account', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const summary = await service.accountDetails(req.authContext!.userId);
      if (!summary) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
        return;
      }
      const p = summary.profile;
      const placeholder = !summary.profileComplete;
      const waiting = deletionWaiting ? await deletionWaiting(req.authContext!.userId) : null;
      res.status(200).json({
        data: {
          phone: summary.phone,
          profileComplete: summary.profileComplete,
          hasRecoveryCode: summary.hasRecoveryCode,
          recoveryCode: summary.recoveryCode,
          accountState: summary.accountState,
          aiReading: summary.aiReading,
          supportReference: summary.supportReference,
          ...(summary.claimAvailable ? { claimAvailable: true } : {}),
          ...(summary.healthDataConsent ? { healthDataConsent: summary.healthDataConsent } : {}),
          ...(summary.termsConsent ? { termsConsent: summary.termsConsent } : {}),
          ...(waiting ? { deletionWaiting: waiting } : {}),
          ...(p && !placeholder
            ? {
                fullName: p.fullName,
                dateOfBirth: p.dateOfBirth,
                gender: p.gender,
                ...(p.genderSelfDescription ? { genderSelfDescription: p.genderSelfDescription } : {}),
                ...(p.contactEmail ? { email: p.contactEmail } : {}),
                updatedAt: p.updatedAt.toISOString(),
              }
            : {}),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // T01-23: an email session finishes its account here too (date of birth, 18 or over), or it never reaches health data.
  router.put('/account', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = AccountSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      if (unknownNoticeVersion(res, 'HEALTH_DATA', parsed.data.healthDataConsentVersion)) return;
      const outcome = await service.completeAccount(req.authContext!.userId, parsed.data);
      if (!outcome.ok && outcome.error === 'UNDER_18') {
        res.status(422).json({ error: { code: 'UNDER_18', message: 'You need to be 18 or older to create an account' } });
        return;
      }
      if (!outcome.ok) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid date of birth',
            fields: [{ path: 'dateOfBirth', message: 'Not a real date, or in the future' }],
          },
        });
        return;
      }
      res.status(200).json({ data: { profileComplete: true } });
    } catch (err) {
      next(err);
    }
  });

  // Phase 10 D7: change details with no consent side effect.
  router.patch('/account/profile', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ProfilePatchSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      const outcome = await service.patchProfile(req.authContext!.userId, parsed.data, readIfMatch(req));
      if (outcome.ok) {
        const p = outcome.profile;
        res.status(200).json({
          data: {
            fullName: p.fullName,
            dateOfBirth: p.dateOfBirth,
            gender: p.gender,
            ...(p.genderSelfDescription ? { genderSelfDescription: p.genderSelfDescription } : {}),
            ...(p.contactEmail ? { email: p.contactEmail } : {}),
            // D15: send this back as If-Match on the next change.
            updatedAt: p.updatedAt.toISOString(),
          },
        });
        return;
      }
      switch (outcome.error) {
        case 'UNDER_18':
          res.status(422).json({ error: { code: 'UNDER_18', message: 'You need to be 18 or older to have an account' } });
          return;
        case 'INVALID_DATE_OF_BIRTH':
          res.status(400).json({
            error: { code: 'VALIDATION_ERROR', message: 'Invalid date of birth', fields: [{ path: 'dateOfBirth', message: 'Not a real date, or in the future' }] },
          });
          return;
        case 'SELF_DESCRIPTION_REQUIRED':
          res.status(400).json({
            error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: [{ path: 'genderSelfDescription', message: 'Required when gender is SELF_DESCRIBE' }] },
          });
          return;
        case 'PROFILE_INCOMPLETE':
          res.status(403).json({ error: { code: 'ACCOUNT_INCOMPLETE', message: 'Finish creating your account first' } });
          return;
        default:
          res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/account/consents/health-data', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = HealthConsentSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      if (unknownNoticeVersion(res, 'HEALTH_DATA', parsed.data.version)) return;
      res.status(200).json({ data: { healthDataConsent: await service.grantHealthDataConsent(req.authContext!.userId, parsed.data.version) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/account/consents/health-data/withdraw', authMiddleware, phoneOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EmptyBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) return validationError(res, parsed.error);
      const done = await service.withdrawHealthDataConsent(req.authContext!.userId);
      if (!done.ok) {
        res.status(401).json({ error: { code: 'ACCOUNT_INACTIVE', message: 'This account is not active' } });
        return;
      }
      res.status(200).json({ data: { accountState: 'DEACTIVATED', purgeAfter: done.purgeAfter.toISOString() } });
    } catch (err) {
      next(err);
    }
  });

  router.put('/account/ai-reading', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = AiReadingSchema.safeParse(req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      res.status(200).json({ data: { aiReading: await service.setAiReading(req.authContext!.userId, parsed.data.enabled) } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/**
 * Meta's webhook for message statuses. Mounted before the JSON parser: the signature covers the raw
 * bytes. GET is Meta's one-time verification; POST carries statuses, signed with the app secret.
 */
export function createWhatsAppWebhookRouter(
  service: PhoneAuthService,
  config: { appSecret?: string; verifyToken?: string },
): Router {
  const router = Router();

  router.get('/', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (
      mode === 'subscribe' &&
      typeof token === 'string' &&
      config.verifyToken &&
      safeEqual(token, config.verifyToken) &&
      typeof challenge === 'string' &&
      /^[\w-]{1,200}$/.test(challenge)
    ) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Verification failed' } });
  });

  router.post('/', express.raw({ type: '*/*', limit: '256kb' }), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signature = req.headers['x-hub-signature-256'];
      if (!config.appSecret || typeof signature !== 'string' || !validSignature(raw, signature, config.appSecret)) {
        res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Bad signature' } });
        return;
      }
      let payload: any;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        res.status(400).json({ error: { code: 'INVALID_JSON', message: 'The request body is not valid JSON' } });
        return;
      }
      for (const status of extractStatuses(payload)) {
        await service.recordDelivery(status.id, status.delivery);
      }
      // Meta retries anything but 200; unknown message ids are ignored.
      res.status(200).json({ data: { received: true } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function validSignature(raw: Buffer, header: string, appSecret: string): boolean {
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
  return safeEqual(header, expected);
}

/** Message statuses in a Meta webhook payload, mapped to our delivery states. */
export function extractStatuses(payload: any): Array<{ id: string; delivery: OtpDelivery }> {
  const out: Array<{ id: string; delivery: OtpDelivery }> = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      for (const s of Array.isArray(change?.value?.statuses) ? change.value.statuses : []) {
        if (typeof s?.id !== 'string') continue;
        let delivery: OtpDelivery | null = null;
        if (s.status === 'sent') delivery = 'SENT';
        else if (s.status === 'delivered' || s.status === 'read') delivery = 'DELIVERED';
        else if (s.status === 'failed') {
          const codes = (Array.isArray(s.errors) ? s.errors : []).map((e: any) => e?.code);
          delivery = codes.includes(131026) ? 'WHATSAPP_UNAVAILABLE' : 'FAILED';
        }
        if (delivery) out.push({ id: s.id, delivery });
      }
    }
  }
  return out;
}
