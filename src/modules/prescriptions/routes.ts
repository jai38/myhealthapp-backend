import { Router, Request, Response, NextFunction } from 'express';
import { PrescriptionService } from './prescription-service.js';
import { requireUuidParams } from '../../middleware/ids.js';

const getParamString = (param: string | string[] | undefined): string => {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
};

export function createPrescriptionRouter(prescriptionService: PrescriptionService): Router {
  const router = Router();
  requireUuidParams(router, ['prescriptionId']);

  // GET /timeline (retrieves verified medical timeline events)
  router.get('/timeline', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const patientProfileId = req.authContext!.patientProfileId;
      const events = await prescriptionService.getTimelineEvents(patientProfileId);
      res.status(200).json({ data: events });
      return;
    } catch (err) {
      next(err);
      return;
    }
  });

  // GET /:prescriptionId (retrieves confirmed prescription)
  router.get('/:prescriptionId', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const prescriptionId = getParamString(req.params.prescriptionId);
      if (!prescriptionId) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'prescriptionId is required' } });
        return;
      }

      const patientProfileId = req.authContext!.patientProfileId;
      const result = await prescriptionService.getPrescription(patientProfileId, prescriptionId);
      res.status(200).json({ data: result });
      return;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('Prescription not found')) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Prescription not found' } });
        return;
      }
      next(err);
      return;
    }
  });

  return router;
}
