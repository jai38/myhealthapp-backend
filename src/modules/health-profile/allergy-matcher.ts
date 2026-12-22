import type { PrismaClient } from '@prisma/client';
import { foldText, hasLetter } from '../text/fold.js';

/**
 * The one allergy matcher and the one reader of the allergy table outside the allergy routes (Plan v2 Phase 7 D8).
 * Reconcile (S-RX-04) and the medicine engine's "Reaction on record" flag both go through here, so they can
 * never disagree. It is information only: a match never says a medicine is unsafe, and no match never says it is safe.
 *
 * Matching is plain text on the allergen as typed (and the picked name, when there is one) against the medicine
 * name as written, for every entry whatever its group (a medicine filed under "Other" still matches). There is no
 * class or ingredient guessing. A removed entry stops matching.
 */

/** Lower-case, accent-insensitive words of any script, for the plain text match. */
export function foldWords(text: string): string {
  return foldText(text);
}

/**
 * Spellings in common use in India and the UK that differ from the list's. Reviewed by a clinician before launch (T5-13);
 * until then the app keeps its "it can miss other names" note beside every "no match".
 */
const SPELLING: Readonly<Record<string, string>> = {
  amoxycillin: 'amoxicillin',
  amoxicilin: 'amoxicillin',
  penicilin: 'penicillin',
  penicillins: 'penicillin',
  anesthetic: 'anaesthetic',
  anesthetics: 'anaesthetic',
  sulphonamide: 'sulfonamide',
};

/** A word in its plain form: Latin plurals dropped ("Penicillins"), common spellings joined. Other scripts are left as they are. */
function stem(word: string): string {
  const spelled = SPELLING[word] ?? word;
  if (/^[a-z]+$/.test(spelled) && spelled.length >= 5 && spelled.endsWith('s') && !spelled.endsWith('ss')) return SPELLING[spelled.slice(0, -1)] ?? spelled.slice(0, -1);
  return spelled;
}

function words(text: string): string[] {
  return foldText(text)
    .split(' ')
    .filter(Boolean)
    .map(stem);
}

/**
 * Allergen classes the suggestion list names, and the ingredient words that belong to them. A class entry on record matches
 * a medicine whose name holds one of the members. Medicine names only; brands are not guessed. For clinician review.
 */
const CLASSES: ReadonlyArray<{ keys: readonly string[]; member: RegExp }> = [
  { keys: ['sulfa drug', 'sulfa', 'sulpha drug', 'sulpha', 'sulfonamide', 'sulfa antibiotic'], member: /^(sulfa|sulpha|sulfon|co ?trim(oxazole|azine)|co ?trim\b|trimethoprim)/ },
  { keys: ['cephalosporin'], member: /^(cef|ceph|cefa)/ },
  // R2-09: a penicillinase is the enzyme that breaks penicillin down, not a penicillin, so a word holding it is no member.
  { keys: ['penicillin', 'penicillin antibiotic'], member: /^(?!.*cillinase)(?:.*cillin|penicil|(co ?)?amox[iy]? ?clav|(co ?)?fluampicil)/ },
  { keys: ['local anaesthetic', 'local anaesthesia'], member: /^(lidocaine|lignocaine|xylocaine|bupivacaine|ropivacaine|articaine|prilocaine|mepivacaine|procaine|benzocaine|chloroprocaine)$/ },
  { keys: ['iodine contrast', 'iodinated contrast', 'contrast dye'], member: /^(iohexol|iopamidol|iodixanol|ioversol|iopromide|iomeprol|ioxilan|ioxaglate|diatrizoate|iothalamate|omnipaque|visipaque|iopamiro)$/ },
];

function inPhrase(hay: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > hay.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, j) => hay[i + j] === w)) return true;
  return false;
}

/** The allergen's words appear in the medicine name, or the name's words in the allergen (3 characters at least, and a letter among them). */
export function nameMatchesAllergen(medicineName: string, allergen: string): boolean {
  const name = words(medicineName);
  const want = words(allergen);
  const nameText = name.join(' ');
  const wantText = want.join(' ');
  // T5-05: a number is never a name. "500" alone, or an allergen that is only a strength, matches nothing.
  if (!hasLetter(nameText) || !hasLetter(wantText)) return false;
  if (wantText.length < 3) return false;
  if (inPhrase(name, want) || (nameText.length >= 3 && inPhrase(want, name))) return true;
  // R3-11: each word, and the name from each word on, so a member written as two words ("Co-trimoxazole") is seen whole.
  const parts = [...name, ...name.map((_, i) => name.slice(i).join(' '))];
  return CLASSES.some((c) => c.keys.includes(wantText) && parts.some((p) => c.member.test(p)));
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
