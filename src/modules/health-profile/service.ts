import { findSuggestion, suggestAllergens, type AllergyCategory } from './allergens.js';
import {
  HEIGHT_CM_RANGE,
  WEIGHT_KG_RANGE,
  fromCentimetres,
  fromKilograms,
  toCentimetres,
  toKilograms,
  type HeightUnit,
  type WeightUnit,
} from './units.js';
import type {
  AllergyInput,
  AllergyRow,
  AllergySeverity,
  AllergyStatus,
  BloodGroup,
  HealthProfileRow,
  HealthProfileStore,
} from './store.js';

/**
 * S04 health profile and allergies (Phase 6 tasks 5 and 6). Allergies are stored and shown only:
 * nothing here, or anywhere else, warns, blocks or highlights from them (hard rule 4, D3). Nothing is
 * logged, and the audit rows written for every create, update and delete hold ids and action codes only (rule 8).
 */

/** The S03 facts the completeness count needs, read for the signed-in account. */
export interface IdentityFacts {
  fullName: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  phone: string | null;
}

/**
 * The S05 card's "N/8": the 4 S03 items (name, date of birth, gender, a verified phone number) and the
 * 4 S04 items (height, weight, blood group, allergies). "I don't know" blood group counts as answered;
 * allergies count once "No known allergies" or "Not sure" is chosen, or at least one allergy is saved.
 */
export const COMPLETENESS_KEYS = ['fullName', 'dateOfBirth', 'gender', 'phone', 'height', 'weight', 'bloodGroup', 'allergies'] as const;
export type CompletenessKey = (typeof COMPLETENESS_KEYS)[number];

export interface MeasurementInput<U> {
  value: number;
  unit: U;
}

export interface ProfilePatch {
  height?: MeasurementInput<HeightUnit> | null;
  weight?: MeasurementInput<WeightUnit> | null;
  bloodGroup?: BloodGroup | null;
  allergyStatus?: AllergyStatus | null;
}

export type FieldError = { path: string; message: string };
export type Result<T> = { ok: true; value: T } | { ok: false; status: 400 | 404; code: string; message: string; fields?: FieldError[] };

export class HealthProfileService {
  constructor(
    private readonly store: HealthProfileStore,
    private readonly identity: (userId: string, patientProfileId: string) => Promise<IdentityFacts>,
  ) {}

  async view(userId: string, patientProfileId: string) {
    const [profile, allergies, facts] = await Promise.all([
      this.store.getProfile(patientProfileId),
      this.store.listActiveAllergies(patientProfileId),
      this.identity(userId, patientProfileId),
    ]);
    const p = profile ?? { heightCm: null, heightUnit: null, weightKg: null, weightUnit: null, bloodGroup: null, allergyStatus: null };
    return {
      heightCm: p.heightCm ? p.heightCm.toNumber() : null,
      heightUnit: p.heightUnit,
      heightValue: p.heightCm && p.heightUnit ? fromCentimetres(p.heightCm, p.heightUnit) : null,
      weightKg: p.weightKg ? p.weightKg.toNumber() : null,
      weightUnit: p.weightUnit,
      weightValue: p.weightKg && p.weightUnit ? fromKilograms(p.weightKg, p.weightUnit) : null,
      bloodGroup: p.bloodGroup,
      allergyStatus: p.allergyStatus,
      allergies: allergies.map(allergyView),
      completeness: completeness(p, allergies.length, facts),
    };
  }

  async update(userId: string, patientProfileId: string, patch: ProfilePatch): Promise<Result<Awaited<ReturnType<HealthProfileService['view']>>>> {
    const fields: FieldError[] = [];
    const next: Partial<HealthProfileRow> = {};

    if (patch.height !== undefined) {
      if (patch.height === null) Object.assign(next, { heightCm: null, heightUnit: null });
      else {
        const cm = toCentimetres(patch.height.value, patch.height.unit);
        if (cm.lt(HEIGHT_CM_RANGE.min) || cm.gt(HEIGHT_CM_RANGE.max)) fields.push({ path: 'height.value', message: 'Height must be 30–250 cm (about 12–98 in)' });
        else Object.assign(next, { heightCm: cm, heightUnit: patch.height.unit });
      }
    }
    if (patch.weight !== undefined) {
      if (patch.weight === null) Object.assign(next, { weightKg: null, weightUnit: null });
      else {
        const kg = toKilograms(patch.weight.value, patch.weight.unit);
        if (kg.lt(WEIGHT_KG_RANGE.min) || kg.gt(WEIGHT_KG_RANGE.max)) fields.push({ path: 'weight.value', message: 'Weight must be 2–350 kg (about 4.4–771 lb)' });
        else Object.assign(next, { weightKg: kg, weightUnit: patch.weight.unit });
      }
    }
    if (patch.bloodGroup !== undefined) next.bloodGroup = patch.bloodGroup;
    if (patch.allergyStatus !== undefined) {
      // "No known allergies", "Not sure" or no answer would contradict saved allergies.
      if (patch.allergyStatus !== 'HAS_ALLERGIES' && (await this.store.listActiveAllergies(patientProfileId)).length > 0) {
        fields.push({ path: 'allergyStatus', message: 'Remove the saved allergies first' });
      } else next.allergyStatus = patch.allergyStatus;
    }

    if (fields.length > 0) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid health profile', fields };
    if (Object.keys(next).length > 0) await this.store.upsertProfile(patientProfileId, next, { userId, kind: 'PROFILE_UPDATED' });
    return { ok: true, value: await this.view(userId, patientProfileId) };
  }

  suggestions(query: string) {
    return suggestAllergens(query);
  }

  async addAllergy(userId: string, patientProfileId: string, input: AllergyBody): Promise<Result<ReturnType<typeof allergyView>>> {
    const checked = checkAllergy(input, true);
    if (!checked.ok) return checked;
    // The store also sets the status to HAS_ALLERGIES: saving an allergy answers the question.
    const row = await this.store.createAllergy(patientProfileId, checked.value as AllergyInput, userId);
    return { ok: true, value: allergyView(row) };
  }

  async editAllergy(userId: string, patientProfileId: string, id: string, input: AllergyBody): Promise<Result<ReturnType<typeof allergyView>>> {
    const checked = checkAllergy(input, false);
    if (!checked.ok) return checked;
    const row = await this.store.updateAllergy(patientProfileId, id, checked.value, userId);
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Allergy not found' };
    return { ok: true, value: allergyView(row) };
  }

  async removeAllergy(userId: string, patientProfileId: string, id: string): Promise<boolean> {
    return this.store.softDeleteAllergy(patientProfileId, id, new Date(), userId);
  }
}

export interface AllergyBody {
  allergenAsTyped?: string;
  matchedName?: string | null;
  category?: AllergyCategory | null;
  reaction?: string | null;
  severity?: AllergySeverity | null;
}

/** matchedName must be one of the suggestions, so nothing typed is ever presented as a match. */
function checkAllergy(input: AllergyBody, creating: boolean): Result<Partial<AllergyInput>> {
  const out: Partial<AllergyInput> = {};
  if (input.allergenAsTyped !== undefined) out.allergenAsTyped = input.allergenAsTyped;
  else if (creating) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid allergy', fields: [{ path: 'allergenAsTyped', message: 'Required' }] };
  if (input.matchedName !== undefined) {
    if (input.matchedName !== null && !findSuggestion(input.matchedName)) {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid allergy', fields: [{ path: 'matchedName', message: 'Must be one of the suggestions' }] };
    }
    out.matchedName = input.matchedName;
  }
  if (input.category !== undefined) out.category = input.category;
  if (input.reaction !== undefined) out.reaction = input.reaction?.trim() || null;
  if (input.severity !== undefined) out.severity = input.severity;
  if (creating) {
    out.matchedName ??= null;
    out.category ??= input.matchedName ? findSuggestion(input.matchedName)?.category ?? null : null;
    out.reaction ??= null;
    out.severity ??= null;
  }
  return { ok: true, value: out };
}

function allergyView(a: AllergyRow) {
  return {
    id: a.id,
    allergenAsTyped: a.allergenAsTyped,
    matchedName: a.matchedName,
    category: a.category,
    reaction: a.reaction,
    severity: a.severity,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

function completeness(p: HealthProfileRow, activeAllergies: number, facts: IdentityFacts) {
  const answered: Record<CompletenessKey, boolean> = {
    fullName: Boolean(facts.fullName),
    dateOfBirth: Boolean(facts.dateOfBirth),
    gender: Boolean(facts.gender),
    phone: Boolean(facts.phone),
    height: p.heightCm !== null,
    weight: p.weightKg !== null,
    bloodGroup: p.bloodGroup !== null,
    allergies: p.allergyStatus === 'NONE_KNOWN' || p.allergyStatus === 'NOT_SURE' || (p.allergyStatus === 'HAS_ALLERGIES' && activeAllergies > 0),
  };
  const missing = COMPLETENESS_KEYS.filter((k) => !answered[k]);
  return { done: COMPLETENESS_KEYS.length - missing.length, total: COMPLETENESS_KEYS.length, missing };
}
