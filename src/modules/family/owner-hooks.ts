import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { FamilyAlerts } from './alerts.js';

/**
 * After a manager's successful schedule change (PUT /courses/:id/schedule) the owner is told: a bell item and a generic
 * push. The response is held until the item is written, so a client that sees the answer can rely on it. Runs after the
 * access guard has set the acting profile; it does nothing for the owner's own changes or for failed requests.
 */
export function notifyOwnerOfScheduleChange(alerts: Pick<FamilyAlerts, 'managerAction'>): RequestHandler {
  const route = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/schedule\/?$/i;
  return (req: Request, res: Response, next: NextFunction): void => {
    const m = req.method === 'PUT' ? route.exec(req.path) : null;
    if (!m) return next();
    const end = res.end.bind(res) as (...args: unknown[]) => Response;
    res.end = ((...args: unknown[]): Response => {
      const c = req.authContext;
      if (res.statusCode >= 200 && res.statusCode < 300 && c && c.access !== undefined && c.access !== 'OWNER') {
        res.end = end as typeof res.end;
        void alerts
          .managerAction(c.patientProfileId, c.userId, 'schedule_changed', { courseId: m[1]!.toLowerCase() })
          .catch(() => undefined)
          .finally(() => end(...args));
        return res;
      }
      return end(...args);
    }) as typeof res.end;
    next();
  };
}
