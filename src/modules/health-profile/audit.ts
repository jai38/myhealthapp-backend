import { auditProfile } from '../audit/acting-profile.js';
import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for the health profile, allergies, implants and emergency contact (Plan v2
 * Phase 3 T2). A row holds the account, an action code, a resource type and a resource id, and nothing
 * else: never a value, a name, a number or a changed field (hard rule 8).
 */
export const HEALTH_AUDIT = {
  PROFILE_UPDATED: ['HEALTH_PROFILE_UPDATED', 'HEALTH_PROFILE'],
  ALLERGY_CREATED: ['ALLERGY_CREATED', 'ALLERGY'],
  ALLERGY_UPDATED: ['ALLERGY_UPDATED', 'ALLERGY'],
  ALLERGY_DELETED: ['ALLERGY_DELETED', 'ALLERGY'],
  ALLERGY_RESTORED: ['ALLERGY_RESTORED', 'ALLERGY'],
  ALLERGY_REACTION_ADDED: ['ALLERGY_REACTION_ADDED', 'ALLERGY'],
  ALLERGY_REACTION_UPDATED: ['ALLERGY_REACTION_UPDATED', 'ALLERGY'],
  ALLERGY_REACTION_DELETED: ['ALLERGY_REACTION_DELETED', 'ALLERGY'],
  IMPLANT_CREATED: ['IMPLANT_CREATED', 'IMPLANT'],
  IMPLANT_UPDATED: ['IMPLANT_UPDATED', 'IMPLANT'],
  IMPLANT_DELETED: ['IMPLANT_DELETED', 'IMPLANT'],
  IMPLANT_RESTORED: ['IMPLANT_RESTORED', 'IMPLANT'],
  IMPLANT_SUGGESTION_DISMISSED: ['IMPLANT_SUGGESTION_DISMISSED', 'HEALTH_RECORD_ITEM'],
  IMPLANT_SUGGESTION_RESTORED: ['IMPLANT_SUGGESTION_RESTORED', 'HEALTH_RECORD_ITEM'],
  EMERGENCY_CONTACT_CREATED: ['EMERGENCY_CONTACT_CREATED', 'EMERGENCY_CONTACT'],
  EMERGENCY_CONTACT_UPDATED: ['EMERGENCY_CONTACT_UPDATED', 'EMERGENCY_CONTACT'],
  EMERGENCY_CONTACT_DELETED: ['EMERGENCY_CONTACT_DELETED', 'EMERGENCY_CONTACT'],
} as const;

export type HealthAuditKind = keyof typeof HEALTH_AUDIT;

/** Who did what to which row. The ids are the only data. */
export interface AuditTarget {
  userId: string;
  kind: HealthAuditKind;
  resourceId: string;
  /** Defaults to the profile the request is acting on. */
  patientProfileId?: string;
}

/** Writes the audit row inside the caller's transaction, so a change and its audit row stand or fall together. */
export async function recordAudit(tx: Pick<Prisma.TransactionClient, 'auditEvent'>, target: AuditTarget): Promise<void> {
  const [action, resourceType] = HEALTH_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId, ...auditProfile(target.patientProfileId) } });
}
