import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which patient the current request may see, for Postgres row-level security (Phase 6 task 3).
 *
 * The access guard runs the rest of each patient-data request inside `runAsPatient`. Every query
 * made from there tells Postgres the patient id, and RLS policies return only that patient's rows.
 * Code outside a patient request (sign-in, webhooks, background jobs, migrations, the seed) runs as
 * "system": it is trusted code, not reachable with a patient's token, and RLS lets it through.
 */
export interface PatientContext {
  patientProfileId?: string;
  /** Set inside an interactive transaction, which has already told Postgres the scope. */
  inTransaction?: boolean;
}

const storage = new AsyncLocalStorage<PatientContext>();

export function runAsPatient<T>(patientProfileId: string, fn: () => T): T {
  return storage.run({ patientProfileId }, fn);
}

export function currentPatientContext(): PatientContext | undefined {
  return storage.getStore();
}

export function runInTransactionScope<T>(fn: () => T): T {
  return storage.run({ ...(storage.getStore() ?? {}), inTransaction: true }, fn);
}

/** The two Postgres settings the RLS policies read, for the current context. */
export function rlsSettings(): { patientId: string; bypass: 'on' | 'off' } {
  const pid = storage.getStore()?.patientProfileId;
  return pid ? { patientId: pid, bypass: 'off' } : { patientId: '', bypass: 'on' };
}
