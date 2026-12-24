import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for the emergency card (Plan v2 Phase 9 T4). A row holds the account, an action code, a resource
 * type and the patient id, and nothing else: never a name, an allergy, a medicine, a condition or any card text (rule 8).
 */
export const EMERGENCY_CARD_AUDIT = {
  SETTINGS_UPDATED: ['EMERGENCY_CARD_SETTINGS_UPDATED', 'EMERGENCY_CARD'],
  REVIEWED: ['EMERGENCY_CARD_REVIEWED', 'EMERGENCY_CARD'],
} as const;

export type EmergencyCardAuditKind = keyof typeof EMERGENCY_CARD_AUDIT;

export async function recordEmergencyCardAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: EmergencyCardAuditKind; resourceId: string; patientProfileId?: string },
): Promise<void> {
  const [action, resourceType] = EMERGENCY_CARD_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...auditProfile(target.patientProfileId) } });
}
