import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for reconcile and tasks (Plan v2 Phase 7). A row holds the account, an action code, a resource
 * type and an id (the record, line, course or task), and nothing else: never a medicine name, a dose, a time, a reason
 * or a task title (hard rule 8).
 */
export const RECONCILE_AUDIT = {
  CONFIRMED: ['RECONCILE_CONFIRMED', 'HEALTH_RECORD'],
  LINKED: ['RECONCILE_LINKED', 'RECORD_ITEM'],
  KEPT: ['RECONCILE_KEPT_EXISTING', 'RECORD_ITEM'],
  TRACKED: ['RECONCILE_TRACKED', 'RECORD_ITEM'],
  CHANGED: ['RECONCILE_CHANGED', 'RECORD_ITEM'],
  RESTARTED: ['RECONCILE_RESTARTED', 'RECORD_ITEM'],
  NEW_COURSE: ['RECONCILE_NEW_COURSE', 'RECORD_ITEM'],
  RECORDED_ONLY: ['RECONCILE_RECORDED_ONLY', 'RECORD_ITEM'],
  DECIDED_LATER: ['RECONCILE_DECIDED_LATER', 'RECORD_ITEM'],
  STOPPED: ['RECONCILE_STOPPED', 'RECORD_ITEM'],
  PAUSED: ['RECONCILE_PAUSED', 'RECORD_ITEM'],
  CURRENT_USE_ANSWERED: ['RECONCILE_CURRENT_USE_ANSWERED', 'RECORD_ITEM'],
  TASK_ADDED: ['TASK_ADDED', 'TASK'],
  TASK_LINKED: ['TASK_LINKED', 'TASK'],
  TASK_CANCELLED: ['TASK_CANCELLED', 'TASK'],
} as const;

export type ReconcileAuditKind = keyof typeof RECONCILE_AUDIT;

/** Writes the audit row inside the caller's transaction, so a change and its audit row stand or fall together. */
export async function recordReconcileAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: ReconcileAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  const [action, resourceType] = RECONCILE_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...auditProfile(target.patientProfileId) } });
}
