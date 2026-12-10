import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for health records. A row holds the account, an action code, a resource type and
 * the record id, and nothing else: never a title, a file name or a page (hard rule 8).
 */
export const RECORD_AUDIT = {
  CREATED: 'HEALTH_RECORD_CREATED',
  RENAMED: 'HEALTH_RECORD_RENAMED',
  DELETED: 'HEALTH_RECORD_DELETED',
} as const;

export type RecordAuditKind = keyof typeof RECORD_AUDIT;

/** Writes the audit row inside the caller's transaction, so a change and its audit row stand or fall together. */
export async function recordAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: RecordAuditKind; resourceId: string },
): Promise<void> {
  await tx.auditEvent.create({
    data: { userId: target.userId, action: RECORD_AUDIT[target.kind], resourceType: 'HEALTH_RECORD', resourceId: target.resourceId },
  });
}
