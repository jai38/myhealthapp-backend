import type { Prisma } from '@prisma/client';
import { currentPatientContext } from '../persistence/patient-context.js';

/**
 * Audit action codes for the medicine engine (Plan v2 Phase 6). A row holds the account, an action code, a
 * resource type and the course or intake id, and nothing else: never a medicine name, a dose, a time, a reason or
 * a note (hard rule 8).
 */
export const MEDICINE_AUDIT = {
  COURSE_CREATED: ['COURSE_CREATED', 'COURSE'],
  COURSE_DETAILS_EDITED: ['COURSE_DETAILS_EDITED', 'COURSE'],
  COURSE_SCHEDULE_CHANGED: ['COURSE_SCHEDULE_CHANGED', 'COURSE'],
  COURSE_REMINDERS_CHANGED: ['COURSE_REMINDERS_CHANGED', 'COURSE'],
  COURSE_PAUSED: ['COURSE_PAUSED', 'COURSE'],
  COURSE_RESUMED: ['COURSE_RESUMED', 'COURSE'],
  COURSE_STOPPED: ['COURSE_STOPPED', 'COURSE'],
  COURSE_COMPLETED: ['COURSE_COMPLETED', 'COURSE'],
  COURSE_EXTENDED: ['COURSE_EXTENDED', 'COURSE'],
  COURSE_RESTARTED: ['COURSE_RESTARTED', 'COURSE'],
  COURSE_STARTED: ['COURSE_STARTED', 'COURSE'],
  COURSE_DELETED: ['COURSE_DELETED', 'COURSE'],
  MEDICINE_RECORDED: ['MEDICINE_RECORDED', 'COURSE'],
  INTAKE_RECORDED: ['INTAKE_RECORDED', 'INTAKE_ENTRY'],
  INTAKE_EDITED: ['INTAKE_EDITED', 'INTAKE_ENTRY'],
  INTAKE_DELETED: ['INTAKE_DELETED', 'INTAKE_ENTRY'],
} as const;

export type MedicineAuditKind = keyof typeof MEDICINE_AUDIT;

/** Writes the audit row inside the caller's transaction, so a change and its audit row stand or fall together. */
export async function recordMedicineAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: MedicineAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  const [action, resourceType] = MEDICINE_AUDIT[target.kind];
  // The profile the person acted on (the owner's own, or a managed one), so a manager's dose and course actions show in that owner's Activity.
  const patientProfileId = target.patientProfileId ?? currentPatientContext()?.patientProfileId;
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...(patientProfileId ? { patientProfileId } : {}) } });
}
