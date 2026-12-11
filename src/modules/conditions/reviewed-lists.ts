/**
 * Clinically reviewed lists (Plan v2 Phase 9 D2, owner task O1). Both ship EMPTY and the features that read them
 * stay dark until a clinician signs the lists off. Nothing here is ever decided by AI.
 *
 * - OFTEN_MEANS: an abbreviation (folded) to the plain name it commonly means ("htn" to "High blood pressure").
 * - STANDARD_CONDITIONS: a name or abbreviation (folded) to a standard condition id, used for "Different records
 *   say different things" (wordings that map to different standard conditions).
 */
export const OFTEN_MEANS: ReadonlyMap<string, string> = new Map<string, string>();
export const STANDARD_CONDITIONS: ReadonlyMap<string, string> = new Map<string, string>();

/** The reviewed plain names for a folded wording: always a list, empty while the list is empty. */
export function oftenMeansFor(foldedWording: string): string[] {
  const hit = OFTEN_MEANS.get(foldedWording);
  return hit ? [hit] : [];
}

/** The reviewed standard condition for a folded name, or null. */
export function standardConditionFor(foldedName: string): string | null {
  return STANDARD_CONDITIONS.get(foldedName) ?? null;
}
