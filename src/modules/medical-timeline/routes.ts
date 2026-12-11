import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fieldErrors } from '../../middleware/validation.js';
import { isUuid } from '../../middleware/ids.js';
import { isRealDate } from '../medicines/time.js';
import { FILTER_TYPES } from './build.js';
import { TimelineError, type MedicalTimelineService } from './service.js';

const invalid = (res: Response, error: z.ZodError): void => {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
};

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof TimelineError) {
        res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) } });
        return;
      }
      next(err);
    }
  };
}

const who = (req: Request) => ({ pid: req.authContext!.patientProfileId });

/** `types=TESTS&types=VISITS` or `types=TESTS,VISITS`. */
const typesParam = z.preprocess(
  (v) => (v === undefined ? undefined : (Array.isArray(v) ? v : [v]).flatMap((x) => (typeof x === 'string' ? x.split(',') : [x])).filter((x) => x !== '')),
  z.array(z.enum(FILTER_TYPES)).max(FILTER_TYPES.length).optional(),
);

const ListQuery = z
  .object({
    types: typesParam,
    conditionId: z.string().max(100).optional(),
    needsChecking: z.enum(['true', 'false']).optional(),
    q: z.string().max(100).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate, 'Not a real date').optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(500).optional(),
  })
  .strict();
const NoQuery = z.object({}).strict();

/** Mounted at /medical-timeline behind the access guard. Identity is the token's; a foreign or malformed id is a 404. A view only: nothing here writes. */
export function createMedicalTimelineRouter(service: MedicalTimelineService): Router {
  const router = Router();

  router.get('/', handle(async (req, res) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    // A malformed condition id is answered like a missing one (rule 4).
    if (q.data.conditionId !== undefined && !isUuid(q.data.conditionId)) throw new TimelineError(404, 'NOT_FOUND', 'Not found');
    const { needsChecking, conditionId, ...rest } = q.data;
    res.status(200).json({
      data: await service.list(who(req).pid, { ...rest, ...(conditionId ? { conditionId: conditionId.toLowerCase() } : {}), ...(needsChecking === 'true' ? { needsChecking: true } : {}) }),
    });
  }));

  router.get('/entries/:entryId/preview', handle(async (req, res) => {
    const q = NoQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    res.status(200).json({ data: await service.preview(who(req).pid, String(req.params.entryId)) });
  }));

  return router;
}
