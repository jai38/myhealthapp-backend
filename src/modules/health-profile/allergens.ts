/**
 * R2: a short list of common allergens to suggest while typing, to be reviewed by a clinician later.
 * The person can always "Add as typed"; what they typed is kept separately from any matched name.
 */
export type AllergyCategory = 'MEDICINE' | 'FOOD' | 'ENVIRONMENT';

export const ALLERGEN_SUGGESTIONS: ReadonlyArray<{ name: string; category: AllergyCategory }> = [
  { name: 'Penicillin', category: 'MEDICINE' },
  { name: 'Amoxicillin', category: 'MEDICINE' },
  { name: 'Cephalosporins', category: 'MEDICINE' },
  { name: 'Sulfa drugs', category: 'MEDICINE' },
  { name: 'Aspirin', category: 'MEDICINE' },
  { name: 'Ibuprofen', category: 'MEDICINE' },
  { name: 'Diclofenac', category: 'MEDICINE' },
  { name: 'Codeine', category: 'MEDICINE' },
  { name: 'Local anaesthetics', category: 'MEDICINE' },
  { name: 'Iodine contrast', category: 'MEDICINE' },
  { name: 'Peanuts', category: 'FOOD' },
  { name: 'Tree nuts', category: 'FOOD' },
  { name: 'Milk', category: 'FOOD' },
  { name: 'Eggs', category: 'FOOD' },
  { name: 'Wheat (gluten)', category: 'FOOD' },
  { name: 'Soy', category: 'FOOD' },
  { name: 'Fish', category: 'FOOD' },
  { name: 'Shellfish', category: 'FOOD' },
  { name: 'Sesame', category: 'FOOD' },
  { name: 'Dust mites', category: 'ENVIRONMENT' },
  { name: 'Pollen', category: 'ENVIRONMENT' },
  { name: 'Mould', category: 'ENVIRONMENT' },
  { name: 'Pet dander', category: 'ENVIRONMENT' },
  { name: 'Insect stings', category: 'ENVIRONMENT' },
  { name: 'Latex', category: 'ENVIRONMENT' },
];

export function suggestAllergens(query: string, limit = 10): Array<{ name: string; category: AllergyCategory }> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const starts = ALLERGEN_SUGGESTIONS.filter((a) => a.name.toLowerCase().startsWith(q));
  const contains = ALLERGEN_SUGGESTIONS.filter((a) => !a.name.toLowerCase().startsWith(q) && a.name.toLowerCase().includes(q));
  return [...starts, ...contains].slice(0, limit).map((a) => ({ ...a }));
}

/** The suggestion with exactly this name, if any (matchedName must come from the list). */
export function findSuggestion(name: string): { name: string; category: AllergyCategory } | undefined {
  return ALLERGEN_SUGGESTIONS.find((a) => a.name === name);
}
