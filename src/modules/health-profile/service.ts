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
import { foldWords, mostSevere } from './allergy-matcher.js';
import type {
  AllergyCertaintyCode,
  AllergyInput,
  AllergyKindCode,
  AllergyRemovalReason,
  AllergyRow,
  AllergySeverity,
  AllergyStatus,
  BloodGroup,
  HealthProfileRow,
  HealthProfileStore,
  ReactionInput,
  ReactionRow,
  WhatWasDone,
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
export type Result<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409; code: string; message: string; fields?: FieldError[]; details?: unknown };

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

  async addAllergy(userId: string, patientProfileId: string, input: AllergyBody): Promise<Result<ReturnType<typeof allergyView>> & { created?: boolean }> {
    const checked = checkAllergy(input, true);
    if (!checked.ok) return checked;
    if (input.sourceRecordId && !(await this.store.recordExists(patientProfileId, input.sourceRecordId))) return NOT_FOUND_RECORD;
    // PR-02 §4: the same name is never listed twice. Either the person adds the reaction to the entry, or nothing is saved.
    const existing = findSameName(await this.store.listActiveAllergies(patientProfileId), checked.value.allergenAsTyped!, checked.value.matchedName ?? null);
    if (existing) {
      if (!input.mergeIntoExisting) return alreadyListed(existing);
      // Suspected and Confirmed (and the kind) are never merged: a different answer is changed on the entry itself.
      if ((input.certainty !== undefined && input.certainty !== existing.certainty) || (input.kind !== undefined && input.kind !== existing.kind)) {
        return { ok: false, status: 409, code: 'ALLERGY_DIFFERS', message: 'That entry says something different about how sure or what kind. Edit the entry itself', details: { existingId: existing.id } };
      }
      const reactions = reactionsOf(input, checked.value);
      let row: AllergyRow | null = existing;
      for (const r of reactions) row = (await this.store.addReaction(patientProfileId, existing.id, r, userId)) ?? row;
      return { ok: true, value: allergyView(row), created: false };
    }
    // The store also sets the status to HAS_ALLERGIES: saving an allergy answers the question.
    const row = await this.store.createAllergy(patientProfileId, { ...(checked.value as AllergyInput), reactions: reactionsOf(input, checked.value, false) }, userId);
    return { ok: true, value: allergyView(row), created: true };
  }

  async editAllergy(userId: string, patientProfileId: string, id: string, input: AllergyBody): Promise<Result<ReturnType<typeof allergyView>>> {
    const checked = checkAllergy(input, false);
    if (!checked.ok) return checked;
    if (input.sourceRecordId !== undefined) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid allergy', fields: [{ path: 'sourceRecordId', message: 'The source cannot be changed' }] };
    if (checked.value.allergenAsTyped !== undefined) {
      // A new name must not collide with another active entry.
      const same = findSameName((await this.store.listActiveAllergies(patientProfileId)).filter((a) => a.id !== id), checked.value.allergenAsTyped, checked.value.matchedName ?? null);
      if (same) return alreadyListed(same);
    }
    const row = await this.store.updateAllergy(patientProfileId, id, checked.value, userId, true);
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Allergy not found' };
    return { ok: true, value: allergyView(row) };
  }

  async getAllergy(patientProfileId: string, id: string, medicineNames: (pid: string) => Promise<Array<{ courseId: string; nameAsWritten: string; status: string }>>): Promise<Result<ReturnType<typeof allergyView> & { history: Array<{ action: string; at: string }>; medicines: Array<{ courseId: string; nameAsWritten: string; status: string }> }>> {
    const row = await this.store.getAllergy(patientProfileId, id);
    if (!row) return NOT_FOUND_ALLERGY;
    const [history, courses] = await Promise.all([this.store.allergyHistory(patientProfileId, id), medicineNames(patientProfileId)]);
    const mine = [foldWords(row.allergenAsTyped), ...(row.matchedName ? [foldWords(row.matchedName)] : [])].filter((w) => w.length >= 3);
    const medicines = courses.filter((c) => {
      const n = ` ${foldWords(c.nameAsWritten)} `;
      return mine.some((w) => n.includes(` ${w} `) || ` ${w} `.includes(n));
    });
    return { ok: true, value: { ...allergyView(row), history: history.map((h) => ({ action: h.action, at: h.at.toISOString() })), medicines } };
  }

  async removeAllergy(userId: string, patientProfileId: string, id: string, reason: AllergyRemovalReason | null = null): Promise<boolean> {
    return this.store.softDeleteAllergy(patientProfileId, id, new Date(), userId, reason);
  }

  async listRemoved(patientProfileId: string) {
    return (await this.store.listRemovedAllergies(patientProfileId)).map((a) => ({ ...allergyView(a), removedAt: a.deletedAt!.toISOString(), removalReason: a.removalReason }));
  }

  async restoreAllergy(userId: string, patientProfileId: string, id: string): Promise<Result<ReturnType<typeof allergyView>>> {
    const removed = (await this.store.listRemovedAllergies(patientProfileId)).find((a) => a.id === id);
    if (!removed) return NOT_FOUND_ALLERGY;
    const same = findSameName(await this.store.listActiveAllergies(patientProfileId), removed.allergenAsTyped, removed.matchedName);
    if (same) return alreadyListed(same);
    const row = await this.store.restoreAllergy(patientProfileId, id, userId);
    return row ? { ok: true, value: allergyView(row) } : NOT_FOUND_ALLERGY;
  }

  async addReaction(userId: string, patientProfileId: string, allergyId: string, input: ReactionBody): Promise<Result<ReturnType<typeof allergyView>>> {
    const row = await this.store.addReaction(patientProfileId, allergyId, toReactionInput(input), userId);
    return row ? { ok: true, value: allergyView(row) } : NOT_FOUND_ALLERGY;
  }

  async editReaction(userId: string, patientProfileId: string, allergyId: string, reactionId: string, input: Partial<ReactionBody>): Promise<Result<ReturnType<typeof allergyView>>> {
    const row = await this.store.updateReaction(patientProfileId, allergyId, reactionId, toReactionPatch(input), userId);
    return row ? { ok: true, value: allergyView(row) } : NOT_FOUND_ALLERGY;
  }

  async deleteReaction(userId: string, patientProfileId: string, allergyId: string, reactionId: string): Promise<Result<ReturnType<typeof allergyView>>> {
    const row = await this.store.deleteReaction(patientProfileId, allergyId, reactionId, userId);
    return row ? { ok: true, value: allergyView(row) } : NOT_FOUND_ALLERGY;
  }
}

const NOT_FOUND_ALLERGY = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Allergy not found' } as const;
const NOT_FOUND_RECORD = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Record not found' } as const;

const alreadyListed = (existing: AllergyRow): Result<never> => ({
  ok: false,
  status: 409,
  code: 'ALLERGY_ALREADY_LISTED',
  message: `${existing.allergenAsTyped} is already in your list. Add the reaction to that entry`,
  details: { existingId: existing.id },
});

/** An active entry with the same name (case, spacing and punctuation ignored), on what was typed or the matched name. */
function findSameName(entries: readonly AllergyRow[], allergenAsTyped: string, matchedName: string | null): AllergyRow | undefined {
  const wanted = new Set([foldWords(allergenAsTyped), ...(matchedName ? [foldWords(matchedName)] : [])].filter(Boolean));
  return entries.find((e) => [e.allergenAsTyped, ...(e.matchedName ? [e.matchedName] : [])].some((n) => wanted.has(foldWords(n))));
}

export interface ReactionBody {
  whatHappened?: string | null;
  severity?: AllergySeverity | null;
  when?: { year?: number | null; month?: number | null } | null;
  whatWasDone?: WhatWasDone | null;
  whatWasDoneNote?: string | null;
}

function toReactionInput(r: ReactionBody): ReactionInput {
  return {
    whatHappened: r.whatHappened?.trim() || null,
    severity: r.severity ?? null,
    whenYear: r.when?.year ?? null,
    whenMonth: r.when?.year ? r.when?.month ?? null : null,
    whatWasDone: r.whatWasDone ?? null,
    whatWasDoneNote: r.whatWasDoneNote?.trim() || null,
  };
}

function toReactionPatch(r: Partial<ReactionBody>): Partial<ReactionInput> {
  const out: Partial<ReactionInput> = {};
  if (r.whatHappened !== undefined) out.whatHappened = r.whatHappened?.trim() || null;
  if (r.severity !== undefined) out.severity = r.severity;
  if (r.when !== undefined) {
    out.whenYear = r.when?.year ?? null;
    out.whenMonth = r.when?.year ? r.when?.month ?? null : null;
  }
  if (r.whatWasDone !== undefined) out.whatWasDone = r.whatWasDone;
  if (r.whatWasDoneNote !== undefined) out.whatWasDoneNote = r.whatWasDoneNote?.trim() || null;
  return out;
}

export interface AllergyBody {
  allergenAsTyped?: string;
  matchedName?: string | null;
  category?: AllergyCategory | null;
  /** The older single reaction and severity fields (S04); kept as they were. */
  reaction?: string | null;
  severity?: AllergySeverity | null;
  kind?: AllergyKindCode;
  certainty?: AllergyCertaintyCode;
  notes?: string | null;
  reactions?: ReactionBody[];
  sourceRecordId?: string;
  mergeIntoExisting?: boolean;
}

/** The reactions to save for a body: the list, plus the older single fields as one reaction when they are the only ones given. */
function reactionsOf(body: AllergyBody, checked: Partial<AllergyInput>, includeLegacy = true): ReactionInput[] {
  const list = (body.reactions ?? []).map(toReactionInput);
  if (includeLegacy && list.length === 0 && (checked.reaction || checked.severity)) {
    list.push({ whatHappened: checked.reaction ?? null, severity: checked.severity ?? null, whenYear: null, whenMonth: null, whatWasDone: null, whatWasDoneNote: null });
  }
  return list;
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
  if (input.kind !== undefined) out.kind = input.kind;
  if (input.certainty !== undefined) {
    out.certainty = input.certainty;
    out.certaintySet = true;
  }
  if (input.notes !== undefined) out.notes = input.notes?.trim() || null;
  if (creating) {
    out.matchedName ??= null;
    out.category ??= input.matchedName ? findSuggestion(input.matchedName)?.category ?? null : null;
    out.reaction ??= null;
    out.severity ??= null;
    out.kind ??= 'NOT_SURE';
    out.certainty ??= 'SUSPECTED';
    out.certaintySet ??= false;
    out.notes ??= null;
    out.source = input.sourceRecordId ? 'DOCUMENT' : 'ADDED_BY_YOU';
    out.sourceRecordId = input.sourceRecordId ?? null;
  }
  return { ok: true, value: out };
}

const reactionView = (r: ReactionRow) => ({
  id: r.id,
  whatHappened: r.whatHappened,
  severity: r.severity,
  when: r.whenYear ? { year: r.whenYear, month: r.whenMonth } : null,
  whatWasDone: r.whatWasDone,
  whatWasDoneNote: r.whatWasDoneNote,
  createdAt: r.createdAt.toISOString(),
});

export function allergyView(a: AllergyRow) {
  const reactions = a.reactions ?? [];
  return {
    id: a.id,
    allergenAsTyped: a.allergenAsTyped,
    matchedName: a.matchedName,
    category: a.category,
    reaction: a.reaction,
    severity: a.severity,
    /** Allergy, side effect or not sure. Never merged with certainty. */
    kind: a.kind,
    /** Suspected or Confirmed, as the person said. Never merged with kind. */
    certainty: a.certainty,
    /** False until the person says how sure: the list shows "Add how sure" (never assumed Confirmed). */
    howSureAnswered: a.certaintySet,
    notes: a.notes,
    source: a.source,
    sourceRecordId: a.sourceRecordId,
    editedFromDocument: a.editedFromDocument,
    /** The most severe known reaction, for the list row. */
    mostSevere: mostSevere({ severity: a.severity, reactions: reactions.map((r) => ({ severity: r.severity, whatHappened: r.whatHappened, whenYear: r.whenYear, whenMonth: r.whenMonth, whatWasDone: r.whatWasDone, whatWasDoneNote: r.whatWasDoneNote })) }),
    reactions: reactions.map(reactionView),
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
