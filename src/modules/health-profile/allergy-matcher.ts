import type { PrismaClient } from '@prisma/client';

/**
 * The one allergy matcher and the one reader of the allergy table outside the allergy routes (Plan v2 Phase 7 D8).
 * Reconcile (S-RX-04) and the medicine engine's "Reaction on record" flag both go through here, so they can
 * never disagree. It is information only: a match never says a medicine is unsafe, and no match never says it is safe.
 *
 * Matching is plain text on the allergen as typed (and the picked name, when there is one) against the medicine
 * name as written, for every entry whatever its group (a medicine filed under "Other" still matches). There is no
 * class or ingredient guessing. A removed entry stops matching.
 */

/** Lower-case, accent-insensitive words, for the plain text match. */
export function foldWords(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The allergen's words appear in the medicine name, or the name's words in the allergen (3 letters at least). */
export function nameMatchesAllergen(medicineName: string, allergen: string): boolean {
  const name = ` ${foldWords(medicineName)} `;
  if (name.trim() === '') return false;
  const w = foldWords(allergen);
  if (w.length < 3) return false;
  return name.includes(` ${w} `) || ` ${w} `.includes(name);
}

export type AllergyKind = 'ALLERGY' | 'SIDE_EFFECT' | 'NOT_SURE';
export type AllergyCertainty = 'SUSPECTED' | 'CONFIRMED';
export type Severity = 'MILD' | 'MODERATE' | 'SEVERE' | 'NOT_SURE';

export interface AllergyReactionFacts {
  whatHappened: string | null;
  severity: Severity | null;
  whenYear: number | null;
  whenMonth: number | null;
  whatWasDone: string | null;
  whatWasDoneNote: string | null;
}

/** What a warning needs from one active entry. Kind and certainty are kept apart, never merged into one word. */
export interface AllergyFacts {
  id: string;
  allergenAsTyped: string;
  matchedName: string | null;
  /** MEDICINE, FOOD or ENVIRONMENT when the person picked a suggestion, else null (the emergency card lists medicines first). */
  category: string | null;
  kind: AllergyKind;
  certainty: AllergyCertainty;
  certaintySet: boolean;
  severity: Severity | null;
  reaction: string | null;
  reactions: AllergyReactionFacts[];
}

const RANK: Record<Severity, number> = { SEVERE: 3, MODERATE: 2, MILD: 1, NOT_SURE: 0 };

/** The most severe known severity of an entry (its reactions, then the single legacy field). */
export function mostSevere(entry: Pick<AllergyFacts, 'severity' | 'reactions'>): Severity | null {
  let best: Severity | null = entry.severity;
  for (const r of entry.reactions) if (r.severity && (best === null || RANK[r.severity] > RANK[best])) best = r.severity;
  return best;
}

/** Every active allergy of the patient (the scope of the current request). The only read of the allergy table outside the allergy module. */
export async function loadAllergyFacts(db: Pick<PrismaClient, 'allergy'>, patientProfileId: string): Promise<AllergyFacts[]> {
  const rows = await db.allergy.findMany({
    where: { patientProfileId, deletedAt: null },
    include: { reactions: { orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => ({
    id: r.id,
    allergenAsTyped: r.allergenAsTyped,
    matchedName: r.matchedName,
    category: r.category,
    kind: r.kind as AllergyKind,
    certainty: r.certainty as AllergyCertainty,
    certaintySet: r.certaintySet,
    severity: r.severity,
    reaction: r.reaction,
    reactions: r.reactions.map((x) => ({
      whatHappened: x.whatHappened,
      severity: x.severity,
      whenYear: x.whenYear,
      whenMonth: x.whenMonth,
      whatWasDone: x.whatWasDone,
      whatWasDoneNote: x.whatWasDoneNote,
    })),
  }));
}

/** The entries whose allergen matches this medicine name. */
export function matchAllergies(medicineName: string, entries: readonly AllergyFacts[]): AllergyFacts[] {
  return entries.filter((e) => nameMatchesAllergen(medicineName, e.allergenAsTyped) || (e.matchedName !== null && nameMatchesAllergen(medicineName, e.matchedName)));
}
