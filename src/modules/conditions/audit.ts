import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for medical conditions (Plan v2 Phase 9 T1). A row holds the account, an action code, a
 * resource type and an id, and nothing else: never a condition name, a wording, a note or a date (rule 8).
 */
export const CONDITION_AUDIT = {
  CREATED: ['CONDITION_CREATED', 'CONDITION'],
  UPDATED: ['CONDITION_UPDATED', 'CONDITION'],
  REMOVED: ['CONDITION_REMOVED', 'CONDITION'],
  RESTORED: ['CONDITION_RESTORED', 'CONDITION'],
  RECORD_LINKED: ['CONDITION_RECORD_LINKED', 'CONDITION'],
  RECORD_UNLINKED: ['CONDITION_RECORD_UNLINKED', 'CONDITION'],
  COURSE_LINKED: ['CONDITION_COURSE_LINKED', 'CONDITION'],
  COURSE_UNLINKED: ['CONDITION_COURSE_UNLINKED', 'CONDITION'],
  MERGED: ['CONDITION_MERGED', 'CONDITION'],
  MERGE_UNDONE: ['CONDITION_MERGE_UNDONE', 'CONDITION'],
  SUGGESTION_LINKED: ['CONDITION_SUGGESTION_LINKED', 'HEALTH_RECORD_ITEM'],
  SUGGESTION_ADDED: ['CONDITION_SUGGESTION_ADDED', 'HEALTH_RECORD_ITEM'],
  SUGGESTION_DISMISSED: ['CONDITION_SUGGESTION_DISMISSED', 'HEALTH_RECORD_ITEM'],
  SUGGESTION_RESTORED: ['CONDITION_SUGGESTION_RESTORED', 'HEALTH_RECORD_ITEM'],
  SUGGESTIONS_DISMISSED_ALL: ['CONDITION_SUGGESTIONS_DISMISSED_ALL', 'HEALTH_RECORD'],
} as const;

export type ConditionAuditKind = keyof typeof CONDITION_AUDIT;

export async function recordConditionAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: ConditionAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  const [action, resourceType] = CONDITION_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...auditProfile(target.patientProfileId) } });
}
