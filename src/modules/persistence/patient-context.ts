import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which patient the current request may see, for Postgres row-level security (Phase 6 task 3).
 *
 * The access guard runs the rest of each patient-data request inside `runAsPatient`. Every query
 * made from there tells Postgres the patient id, and RLS policies return only that patient's rows.
 * Fail closed: code with no context at all sees and writes no patient rows. Trusted code that really
 * must reach every patient (sign-in, webhooks, the result consumer, the seed) enters `runAsSystem`
 * explicitly; it is never reachable with a patient's token.
 */
export interface PatientContext {
  patientProfileId?: string;
  /**
   * The signed-in user the request acts as (from the verified token). With a patient, the database lock
   * (app_set_scope) refuses the scope unless this user holds the patient's OWNER row or an ACTIVE grant.
   * Without a patient it only feeds the read-only `grantee_self` policy on profile_grants.
   */
  userId?: string;
  /**
   * An adult manager the owner has not shared private conditions with. The database client then leaves private conditions
   * (and what hangs off them) out of every read and write, so no route can show one by forgetting a filter.
   */
  hidePrivateConditions?: boolean;
  /** Trusted system code, entered only through runAsSystem. */
  system?: boolean;
  /** Set inside an interactive transaction, which has already told Postgres the scope. */
  inTransaction?: boolean;
}

const storage = new AsyncLocalStorage<PatientContext>();

/** `userId` is passed by the access guard on every request. Workers and tests that carry no user leave it out. */
export function runAsPatient<T>(patientProfileId: string, fn: () => T, userId?: string, options: { hidePrivateConditions?: boolean } = {}): T {
  return storage.run({ patientProfileId, ...(userId ? { userId } : {}), ...(options.hidePrivateConditions ? { hidePrivateConditions: true } : {}) }, fn);
}

/** A signed-in user with no patient scope: sees no patient rows, and only their own links in profile_grants. */
export function runAsUser<T>(userId: string, fn: () => T): T {
  return storage.run({ userId }, fn);
}

/** Explicit, auditable bypass for trusted code. Callers: sign-in stores, access guard lookup, result consumer, seed. */
export function runAsSystem<T>(fn: () => T): T {
  return storage.run({ system: true }, fn);
}

/** Wraps every method of a trusted service object so each call runs as system. */
export function asSystem<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => runAsSystem(() => (value as (...a: unknown[]) => unknown).apply(obj, args));
    },
  });
}

export function currentPatientContext(): PatientContext | undefined {
  return storage.getStore();
}

export function runInTransactionScope<T>(fn: () => T): T {
  return storage.run({ ...(storage.getStore() ?? {}), inTransaction: true }, fn);
}

/** The three Postgres settings the RLS policies read, for the current context. */
export function rlsSettings(): { patientId: string; userId: string; bypass: 'on' | 'off' } {
  const ctx = storage.getStore();
  if (ctx?.patientProfileId) return { patientId: ctx.patientProfileId, userId: ctx.userId ?? '', bypass: 'off' };
  // Only an explicit system scope bypasses RLS. No context means no access.
  return { patientId: '', userId: ctx?.system ? '' : (ctx?.userId ?? ''), bypass: ctx?.system ? 'on' : 'off' };
}
