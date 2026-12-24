import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for readings, lab tests and units (Plan v2 Phase 9 T2). A row holds the account, an action code, a
 * resource type and an id, and nothing else: never a value, a unit, a test name, a note or a date (rule 8).
 */
export const MEASUREMENT_AUDIT = {
  CREATED: ['MEASUREMENT_CREATED', 'MEASUREMENT'],
  UPDATED: ['MEASUREMENT_UPDATED', 'MEASUREMENT'],
  DELETED: ['MEASUREMENT_DELETED', 'MEASUREMENT'],
  LAB_TESTS_JOINED: ['LAB_TESTS_JOINED', 'LAB_TEST_LINK'],
  LAB_TESTS_SEPARATED: ['LAB_TESTS_SEPARATED', 'HEALTH_PROFILE'],
  UNITS_UPDATED: ['UNITS_UPDATED', 'HEALTH_PROFILE'],
} as const;

export type MeasurementAuditKind = keyof typeof MEASUREMENT_AUDIT;

export async function recordMeasurementAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: MeasurementAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  const [action, resourceType] = MEASUREMENT_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...auditProfile(target.patientProfileId) } });
}
