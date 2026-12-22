/**
 * The age rule shared by the access guard, the family flows and the workers. A guardian's access to a dependent ends on the
 * 18th birthday by the date in India; no job has to run for that.
 */

/** Today in India (IST), as YYYY-MM-DD. */
export function indiaDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** The day a person born on `dob` (YYYY-MM-DD) turns 18. A 29 February birthday counts from 1 March. */
export function eighteenthBirthday(dob: string): string {
  const [y, m, d] = dob.split('-').map(Number);
  return new Date(Date.UTC(y! + 18, m! - 1, d!)).toISOString().slice(0, 10);
}

/** True from the 18th birthday on. A dependent with no date of birth counts as ended (fail closed). */
export function guardianAccessEnded(dateOfBirth: Date | null | undefined, now: Date): boolean {
  return !dateOfBirth || eighteenthBirthday(dateOfBirth.toISOString().slice(0, 10)) <= indiaDate(now);
}

/** The end reason of a guardian grant closed by the 18th birthday. The former guardian may still send the claim invite. */
export const TURNED_18 = 'TURNED_18';

/** A guardian who is, or was until the 18th birthday: who may send the claim invite, and whose unclaimed profile it is. */
export const GUARDIAN_LINK = {
  role: 'GUARDIAN' as const,
  OR: [{ status: 'ACTIVE' as const }, { status: 'REVOKED' as const, endReason: TURNED_18 }],
};
