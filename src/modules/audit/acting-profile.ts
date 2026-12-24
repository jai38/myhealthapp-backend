import { currentPatientContext } from '../persistence/patient-context.js';

/**
 * The profile an audit row is about, so that a manager's action shows in that owner's Activity: the one given, else the
 * one the request is acting on (the access guard's, never a client's). An id only (rule 8).
 */
export function auditProfile(explicit?: string): { patientProfileId?: string } {
  const patientProfileId = explicit ?? currentPatientContext()?.patientProfileId;
  return patientProfileId ? { patientProfileId } : {};
}
