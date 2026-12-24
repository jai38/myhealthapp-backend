import {
  DATE_FIELD_KEYS,
  OTHER_SUBTYPES,
  allFieldKeys,
  isPersonField,
  TYPE_DEFS,
  groupDef,
  kindDef,
  validIsoDate,
  type DocumentType,
} from '../ai-extraction/document-types.js';
import { parseChange } from '../reconcile/rules.js';

/**
 * Rules of the review (S-RX-03, D8, D10), as pure functions so they are easy to test and cannot touch the
 * database. The server computes the verification status; the app never does (D3).
 */

export type ItemState =
  | 'needs_check'
  | 'confirmed'
  | 'edited'
  | 'unable_to_verify'
  | 'removed'
  | 'added_by_you'
  | 'not_on_document';
export type FieldSource = 'read' | 'edited' | 'unable' | 'not_on_document';
export type VerificationStatus = 'unverified' | 'partially_verified' | 'verified';

/** Checked by the person: they confirmed it, corrected it, typed it, or said it is not on the document. */
const CHECKED: ReadonlySet<string> = new Set<ItemState>(['confirmed', 'edited', 'added_by_you', 'not_on_document']);
export const isChecked = (state: string): boolean => CHECKED.has(state);

export interface FieldLike {
  key: string;
  readValue: string | null;
  userValue: string | null;
  source: string;
  unclear: boolean;
  asWritten?: string | null;
}

export interface ItemLike {
  group: string;
  kind: string;
  state: string;
  fields: FieldLike[];
}

export interface SectionState {
  found: 'found' | 'none' | 'unreadable';
  decision: 'none' | 'unable' | null;
  /** The person's answer for one required kind that is not on the record, such as "No impression on this report". */
  kindDecisions?: Record<string, 'none' | 'unable'>;
}
export type SectionsState = Record<string, SectionState>;

/** The value in force: the person's when edited, Ayoreni's reading when read, else nothing. */
export function effectiveValue(f: Pick<FieldLike, 'readValue' | 'userValue' | 'source'>): string | null {
  if (f.source === 'edited') return f.userValue;
  if (f.source === 'read') return f.readValue;
  return null;
}

export interface Progress {
  total: number;
  checked: number;
  needAttention: number;
}

/** A note or advice line that says to stop or hold a medicine counts like a medicine line: it has to be checked. */
function isStopNote(item: ItemLike): boolean {
  if (item.kind !== 'note' && item.kind !== 'advice') return false;
  const text = item.fields.find((f) => f.key === 'text');
  return Boolean(text && parseChange(effectiveValue(text)));
}

/**
 * S-RX-03 §12 (RX-VER-01). Units are the blocking items that are not removed, plus each required section
 * that has no item. A unit is resolved when its item is checked, or its empty section was confirmed "none".
 * No units, or none resolved: unverified. All resolved: verified. Otherwise partially verified.
 */
export function computeVerification(
  type: DocumentType,
  items: readonly ItemLike[],
  sections: SectionsState,
): { status: VerificationStatus; progress: Progress } {
  let total = 0;
  let checked = 0;
  let needAttention = 0;
  const def = TYPE_DEFS[type];

  for (const item of items) {
    if (item.state === 'removed') continue;
    const kd = kindDef(type, item.group, item.kind);
    if (!kd?.blocking && !isStopNote(item)) continue;
    total += 1;
    if (isChecked(item.state)) {
      checked += 1;
    } else if (item.state === 'unable_to_verify' || item.fields.some((f) => f.unclear || f.source === 'unable')) {
      needAttention += 1;
    }
  }

  for (const g of def.groups) {
    for (const kind of g.requiredKinds ?? []) {
      if (items.some((i) => i.group === g.group && i.kind === kind && i.state !== 'removed')) continue;
      total += 1;
      if (sections[g.group]?.kindDecisions?.[kind] === 'none') checked += 1;
      else needAttention += 1;
    }
    if (!g.requiredSection) continue;
    const hasItems = items.some((i) => i.group === g.group && i.state !== 'removed');
    if (hasItems) continue;
    total += 1;
    const s = sections[g.group];
    if (s?.decision === 'none') checked += 1;
    else needAttention += 1;
  }

  const status: VerificationStatus = total === 0 || checked === 0 ? 'unverified' : checked === total ? 'verified' : 'partially_verified';
  return { status, progress: { total, checked, needAttention } };
}

// ---------------------------------------------------------------------------------------------------------
// Bill: "Check the total" (DOC-07 section 3.2, BIL-QA-03).

export interface ReadingFlag {
  code: 'CHECK_TOTAL';
  /** The total's own item, so the app can open it. */
  itemId: string;
  /** True once the person has checked the total (Total Is Correct, or an edit): the flag stays as a record, not a prompt. */
  acknowledged: boolean;
}

/** A printed amount as paise: ₹, Rs and INR dropped, Indian or Western grouping commas dropped, at most 2 decimals. */
export function amountToPaise(value: string | null): number | null {
  if (value === null) return null;
  const v = value.replace(/₹|rs\.?|inr/gi, '').replace(/[\s,]/g, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v);
  if (!m) return null;
  return Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0);
}

/** A difference of this much or less is a printed round-off, not a disagreement. */
const ROUND_OFF_PAISE = 100;
/** Printed amounts that legitimately move the total away from the sum of the lines; with one on the bill nothing is judged. */
const TOTAL_MOVERS = /discount|gst|tax|cess|round|adjust|concession|waiver|surcharge|charge|fee/i;

export interface BillItemLike extends ItemLike {
  id: string;
}

/**
 * Ayoreni never calculates or corrects an amount (rule 13); this only compares what is printed and says whether the
 * lines visibly fail to add up. It judges nothing when it cannot be sure: no total or no lines, any amount that is
 * unclear or not a plain number, a line named as a total or sub-total, or a printed discount, tax or other
 * adjustment (the lines then need not add up). The sum is never returned.
 */
export function billFlags(items: readonly BillItemLike[]): ReadingFlag[] {
  const active = items.filter((i) => i.state !== 'removed');
  const total = active.find((i) => i.group === 'amounts' && i.kind === 'total');
  const lines = active.filter((i) => i.group === 'lines' && i.kind === 'line');
  if (!total || lines.length === 0) return [];
  const field = (i: ItemLike, key: string) => i.fields.find((f) => f.key === key);
  const amountOf = (i: ItemLike): number | null => {
    const f = field(i, 'amount');
    return !f || f.unclear || f.source === 'unable' ? null : amountToPaise(effectiveValue(f));
  };
  const printedTotal = amountOf(total);
  if (printedTotal === null) return [];
  if (active.some((i) => i.group === 'amounts' && i.kind === 'amount' && TOTAL_MOVERS.test(effectiveValue(field(i, 'label') ?? { readValue: null, userValue: null, source: 'read' }) ?? ''))) return [];
  let sum = 0;
  for (const line of lines) {
    const description = field(line, 'description');
    if (/total/i.test((description ? effectiveValue(description) : null) ?? '')) return [];
    const amount = amountOf(line);
    if (amount === null) return [];
    sum += amount;
  }
  if (Math.abs(sum - printedTotal) <= ROUND_OFF_PAISE) return [];
  return [{ code: 'CHECK_TOTAL', itemId: total.id, acknowledged: isChecked(total.state) }];
}

function detailsItem(items: readonly ItemLike[]): ItemLike | undefined {
  return items.find((i) => i.group === 'details' && i.kind === 'details' && i.state !== 'removed');
}

function detailsValue(items: readonly ItemLike[], key: string, includeUnchecked: boolean): string | null {
  const d = detailsItem(items);
  if (!d) return null;
  if (!includeUnchecked && !isChecked(d.state)) return null;
  const f = d.fields.find((x) => x.key === key);
  return f ? effectiveValue(f) : null;
}

/**
 * The record's document date (B3): the first date key of the type that holds a real, full calendar date.
 * With `confirmedOnly` the details card must be checked by the person. An unknown date stays null: it is
 * never the upload date and never today.
 */
export function documentDateOf(type: DocumentType, items: readonly ItemLike[], confirmedOnly: boolean): string | null {
  for (const key of TYPE_DEFS[type].dateKeys) {
    const v = detailsValue(items, key, !confirmedOnly);
    const iso = v ? validIsoDate(v, false) : null;
    if (iso) return iso;
  }
  return null;
}

/**
 * The provider or issuer shown on a Documents row: the first of the type's provider fields (lab, centre,
 * hospital, doctor or clinic, issuer, provider) that holds a value on a details card the person has checked.
 * Unchecked readings never count; with none, null.
 */
export function providerOf(type: DocumentType, items: readonly ItemLike[]): string | null {
  for (const key of TYPE_DEFS[type].providerKeys) {
    const v = detailsValue(items, key, false)?.trim();
    if (v) return v;
  }
  return null;
}

/**
 * Row line 2 on Documents and Recently added: what the record holds, from the items the person kept (never from an
 * unchecked reading, rule 10). "4 medicines" (prescription), "12 results" (lab report), "5 doses" (vaccination) or the bill's
 * total as the person confirmed it. Null when the type has no such extra or nothing is checked yet.
 */
export type RowExtra = { kind: 'medicines' | 'results' | 'doses'; count: number } | { kind: 'bill_total'; amount: string };
const KEPT: ReadonlySet<string> = new Set(['confirmed', 'edited', 'added_by_you']);
export function rowExtraOf(type: DocumentType, items: readonly ItemLike[]): RowExtra | null {
  const count = (group: string, kind: string) => items.filter((i) => i.group === group && i.kind === kind && KEPT.has(i.state)).length;
  const counted = (kind: 'medicines' | 'results' | 'doses', n: number): RowExtra | null => (n > 0 ? { kind, count: n } : null);
  switch (type) {
    case 'prescription':
      return counted('medicines', count('medicines', 'medicine'));
    case 'laboratory_report':
      return counted('results', count('results', 'result'));
    case 'vaccination':
      return counted('doses', count('doses', 'dose'));
    case 'medical_bill': {
      const total = items.find((i) => i.group === 'amounts' && i.kind === 'total' && KEPT.has(i.state));
      const f = total?.fields.find((x) => x.key === 'amount');
      const amount = f ? effectiveValue(f)?.trim() : null;
      return amount ? { kind: 'bill_total', amount } : null;
    }
    default:
      return null;
  }
}

export function nameOnDocumentOf(items: readonly ItemLike[]): string | null {
  const v = detailsValue(items, 'nameOnDocument', true);
  return v && v.trim() ? v.trim() : null;
}

// ---------------------------------------------------------------------------------------------------------
// D10: the name on the document against the profile name.

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'smt', 'sri', 'kumari', 'master', 'baby', 'prof', 'late']);

function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !TITLES.has(t));
}

/**
 * Does the name on a document match the profile name? No fuzzy guessing beyond initials: tokens are compared
 * after lower-casing and dropping titles and dots, in any order; a single letter matches the first letter of a
 * name. Every token of the shorter name must be covered by a different token of the longer one, and at least
 * one must match in full (so "R. M." alone matches nothing). Returns null when either name is missing.
 */
export function nameMatchesProfile(documentName: string | null, profileName: string | null | undefined): boolean | null {
  if (!documentName || !profileName) return null;
  const a = nameTokens(documentName);
  const b = nameTokens(profileName);
  if (a.length === 0 || b.length === 0) return null;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const used = new Set<number>();
  let exact = 0;
  for (const t of short) {
    let hit = long.findIndex((u, i) => !used.has(i) && u === t);
    if (hit >= 0) {
      exact += 1;
    } else if (t.length === 1) {
      hit = long.findIndex((u, i) => !used.has(i) && u.startsWith(t));
    } else {
      // The other side may be the initial.
      hit = long.findIndex((u, i) => !used.has(i) && u.length === 1 && t.startsWith(u));
    }
    if (hit < 0) return false;
    used.add(hit);
  }
  // Only initials matched: nothing clearly differs, but nothing is established either.
  return exact > 0 ? true : null;
}

// ---------------------------------------------------------------------------------------------------------
// D8: look-alike check.

const IDENTIFIER_KEYS = ['reportId', 'billNumber', 'admissionNumber', 'referenceId', 'referenceNumber'];

function norm(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(dr|mr|mrs|ms)\b/g, '').replace(/\s+/g, ' ').trim();
}

export interface LookAlikeFacts {
  date: string | null;
  providers: string[];
  signatures: Set<string>;
  identifiers: Set<string>;
}

/** What the look-alike check compares, from a record's current reading (read values count, checked or not). */
export function lookAlikeFacts(type: DocumentType, items: readonly ItemLike[]): LookAlikeFacts {
  const providers = TYPE_DEFS[type].providerKeys
    .map((k) => norm(detailsValue(items, k, true)))
    .filter(Boolean);
  const identifiers = new Set<string>();
  for (const k of IDENTIFIER_KEYS) {
    const v = norm(detailsValue(items, k, true));
    if (v) identifiers.add(`${k}|${v}`);
  }
  const signatures = new Set<string>();
  for (const item of items) {
    if (item.state === 'removed' || item.group === 'details') continue;
    const kd = kindDef(type, item.group, item.kind);
    const main = kd?.primary ? item.fields.find((f) => f.key === kd.primary) : undefined;
    const value = norm(main ? (main.userValue ?? main.asWritten ?? main.readValue) : null);
    if (value) signatures.add(`${item.group}|${item.kind}|${value}`);
  }
  return { date: documentDateOf(type, items, false), providers, signatures, identifiers };
}

/**
 * Same document date and same doctor or provider, plus at least one item or identifier in common. A missing
 * date never matches. A shared medicine alone, without the date and provider, never counts.
 */
export function lookAlikeMatch(a: LookAlikeFacts, b: LookAlikeFacts): Array<'date' | 'provider' | 'items'> | null {
  if (!a.date || !b.date || a.date !== b.date) return null;
  if (!a.providers.some((p) => b.providers.includes(p))) return null;
  const sharedItem = [...a.signatures].some((s) => b.signatures.has(s));
  const sharedId = [...a.identifiers].some((s) => b.identifiers.has(s));
  if (!sharedItem && !sharedId) return null;
  return ['date', 'provider', 'items'];
}

// ---------------------------------------------------------------------------------------------------------
// Edits.

export interface FieldEdit {
  value?: string;
  notOnDocument?: boolean;
}

export type EditProblem = { path: string; message: string };

/** Checks an edit against the item's kind: known key, non-empty text, real date for a date field. */
export function validateFieldEdits(
  type: DocumentType,
  group: string,
  kind: string,
  edits: Record<string, FieldEdit>,
): EditProblem[] {
  const kd = kindDef(type, group, kind);
  const problems: EditProblem[] = [];
  for (const [key, edit] of Object.entries(edits)) {
    if (!kd || !allFieldKeys(kd).includes(key)) {
      problems.push({ path: `fields.${key}`, message: 'Unknown field for this item' });
      continue;
    }
    if (isPersonField(kd, key)) {
      // Notes are the person's own words: text only, never "not on the document".
      if (edit.notOnDocument) problems.push({ path: `fields.${key}`, message: 'Type your note' });
      continue;
    }
    if (edit.notOnDocument) continue;
    const v = (edit.value ?? '').trim();
    if (type === 'other_document' && key === 'subtype' && v && !OTHER_SUBTYPES.some((s) => s.key === v)) {
      problems.push({ path: `fields.${key}`, message: 'Not one of the document subtypes' });
    } else if (!v) {
      problems.push({ path: `fields.${key}`, message: 'A value is required' });
    } else if (DATE_FIELD_KEYS.has(key) && !validIsoDate(v)) {
      problems.push({ path: `fields.${key}`, message: 'Use YYYY-MM-DD (or YYYY-MM or YYYY for a partial date)' });
    }
  }
  return problems;
}

export function isRequiredSection(type: DocumentType, group: string): boolean {
  return Boolean(groupDef(type, group)?.requiredSection);
}
