import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for health records. A row holds the account, an action code, a resource type and the
 * record (or item) id, and nothing else: never a title, a file name, a page, a value, a name or a crop box
 * (hard rule 8).
 */
export const RECORD_AUDIT = {
  CREATED: 'HEALTH_RECORD_CREATED',
  READING_DECLINED: 'HEALTH_RECORD_READING_DECLINED',
  RENAMED: 'HEALTH_RECORD_RENAMED',
  DELETED: 'HEALTH_RECORD_DELETED',
  RESTORED: 'HEALTH_RECORD_RESTORED',
  // Phase 5
  READING_QUEUED: 'HEALTH_RECORD_READING_QUEUED',
  READ: 'HEALTH_RECORD_READ',
  READING_FAILED: 'HEALTH_RECORD_READING_FAILED',
  TYPE_CONFIRMED: 'HEALTH_RECORD_TYPE_CONFIRMED',
  TYPE_CHANGED: 'HEALTH_RECORD_TYPE_CHANGED',
  SPLIT: 'HEALTH_RECORD_SPLIT',
  SAVED: 'HEALTH_RECORD_SAVED',
  NOT_MINE: 'HEALTH_RECORD_NOT_MINE',
  OPEN_SAVED: 'HEALTH_RECORD_OPEN_SAVED',
  GROUP_CONFIRMED: 'HEALTH_RECORD_GROUP_CONFIRMED',
  ITEM_CONFIRMED: 'HEALTH_RECORD_ITEM_CONFIRMED',
  ITEM_EDITED: 'HEALTH_RECORD_ITEM_EDITED',
  ITEM_UNABLE: 'HEALTH_RECORD_ITEM_UNABLE',
  ITEM_REMOVED: 'HEALTH_RECORD_ITEM_REMOVED',
  ITEM_RESTORED: 'HEALTH_RECORD_ITEM_RESTORED',
  ITEM_ADDED: 'HEALTH_RECORD_ITEM_ADDED',
} as const;

export type RecordAuditKind = keyof typeof RECORD_AUDIT;

const ITEM_KINDS: ReadonlySet<RecordAuditKind> = new Set(['ITEM_CONFIRMED', 'ITEM_EDITED', 'ITEM_UNABLE', 'ITEM_REMOVED', 'ITEM_RESTORED', 'ITEM_ADDED']);

/** Writes the audit row inside the caller's transaction, so a change and its audit row stand or fall together. */
export async function recordAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: RecordAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  await tx.auditEvent.create({
    data: {
      userId: target.userId,
      action: RECORD_AUDIT[target.kind],
      resourceType: ITEM_KINDS.has(target.kind) ? 'HEALTH_RECORD_ITEM' : 'HEALTH_RECORD',
      resourceId: target.resourceId,
      ...auditProfile(target.patientProfileId),
    },
  });
}
