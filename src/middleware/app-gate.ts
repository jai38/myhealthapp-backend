import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppStatusConfig } from '../modules/app-status/app-status.js';

/**
 * Phase 10 D11: app status is enforced on the server too. Both gates are mounted on the API prefix only, so `/healthz`
 * (the load balancer's probe) is never touched. `/app-status` is always answered: it is how the app learns it must
 * upgrade, or that maintenance is on.
 */

const APP_STATUS_PATH = '/app-status';

/** `x.y.z` or longer (`1.2.3-beta`): the first three numbers. Anything else is "no version" and is let through. */
export function parseVersion(raw: string | undefined): [number, number, number] | null {
  if (raw === undefined) return null;
  const m = /^\s*(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+][0-9A-Za-z.-]*)?\s*$/.exec(raw);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a is older than b. */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** With APP_MAINTENANCE on, every route under the prefix except /app-status answers 503 MAINTENANCE with the message. */
export function maintenanceGate(config: AppStatusConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.maintenance || req.path === APP_STATUS_PATH) return next();
    const message = config.maintenanceMessage?.trim() || 'Ayoreni is down for maintenance. Please try again shortly.';
    res.set('Cache-Control', 'no-store');
    res.set('Retry-After', '300');
    res.status(503).json({ error: { code: 'MAINTENANCE', message } });
  };
}

/**
 * A request that says (X-App-Version) it comes from a build older than APP_MIN_VERSION answers 426 UPGRADE_REQUIRED.
 * Not on /app-status or the webhooks. A missing or unreadable header is allowed: tests, scripts and older builds.
 */
export function upgradeGate(config: AppStatusConfig): RequestHandler {
  const min = parseVersion(config.minVersion);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!min || req.path === APP_STATUS_PATH || req.path === '/webhooks' || req.path.startsWith('/webhooks/')) return next();
    const sent = parseVersion(req.header('x-app-version'));
    if (!sent || compareVersions(sent, min) >= 0) return next();
    res.set('Cache-Control', 'no-store');
    res.status(426).json({
      error: { code: 'UPGRADE_REQUIRED', message: 'Please update Ayoreni to keep using it', details: { minVersion: config.minVersion } },
    });
  };
}
