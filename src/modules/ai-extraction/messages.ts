import { z } from 'zod';
import { DOCUMENT_TYPES } from './document-types.js';

/**
 * Wire formats between the API and the reading worker (Plan v2 Phase 5, version 2).
 *
 * The worker has no database access, so the job message carries everything it needs to read the pages and
 * run the provider, and the result message carries everything the API needs to record the outcome. Both hold
 * identifiers only, except the result payload, which is the draft the API re-validates before storing. No
 * message is ever logged. Version 1 (the old extract-job format) is not understood and is left to dead-letter.
 */

const idString = z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);

export const FAILURE_CODES = ['PROVIDER_ERROR', 'TIMEOUT', 'RATE_LIMIT', 'UNREADABLE_FILE', 'INVALID_OUTPUT'] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const ReadingWorkMessageSchema = z.object({
  version: z.literal(2),
  readingId: idString,
  patientProfileId: idString,
  /** The confirmed type, or null to classify first. */
  requestedType: z.enum(DOCUMENT_TYPES).nullable(),
  pageCount: z.number().int().min(1).max(10),
  pageRange: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(),
  pages: z
    .array(z.object({ storageKey: z.string().min(1).max(300), mimeType: z.enum(['image/jpeg', 'image/png', 'application/pdf']) }))
    .min(1)
    .max(10),
});
export type ReadingWorkMessage = z.infer<typeof ReadingWorkMessageSchema>;

export const ReadingResultMessageSchema = z.discriminatedUnion('outcome', [
  z.object({
    version: z.literal(2),
    readingId: idString,
    patientProfileId: idString,
    outcome: z.literal('SUCCEEDED'),
    // Shape is checked by the API (ReadingOutputSchema and the normaliser) before it is stored.
    payload: z.unknown(),
  }),
  z.object({
    version: z.literal(2),
    readingId: idString,
    patientProfileId: idString,
    outcome: z.literal('FAILED'),
    failureCode: z.enum(FAILURE_CODES),
  }),
]);
export type ReadingResultMessage = z.infer<typeof ReadingResultMessageSchema>;

/** Sender side seen by the reading service. */
export interface ReadingDispatcher {
  dispatch(message: ReadingWorkMessage): Promise<void>;
}
