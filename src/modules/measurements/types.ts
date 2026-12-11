/**
 * Plan v2 Phase 9 D9 (HM-01): the reading types, the units each takes and the typed-value grammar.
 * Values and units are kept exactly as typed and are never converted (HM-01 section 7, D21).
 */

export const READING_TYPES = ['BLOOD_PRESSURE', 'BLOOD_SUGAR', 'WEIGHT', 'TEMPERATURE', 'PULSE', 'SPO2', 'OTHER'] as const;
export type ReadingType = (typeof READING_TYPES)[number];

/** The units the app offers per type. A person's own reading must use one of these; a doctor's note keeps its own wording. */
export const TYPE_UNITS: Record<Exclude<ReadingType, 'OTHER'>, readonly string[]> = {
  BLOOD_PRESSURE: ['mmHg'],
  BLOOD_SUGAR: ['mg/dL', 'mmol/L'],
  WEIGHT: ['kg', 'lb'],
  TEMPERATURE: ['°C', '°F'],
  PULSE: ['beats/min'],
  SPO2: ['%'],
};

/** The types whose unit the person fixes once (HM-01 section 11.3): the profile column that holds it. */
export const FIXED_UNIT_TYPES = { WEIGHT: 'unitWeight', BLOOD_SUGAR: 'unitBloodSugar', TEMPERATURE: 'unitTemperature' } as const;
export type FixedUnitType = keyof typeof FIXED_UNIT_TYPES;
export const isFixedUnitType = (t: string): t is FixedUnitType => t in FIXED_UNIT_TYPES;

export const CONTEXTS: Partial<Record<ReadingType, readonly string[]>> = {
  BLOOD_SUGAR: ['FASTING', 'BEFORE_MEAL', 'AFTER_MEAL', 'ANY_OTHER_TIME', 'BEDTIME'],
  BLOOD_PRESSURE: ['SITTING', 'STANDING', 'LYING_DOWN'],
};

/** A typed number: digits and at most three decimals, kept as the string the person typed. */
const NUMBER = /^\d{1,6}(\.\d{1,3})?$/;

/** The typed value as a string, or null when it is not a plain positive number. A number from JSON is turned to text. */
export function typedNumber(v: unknown): string | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  if (!NUMBER.test(s)) return null;
  return Number(s) > 0 ? s : null;
}

export const OTHER_NAME_MAX = 60;
export const OTHER_VALUE_MAX = 40;
export const UNIT_MAX = 30;
export const NOTES_MAX = 1000;
