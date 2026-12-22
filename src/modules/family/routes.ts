import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { PHONE_AUTH_LIMITS as L } from '../phone-auth/limits.js';
import { clientIp } from '../phone-auth/routes.js';
import type { FamilyService } from './service.js';
import { FamilyError } from './errors.js';
import { OWNER_RELATIONSHIPS, REQUESTER_RELATIONSHIPS } from './service.js';
import { isKnownNotice } from '../legal/notices.js';

type Auth = (req: Request, res: Response, next: NextFunction) => void;

const uuid = z.string().uuid();
const code = z.string().regex(/^\d{6}$/, 'code must be 6 digits');
/** T2-04 (EG-04): a family consent receipt cites a notice version the server's registry lists. */
const notice = z.string().trim().min(1).max(40).refine((v) => isKnownNotice('FAMILY_ACCESS', v), { message: 'Unknown notice version' });
const channel = z.enum(['WHATSAPP', 'SMS']);
const level = z.enum(['FULL', 'VIEW']);
const GENDERS = ['MALE', 'FEMALE', 'OTHER', 'SELF_DESCRIBE', 'PREFER_NOT_TO_SAY'] as const;

/** Requester side only ("What do you call them?" / "How are they related to you?"): never shown to the owner. */
const displayName = z.string().trim().min(1).max(60);
const requesterRelationship = z.enum(REQUESTER_RELATIONSHIPS);
const RequestSchema = z.object({ phone: z.string().max(32), accessLevel: level, displayName: displayName.optional(), relationship: requesterRelationship.optional() }).strict();
const CodeRequestSchema = z.object({ installId: uuid, channel: channel.optional() }).strict();
const relationship = z.enum(OWNER_RELATIONSHIPS);
const ConsentSchema = z
  .object({
    requestId: uuid,
    code,
    noticeVersion: notice,
    /** The adult may allow less than was asked for, never more. */
    accessLevel: level.optional(),
    /** Optional label for the person, kept on the owner's side only: Child, Partner, Sibling, Other. */
    relationship: relationship.optional(),
    /** A guardian accepting an invitation ticks the same parental declaration as the first guardian. */
    guardianDeclaration: z.literal(true).optional(),
  })
  .strict();
const DeclineSchema = z.object({ blockNumber: z.boolean().optional() }).strict();
const LevelSchema = z
  .object({ accessLevel: level.optional(), relationship: relationship.nullable().optional(), sharePrivateConditions: z.boolean().optional(), requestId: uuid.optional(), code: code.optional() })
  .strict()
  .refine((v) => v.accessLevel !== undefined || v.relationship !== undefined || v.sharePrivateConditions !== undefined, { message: 'Send accessLevel, relationship or sharePrivateConditions' });
const DecisionSchema = z.object({ decision: z.enum(['KEEP', 'REMOVE']), accessLevel: level.optional() }).strict();
/** Four switches, or (older apps) one level. Not both. */
const AlertSchema = z
  .object({
    alertLevel: z.enum(['ALL', 'CRITICAL_ONLY', 'NONE']).optional(),
    medicineReminders: z.boolean().optional(),
    dosesNotConfirmed: z.boolean().optional(),
    recordsToCheck: z.boolean().optional(),
    emergencyCardReview: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one switch' })
  .refine((v) => v.alertLevel === undefined || Object.keys(v).length === 1, { message: 'Send alertLevel or the switches, not both' });
const ChildSchema = z
  .object({
    fullName: z.string().trim().min(1, 'Please enter their full name.').max(100),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD'),
    gender: z.enum(GENDERS),
    genderSelfDescription: z.string().trim().max(60).optional(),
    /** The guardian's declaration that they are the child's parent or legal guardian and consent to this profile. */
    guardianDeclaration: z.literal(true),
    noticeVersion: notice,
    requestId: uuid,
    code,
    displayName: displayName.optional(),
    relationship: requesterRelationship.optional(),
  })
  .strict()
  .refine((v) => v.gender !== 'SELF_DESCRIBE' || !!v.genderSelfDescription, { path: ['genderSelfDescription'], message: 'Required when gender is SELF_DESCRIBE' });
const PhoneSchema = z.object({ phone: z.string().max(32) }).strict();
const AiSchema = z.object({ enabled: z.boolean() }).strict();
const ClaimSchema = z
  .object({
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD'),
    /** The one-time code the guardian was shown when the handover started. */
    handoverCode: z.string().trim().max(32).optional(),
  })
  .strict();

const REPLY = "If they use Ayoreni, they'll get a request. Otherwise you can send an invite.";

function bad(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof FamilyError) {
        if (err.code === 'LOCKED' || err.code === 'RATE_LIMITED') res.setHeader('Retry-After', String(err.details?.retryAfterSeconds ?? 60));
        res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
        return;
      }
      next(err);
    }
  };
}

function codeFailure(res: Response, r: { ok: false; error: string; smsAvailable?: boolean; retryAfterSeconds?: number; reason?: string }): void {
  switch (r.error) {
    case 'INVALID_PHONE':
      res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Enter a valid mobile number' } });
      return;
    case 'OTP_UNAVAILABLE':
      res.status(503).json({ error: { code: 'OTP_UNAVAILABLE', message: 'Codes are not available yet', details: { smsAvailable: r.smsAvailable } } });
      return;
    case 'WHATSAPP_UNAVAILABLE':
      res.status(422).json({ error: { code: 'WHATSAPP_UNAVAILABLE', message: 'This number is not on WhatsApp', details: { smsAvailable: r.smsAvailable } } });
      return;
    case 'SMS_UNAVAILABLE':
      res.status(422).json({ error: { code: 'SMS_UNAVAILABLE', message: 'SMS codes are not available for this number', details: { smsAvailable: false } } });
      return;
    default:
      res.setHeader('Retry-After', String(r.retryAfterSeconds ?? 60));
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many codes. Try again later.', details: { reason: r.reason, retryAfterSeconds: r.retryAfterSeconds } } });
  }
}

const codeBody = (r: { requestId: string; channel: string; smsAvailable: boolean }) => ({
  requestId: r.requestId,
  codeLength: L.codeLength,
  expiresInSeconds: L.codeTtlSeconds,
  resendAfterSeconds: L.resendAfterSeconds,
  channel: r.channel,
  smsAvailable: r.smsAvailable,
});

/**
 * /family and /auth/claim. Phone sessions only, on the caller's own login (owner-only: an X-Profile-Id that is not the
 * caller's own is 404, done by `auth`). With FAMILY_PROFILES_ENABLED off every route is 404.
 */
export function createFamilyRouter(service: FamilyService, auth: Auth, enabled: () => boolean): { family: Router; claim: Router } {
  const gate: RequestHandler = (req, res, next) => {
    if (!enabled() || req.authContext?.authMethod !== 'phone') {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    next();
  };
  const me = (req: Request) => req.authContext!.userId;
  const router = Router();
  const g = (req: Request) => String(req.params.grantId ?? '');

  router.use(auth, gate);

  // ---- adult consent
  router.post('/requests', handle(async (req, res) => {
    const p = RequestSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const r = await service.requestAccess(me(req), p.data);
    // The same body whether or not the number is registered.
    res.status(202).json({ data: { requestId: r.requestId, status: 'REQUEST_RECEIVED', message: REPLY, shareText: r.shareText } });
  }));
  router.get('/requests/incoming', handle(async (req, res) => {
    res.status(200).json({ data: await service.incoming(me(req)) });
  }));
  router.post('/requests/:grantId/consent/code', handle(async (req, res) => {
    const p = CodeRequestSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const r = await service.sendConsentCode(me(req), g(req), { ...p.data, ip: clientIp(req) });
    if (!r.ok) return codeFailure(res, r);
    res.status(200).json({ data: codeBody(r) });
  }));
  router.post('/requests/:grantId/consent', handle(async (req, res) => {
    const p = ConsentSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.consent(me(req), g(req), p.data) });
  }));
  router.post('/requests/:grantId/decline', handle(async (req, res) => {
    const p = DeclineSchema.safeParse(req.body ?? {});
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.decline(me(req), g(req), p.data) });
  }));
  router.delete('/requests/:requestId', handle(async (req, res) => {
    res.status(200).json({ data: await service.cancelInvite(me(req), String(req.params.requestId ?? '')) });
  }));
  // Resend: 2 days after the request was sent. The same reply whoever the number belongs to.
  router.post('/requests/:requestId/resend', handle(async (req, res) => {
    const r = await service.resendInvite(me(req), String(req.params.requestId ?? ''));
    res.status(202).json({ data: { requestId: r.requestId, status: 'REQUEST_RECEIVED', message: REPLY, shareText: r.shareText, resendAvailableAt: r.resendAvailableAt } });
  }));

  // ---- numbers the caller blocked on Decline
  router.get('/blocked', handle(async (req, res) => {
    res.status(200).json({ data: await service.blockedNumbers(me(req)) });
  }));
  router.delete('/blocked/:blockId', handle(async (req, res) => {
    res.status(200).json({ data: await service.unblock(me(req), String(req.params.blockId ?? '')) });
  }));

  // ---- lists
  router.get('/managed', handle(async (req, res) => {
    res.status(200).json({ data: await service.managed(me(req)) });
  }));
  router.get('/access', handle(async (req, res) => {
    const pid = typeof req.query.profileId === 'string' ? req.query.profileId : undefined;
    res.status(200).json({ data: await service.accessList(me(req), pid) });
  }));
  router.get('/access/activity', handle(async (req, res) => {
    const limit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    res.status(200).json({ data: await service.activity(me(req), Number.isFinite(limit) ? limit : 50) });
  }));

  // ---- revoke, change
  router.delete('/access/:grantId', handle(async (req, res) => {
    res.status(200).json({ data: await service.removeAccess(me(req), g(req)) });
  }));
  router.patch('/access/:grantId', handle(async (req, res) => {
    const p = LevelSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.changeAccessLevel(me(req), g(req), p.data) });
  }));
  router.post('/access/:grantId/full-access/decline', handle(async (req, res) => {
    res.status(200).json({ data: await service.declineFullAccess(me(req), g(req)) });
  }));
  router.post('/access/:grantId/decision', handle(async (req, res) => {
    const p = DecisionSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.decide(me(req), g(req), p.data) });
  }));
  router.delete('/grants/:grantId', handle(async (req, res) => {
    res.status(200).json({ data: await service.stopManaging(me(req), g(req)) });
  }));
  router.patch('/grants/:grantId', handle(async (req, res) => {
    const p = AlertSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.setAlerts(me(req), g(req), p.data) });
  }));
  // A View-only manager asks the owner for Full access (the owner answers with a code).
  router.post('/grants/:grantId/full-access-request', handle(async (req, res) => {
    res.status(202).json({ data: await service.requestFullAccess(me(req), g(req)) });
  }));

  // ---- children
  router.post('/children/consent/code', handle(async (req, res) => {
    const p = CodeRequestSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const r = await service.sendChildConsentCode(me(req), { ...p.data, ip: clientIp(req) });
    if (!r.ok) return codeFailure(res, r);
    res.status(200).json({ data: codeBody(r) });
  }));
  router.post('/children', handle(async (req, res) => {
    const p = ChildSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const { guardianDeclaration: _d, ...rest } = p.data;
    res.status(201).json({ data: await service.createChild(me(req), rest) });
  }));
  router.post('/children/:profileId/guardians', handle(async (req, res) => {
    const p = PhoneSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const r = await service.inviteSecondGuardian(me(req), String(req.params.profileId ?? ''), p.data);
    res.status(202).json({ data: { requestId: r.requestId, status: 'REQUEST_RECEIVED', message: REPLY, shareText: r.shareText } });
  }));
  router.get('/children/:profileId/consent-receipt', handle(async (req, res) => {
    res.status(200).json({ data: await service.consentReceipt(me(req), String(req.params.profileId ?? '')) });
  }));
  router.put('/children/:profileId/ai-reading', handle(async (req, res) => {
    const p = AiSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    res.status(200).json({ data: await service.setChildAiReading(me(req), String(req.params.profileId ?? ''), p.data.enabled) });
  }));
  router.post('/children/:profileId/handover', handle(async (req, res) => {
    const p = PhoneSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const r = await service.startHandover(me(req), String(req.params.profileId ?? ''), p.data);
    // The code is shown here once, to the guardian who started the handover; it is never stored or returned again.
    res.status(202).json({ data: { requestId: r.requestId, status: 'REQUEST_RECEIVED', message: REPLY, shareText: r.shareText, handoverCode: r.handoverCode, expiresAt: r.expiresAt, claimableAfter: r.claimableAfter, claimableFrom: r.claimableFrom } });
  }));
  router.get('/children/:profileId/handover', handle(async (req, res) => {
    res.status(200).json({ data: await service.handoverStatus(me(req), String(req.params.profileId ?? '')) });
  }));
  router.delete('/children/:profileId/handover', handle(async (req, res) => {
    res.status(200).json({ data: await service.cancelHandover(me(req), String(req.params.profileId ?? '')) });
  }));
  router.post('/children/:profileId/handover/object', handle(async (req, res) => {
    res.status(200).json({ data: await service.objectToHandover(me(req), String(req.params.profileId ?? '')) });
  }));

  // ---- lifecycle
  router.get('/deletion-warning', handle(async (req, res) => {
    res.status(200).json({ data: await service.deletionWarning(me(req)) });
  }));

  // ---- POST /auth/claim: the young adult takes over the profile (mounted under /auth)
  const claim = Router();
  claim.post('/claim', auth, gate, handle(async (req, res) => {
    const p = ClaimSchema.safeParse(req.body);
    if (!p.success) return bad(res, p.error);
    const out = await service.claim(me(req), req.authContext!.deviceId!, p.data);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      data: { profileId: out.profileId, name: out.name, accessToken: out.session.accessToken, refreshToken: out.session.refreshToken, expiresAt: out.session.expiresAt, deviceId: out.session.deviceId },
    });
  }));

  return { family: router, claim };
}
