import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AccessLevel, GrantRole, PrismaClient } from '@prisma/client';
import { isUuid } from '../../middleware/ids.js';
import { compareVersions, parseVersion } from '../../middleware/app-gate.js';
import { runAsPatient } from '../persistence/patient-context.js';
import type { PatientAccessRepository } from './patient-access.js';
import { guardianAccessEnded } from '../family/age.js';

/**
 * The access guard for every patient-data route (Phase 12; it replaces requirePatientAccess).
 *
 * The profile a request acts on is named by the `X-Profile-Id` header, but the header is only a request: the server
 * decides from the verified token's user, on every request, with no cache (rule 3):
 *   - the user's own profile: the live OWNER row, as before;
 *   - any other profile: an ACTIVE grant of this user whose owner account (if the profile has one) is ACTIVE. A GUARDIAN
 *     grant counts only until the dependent's 18th birthday.
 * Anything else, including a malformed id and any error, is 404 with one body (rule 4). A removal is a committed row
 * update, so it takes effect on the next request whatever the token's age.
 */
export interface ActiveGrant {
  id: string;
  role: GrantRole;
  accessLevel: AccessLevel;
  /** The owner shares the conditions marked private with this manager (off unless the owner switched it on). Left out: not shared. */
  sharePrivateConditions?: boolean;
}

export interface GrantRepository {
  /** The user's ACTIVE grant on the profile, or null (also null when the profile's owner account is not ACTIVE). */
  findActive(userId: string, patientProfileId: string): Promise<ActiveGrant | null>;
}

export class PrismaGrantRepository implements GrantRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async findActive(userId: string, patientProfileId: string): Promise<ActiveGrant | null> {
    if (!isUuid(userId) || !isUuid(patientProfileId)) return null;
    const grant = await this.prisma.profileGrant.findFirst({
      where: { granteeUserId: userId, patientProfileId, status: 'ACTIVE' },
      select: { id: true, role: true, accessLevel: true, sharePrivateConditions: true, patientProfile: { select: { dateOfBirth: true, user: { select: { accountState: true } } } } },
    });
    if (!grant) return null;
    // A guardian's access ends on the 18th birthday (India date), checked here on every request, before any job has run.
    if (grant.role === 'GUARDIAN' && guardianAccessEnded(grant.patientProfile.dateOfBirth, this.now())) return null;
    // Managers lose access while the owner's account is deactivated or waiting for deletion.
    const owner = grant.patientProfile.user;
    if (owner && owner.accountState !== 'ACTIVE') return null;
    return { id: grant.id, role: grant.role, accessLevel: grant.accessLevel, sharePrivateConditions: grant.sharePrivateConditions };
  }
}

export interface ActingProfileOptions {
  /** FAMILY_PROFILES_ENABLED. Off: grants are not read, so only the user's own profile can be named. */
  enabled: boolean;
  /** From this app version a patient route without the header is 400 PROFILE_REQUIRED. Unset: never required. */
  requiredFromVersion?: string;
}

export const PROFILE_HEADER = 'X-Profile-Id';

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
}

/** The caller's choice of profile: absent, or the (lowercased) UUID; anything else is `invalid`. */
export function requestedProfile(req: Request): { present: false } | { present: true; id: string | null } {
  const raw = req.headers['x-profile-id'];
  if (raw === undefined) return { present: false };
  return { present: true, id: typeof raw === 'string' && isUuid(raw.trim()) ? raw.trim().toLowerCase() : null };
}

export function resolveActingProfile(
  owner: PatientAccessRepository,
  grants: GrantRepository,
  options: ActingProfileOptions,
): RequestHandler {
  const required = parseVersion(options.requiredFromVersion);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const ctx = req.authContext;
    if (!ctx) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      return;
    }
    try {
      const own = ctx.patientProfileId;
      const asked = requestedProfile(req);
      let target = own;
      if (!asked.present) {
        // A missing header acts on the caller's own profile (older builds), except from the family app version, where
        // it is a bug in the app and must not silently write to the wrong person.
        const sent = parseVersion(req.header('x-app-version'));
        if (options.enabled && required && sent && compareVersions(sent, required) >= 0) {
          res.status(400).json({ error: { code: 'PROFILE_REQUIRED', message: 'Say which profile this is for' } });
          return;
        }
      } else if (asked.id === null) {
        notFound(res);
        return;
      } else {
        target = asked.id;
      }

      let access: 'OWNER' | 'FULL' | 'VIEW';
      let grant: ActiveGrant | null = null;
      if (target.toLowerCase() === own.toLowerCase()) {
        if (!(await owner.hasAccess(ctx.userId, own))) {
          notFound(res);
          return;
        }
        access = 'OWNER';
      } else {
        grant = options.enabled ? await grants.findActive(ctx.userId, target) : null;
        if (!grant) {
          notFound(res);
          return;
        }
        access = grant.accessLevel;
      }

      // An adult manager sees the owner's private conditions only when the owner shared them (a guardian acts for a child
      // and sees everything; the owner always does). A grant that says nothing counts as not shared.
      const hidePrivateConditions = grant !== null && grant.role === 'MANAGER' && grant.sharePrivateConditions !== true;
      req.authContext = {
        ...ctx,
        ownProfileId: own,
        patientProfileId: target,
        actingUserId: ctx.userId,
        access,
        ...(grant ? { grantId: grant.id, grantRole: grant.role } : {}),
      };
      // The app checks this before it writes to a profile's cache.
      res.setHeader(PROFILE_HEADER, target);
      // Everything after the guard runs scoped to this patient and this user: Postgres row-level security returns only
      // this patient's rows, and app_set_scope refuses the pair unless the user is linked to it.
      runAsPatient(target, () => next(), ctx.userId, { hidePrivateConditions });
    } catch (err) {
      next(err);
    }
  };
}

/** Writes that stay open to a View-only viewer: they change only the viewer's own state (notification_user_states). */
export const VIEW_WRITE_ALLOWLIST: ReadonlyArray<{ method: 'POST'; path: RegExp; label: string }> = [
  // Recording that the Emergency card was shared (kept open on purpose for emergencies; it changes nothing in the record).
  { method: 'POST', path: /^\/patient\/emergency-card\/share\/?$/i, label: 'POST /patient/emergency-card/share' },
  { method: 'POST', path: /^\/notifications\/read-all\/?$/i, label: 'POST /notifications/read-all' },
  { method: 'POST', path: /^\/notifications\/[^/]+\/read\/?$/i, label: 'POST /notifications/:id/read' },
  { method: 'POST', path: /^\/notifications\/[^/]+\/dismiss\/?$/i, label: 'POST /notifications/:id/dismiss' },
];

/**
 * View only: after the guard, any method other than GET or HEAD is 403 VIEW_ONLY unless it is on the
 * allowlist above. Default deny: a new write route is refused for View-only until someone adds it there on purpose.
 * 403 is right here (the person can already see the profile), so nothing leaks.
 */
export function enforceAccessLevel(apiPrefix: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.authContext?.access !== 'VIEW') return next();
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const full = req.baseUrl + req.path;
    const path = full.toLowerCase().startsWith(apiPrefix.toLowerCase()) ? full.slice(apiPrefix.length) : full;
    if (VIEW_WRITE_ALLOWLIST.some((r) => r.method === req.method && r.path.test(path))) return next();
    res.status(403).json({ error: { code: 'VIEW_ONLY', message: 'You can view this profile but not change it' } });
  };
}

/**
 * Owner-only routes act on the login, never on a managed profile. They take no acting profile: an X-Profile-Id that is
 * not the caller's own (or not a UUID) is 404, whatever grants the caller holds. No header, or the caller's own, passes.
 */
export function ownerOnly(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const asked = requestedProfile(req);
    if (!asked.present) return next();
    const own = req.authContext?.patientProfileId;
    if (asked.id !== null && own && asked.id === own.toLowerCase()) return next();
    notFound(res);
  };
}

/**
 * Exports of a profile: the owner's own, or a dependent's by a guardian. A managed adult is not offered an export
 * (Mom exports her own), so an adult manager gets 404 here, whatever the access level.
 */
export const requireExportAccess: RequestHandler = (req, res, next) => {
  const ctx = req.authContext;
  if (ctx?.access === 'OWNER' || ctx?.grantRole === 'GUARDIAN') return next();
  notFound(res);
};

/**
 * Signed links for an original file (documents, record pages, a timeline source). `?purpose=` says what the app will do
 * with it: `view` (the default), or `share` / `save` for Share Original and Save to Files. A View-only manager can open a
 * document but not share or save it, so for them `share` and `save` are 403 VIEW_ONLY. An unknown purpose is 400.
 * (The link itself is the same short-lived signed link: the server can only hold the app to what it declares.)
 */
export const originalPurposeGuard: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  const raw = req.query.purpose;
  if (raw === undefined) return next();
  if (typeof raw !== 'string' || !['view', 'share', 'save'].includes(raw)) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: [{ field: 'purpose', message: 'purpose must be view, share or save' }] } });
    return;
  }
  if (raw !== 'view' && req.authContext?.access === 'VIEW') {
    res.status(403).json({ error: { code: 'VIEW_ONLY', message: 'With View only you can open this but not share or save it' } });
    return;
  }
  next();
};
