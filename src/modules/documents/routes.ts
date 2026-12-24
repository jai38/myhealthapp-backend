import { auditUrlIssued } from '../audit/url-issued.js';
import { originalPurposeGuard } from '../access/acting-profile.js';
import { Router, Request, Response, NextFunction } from 'express';
import { DocumentService } from './document-service.js';
import { StorageKeyError } from '../storage/storage-keys.js';
import { requireUuidParams } from '../../middleware/ids.js';
import { isBusy } from '../../middleware/busy.js';
import { fieldErrors } from '../../middleware/validation.js';
import { z } from 'zod';

// T14-01: only these keys. Types and values are checked by the handlers, with their own messages.
const UploadIntentBody = z.object({ filename: z.unknown().optional(), mimeType: z.unknown().optional(), fileSizeBytes: z.unknown().optional() }).strict();
const ConfirmUploadBody = z.object({ storageKey: z.unknown().optional(), mimeType: z.unknown().optional(), clientChecksum: z.string().max(128).nullish() }).strict();

function refuseBody(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', fields: fieldErrors(error) } });
}

const getParamString = (param: string | string[] | undefined): string => {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
};

export function createDocumentRouter(documentService: DocumentService): Router {
  const router = Router();
  requireUuidParams(router, ['documentId']);

  // POST /upload-intent
  router.post('/upload-intent', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const body = UploadIntentBody.safeParse(req.body ?? {});
      if (!body.success) return refuseBody(res, body.error);
      const { filename, mimeType, fileSizeBytes } = req.body ?? {};
      if (!filename || !mimeType || !Number.isInteger(fileSizeBytes)) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'Missing required upload parameters: filename, mimeType, and numeric fileSizeBytes' },
        });
        return;
      }

      // L5: a text label of at most 255 characters, with control characters removed; anything else is refused.
      const cleanName = typeof filename === 'string' ? filename.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
      if (typeof mimeType !== 'string' || !cleanName || cleanName.length > 255) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'filename must be text of at most 255 characters, and mimeType text' } });
        return;
      }

      const patientProfileId = req.authContext!.patientProfileId;
      const intent = await documentService.initializeUpload(
        patientProfileId,
        cleanName,
        mimeType,
        fileSizeBytes
      );

      res.status(200).json({ data: intent });
      return;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Upload initialization failed';
      if (msg.includes('Unsupported MIME type') || msg.includes('exceeds') || msg.includes('greater than 0')) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: msg } });
        return;
      }
      next(err);
      return;
    }
  });

  // POST /confirm-upload
  // Production genuine pre-signed upload confirmation.
  // The client uploads bytes to the private storage URL directly, then calls this endpoint.
  // Missing uploaded bytes or absent storage object fails closed.
  router.post('/confirm-upload', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const body = ConfirmUploadBody.safeParse(req.body ?? {});
      if (!body.success) return refuseBody(res, body.error);
      const { storageKey, mimeType, clientChecksum } = req.body ?? {};
      if (!storageKey || typeof storageKey !== 'string') {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'storageKey is required' },
        });
        return;
      }

      const patientProfileId = req.authContext!.patientProfileId;

      const record = await documentService.confirmUpload(
        patientProfileId,
        storageKey,
        mimeType,
        clientChecksum ?? undefined
      );

      const duplicateOf = await documentService.findExactCopy(patientProfileId, record);
      res.status(201).json({ data: duplicateOf ? { ...record, duplicateOf } : record });
      return;
    } catch (err: unknown) {
      // A malformed key or another patient's key gets one fixed 404, whether or not the object
      // exists, so the reply reveals nothing about other patients (rule 4).
      if (err instanceof StorageKeyError) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Upload not found' } });
        return;
      }
      // 503 BUSY (with Retry-After) from the error handler: it can be sent again.
      if (isBusy(err)) return next(err);
      const msg = err instanceof Error ? err.message : 'Upload confirmation failed';
      if (
        msg.includes('Integrity check failed') ||
        msg.includes('File signature') ||
        msg.includes('Document validation failed') ||
        msg.includes('validation failed') ||
        msg.includes('Malformed') ||
        msg.includes('Uploaded object not found') ||
        msg.includes('empty (0 bytes)') ||
        msg.includes('expired') ||
        msg.includes('not found') ||
        msg.includes('exceeds') ||
        msg.includes('mismatch') ||
        msg.includes('consumed') ||
        msg.includes('in progress') ||
        msg.includes('rejected') ||
        msg.includes('Unsupported')
      ) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: msg } });
        return;
      }
      next(err);
      return;
    }
  });

  // GET /:documentId/signed-url
  router.get('/:documentId/signed-url', originalPurposeGuard, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const documentId = getParamString(req.params.documentId);
      if (!documentId) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'documentId is required' } });
        return;
      }

      const patientProfileId = req.authContext!.patientProfileId;
      const signedUrl = await documentService.getSignedPreviewUrl(patientProfileId, documentId);
      await auditUrlIssued({ userId: req.authContext!.userId, patientProfileId, resourceType: 'DOCUMENT', resourceId: documentId });
      res.status(200).json({ data: { signedUrl, expiresInSeconds: 900 } });
      return;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('Document not found') || msg.includes('Unauthorized') || msg.includes('Forbidden')) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Document not found' } });
        return;
      }
      next(err);
      return;
    }
  });

  // GET /
  router.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const patientProfileId = req.authContext!.patientProfileId;
      const docs = await documentService.listDocuments(patientProfileId);
      res.status(200).json({ data: docs });
      return;
    } catch (err) {
      next(err);
      return;
    }
  });

  return router;
}
