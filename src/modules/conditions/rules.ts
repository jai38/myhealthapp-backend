/** Pure rules for conditions: no database, so the tests can read them directly. */

/** Case and spacing folded, for the "already listed" check and wording matches. Never stored. */
export function fold(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

const SUSPECTED_LEADS = /^(\?|r\s*\/\s*o(?![a-z])|rule[\s-]*out(?![a-z])|provisional(?![a-z])|suspected(?![a-z])|query(?![a-z]))/i;

/**
 * D7: "Suspected" is prefilled only by a fixed wording rule: a leading "?", "R/O", "rule out", "provisional",
 * "suspected" or "query", or a hospitalization `label` of provisional. The person can change it.
 */
export function suspectedByWording(wording: string, label?: string | null): boolean {
  if (SUSPECTED_LEADS.test(wording.trim())) return true;
  return label != null && /^\s*provisional\b/i.test(label);
}

export interface YearMonth {
  year: number;
  month: number | null;
}

/** True when `until` is earlier than `since` (only compared as far as both are known). */
export function untilBeforeSince(since: YearMonth, until: YearMonth): boolean {
  if (until.year !== since.year) return until.year < since.year;
  return since.month !== null && until.month !== null && until.month < since.month;
}
