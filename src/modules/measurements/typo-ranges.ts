import type { ReadingType } from './types.js';

/**
 * HM-01 section 6: the unusual-value check. These are TYPO ranges, not medical ones: they only ask the person to look at a
 * number again ("Check this number"). The wording is never high, low or normal, and nothing here is shown as a judgement.
 *
 * PROPOSED: the ranges need clinical sign-off before release (Owner, O1).
 */
export const TYPO_RANGES = {
  systolic: { unit: 'mmHg', min: 50, max: 260 },
  diastolic: { unit: 'mmHg', min: 30, max: 160 },
  bloodSugar: { 'mg/dL': { min: 20, max: 600 }, 'mmol/L': { min: 1, max: 33 } },
  temperature: { '°C': { min: 30, max: 44 }, '°F': { min: 86, max: 111 } },
  pulse: { min: 25, max: 250 },
  spo2: { min: 50, max: 100 },
  weight: { kg: { min: 1, max: 300 }, lb: { min: 2, max: 660 } },
} as const;

/** Weight against the last reading in the same unit: more than a fifth (20%) apart asks for a second look (HM-01 12.5). */

export type Flag =
  | { code: 'UNUSUAL_VALUE'; field: 'value' | 'systolic' | 'diastolic' | 'pulse' }
  | { code: 'CHECK_ORDER' }
  | { code: 'WEIGHT_CHANGE'; previous: { value: string; unit: string; takenAt: string } };

interface Range {
  min: number;
  max: number;
}
const outside = (n: number, r: Range): boolean => n < r.min || n > r.max;

export interface RangeInput {
  type: ReadingType;
  unit: string;
  value: number | null;
  systolic: number | null;
  diastolic: number | null;
  pulse: number | null;
}

/** Flags only: a unit the check does not know is not checked at all (never guessed). */
export function rangeFlags(i: RangeInput): Flag[] {
  const flags: Flag[] = [];
  const pulse = (): void => {
    if (i.pulse !== null && outside(i.pulse, TYPO_RANGES.pulse)) flags.push({ code: 'UNUSUAL_VALUE', field: 'pulse' });
  };
  switch (i.type) {
    case 'BLOOD_PRESSURE':
      if (i.systolic !== null && outside(i.systolic, TYPO_RANGES.systolic)) flags.push({ code: 'UNUSUAL_VALUE', field: 'systolic' });
      if (i.diastolic !== null && outside(i.diastolic, TYPO_RANGES.diastolic)) flags.push({ code: 'UNUSUAL_VALUE', field: 'diastolic' });
      if (i.systolic !== null && i.diastolic !== null && i.diastolic > i.systolic) flags.push({ code: 'CHECK_ORDER' });
      pulse();
      break;
    case 'BLOOD_SUGAR': {
      const r = (TYPO_RANGES.bloodSugar as Record<string, Range>)[i.unit];
      if (r && i.value !== null && outside(i.value, r)) flags.push({ code: 'UNUSUAL_VALUE', field: 'value' });
      break;
    }
    case 'TEMPERATURE': {
      const r = (TYPO_RANGES.temperature as Record<string, Range>)[i.unit];
      if (r && i.value !== null && outside(i.value, r)) flags.push({ code: 'UNUSUAL_VALUE', field: 'value' });
      break;
    }
    case 'WEIGHT': {
      const r = (TYPO_RANGES.weight as Record<string, Range>)[i.unit];
      if (r && i.value !== null && outside(i.value, r)) flags.push({ code: 'UNUSUAL_VALUE', field: 'value' });
      break;
    }
    case 'PULSE':
      if (i.value !== null && outside(i.value, TYPO_RANGES.pulse)) flags.push({ code: 'UNUSUAL_VALUE', field: 'value' });
      break;
    case 'SPO2':
      if (i.value !== null && outside(i.value, TYPO_RANGES.spo2)) flags.push({ code: 'UNUSUAL_VALUE', field: 'value' });
      break;
    default:
      break;
  }
  return flags;
}

/**
 * True when `next` is more than 20% away from `previous` (both in the same unit, nothing converted). Typed values have at
 * most three decimals, so the comparison runs on whole thousandths: exactly 20% is not flagged, with no floating-point drift.
 */
export function weightChanged(previous: number, next: number): boolean {
  const p = Math.round(previous * 1000);
  const n = Math.round(next * 1000);
  if (!(p > 0)) return false;
  return Math.abs(n - p) * 5 > p;
}
