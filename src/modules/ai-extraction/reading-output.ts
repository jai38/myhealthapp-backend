import { z } from 'zod';
import {
  DATE_FIELD_KEYS,
  DOCUMENT_TYPES,
  TYPE_DEFS,
  canonicalSubtype,
  groupOrder,
  isDocumentType,
  kindDef,
  typeDef,
  validIsoDate,
  type DocumentType,
} from './document-types.js';
import { medicineStopLine, parseChange, type StopLine } from '../reconcile/rules.js';

/**
 * What a reading produces (D4), and the one place that turns a model's raw JSON into it.
 *
 * Everything the model says passes through `normalizeExtraction` / `normalizeClassification` before it is
 * used or stored, in the worker and again in the API. The rules (D5) live here:
 *   - only groups, kinds and fields from the type's definition survive; anything else is dropped
 *   - the literal wording is kept as written; nothing is expanded, converted, rounded or normalised
 *   - a date is kept only when it is a real calendar date; otherwise it is left empty and flagged unclear
 *   - a missing value stays missing, an item with no main value is dropped, a placeholder is never invented
 *   - a section is "none" only when the reading or the page says so; otherwise it is "unreadable" (RX-MAT-17).
 *     A bill's lines and amounts are stricter: only the page itself saying there are no items gives "none"
 *   - a stop or hold line in a medicines list is an instruction, never a medicine to take
 *   - there is no confidence value anywhere
 */

export type SectionFound = 'found' | 'none' | 'unreadable';

export interface Segment {
  fromPage: number;
  toPage: number;
  type: DocumentType;
}

export type Crop = [number, number, number, number];

export interface ExtractedField {
  key: string;
  /** The literal wording on the document. */
  asWritten: string | null;
  /** Ayoreni's reading. Equal to asWritten, except for a date, which is the ISO form. */
  readValue: string | null;
  unclear: boolean;
}

export interface ExtractedItem {
  group: string;
  kind: string;
  section: string | null;
  sourcePage: number | null;
  crop: Crop | null;
  asWritten: string | null;
  fields: ExtractedField[];
}

export interface ReadingOutput {
  suggestedType: DocumentType | null;
  /** "Can't tell" (CLR-09). */
  typeUncertain: boolean;
  /** Two or more segments = a mixed file (CLR-05). */
  segments: Segment[] | null;
  /** The type the items were read for; null when nothing was read. */
  extractedType: DocumentType | null;
  contentRead: boolean;
  sections: Record<string, SectionFound>;
  items: ExtractedItem[];
}

const MAX_TEXT = 2000;
const MAX_ITEMS = 400;

const FieldSchema = z.object({
  key: z.string().min(1).max(60),
  asWritten: z.string().max(MAX_TEXT).nullable(),
  readValue: z.string().max(MAX_TEXT).nullable(),
  unclear: z.boolean(),
});

const ItemSchema = z.object({
  group: z.string().min(1).max(60),
  kind: z.string().min(1).max(60),
  section: z.string().max(200).nullable(),
  sourcePage: z.number().int().min(1).max(1000).nullable(),
  crop: z.tuple([z.number().int().min(0).max(1000), z.number().int().min(0).max(1000), z.number().int().min(0).max(1000), z.number().int().min(0).max(1000)]).nullable(),
  asWritten: z.string().max(MAX_TEXT).nullable(),
  fields: z.array(FieldSchema).max(40),
});

export const ReadingOutputSchema = z.object({
  suggestedType: z.enum(DOCUMENT_TYPES).nullable(),
  typeUncertain: z.boolean(),
  segments: z.array(z.object({ fromPage: z.number().int().min(1), toPage: z.number().int().min(1), type: z.enum(DOCUMENT_TYPES) })).max(10).nullable(),
  extractedType: z.enum(DOCUMENT_TYPES).nullable(),
  contentRead: z.boolean(),
  sections: z.record(z.string(), z.enum(['found', 'none', 'unreadable'])),
  items: z.array(ItemSchema).max(MAX_ITEMS),
});

/** Placeholder names a model may emit when it cannot read a medicine. Never kept as a row (B4). */
const PLACEHOLDER = /(unidentified|unknown|unreadable|illegible|unclear)\b.*\b(medicine|drug|name|item)|please specify|\bn\/a\b|^[-–—?\s.]*$/i;
/** T05-04: the page itself saying there is nothing ("Nil", "None.", "No medicines prescribed"). Never a row. */
const SAYS_NONE = /^(nil|none|no (medicines?|tests?|results?|doses?|diagnosis)( (prescribed|advised|required|given|recorded))?|none (prescribed|advised|required|given|recorded))[\s.]*$/i;
/** T05-01: a bill saying in print that it has no items. */
const BILL_NO_ITEMS = /^no (line )?(items?|charges?)( (billed|listed|charged|recorded))?[\s.]*$/i;
/** Bill sections where the model's bare "none" is not trusted: a blurred bill gets the same answer. */
const PRINTED_NONE_ONLY: ReadonlySet<string> = new Set(['amounts', 'lines']);
/** T05-04: an empty-field mark. Never a row, but no claim that the page says "none". "NA" is also sodium, so it counts only alone. */
const BLANK_MARK = /^(n\.?\s?a\.?|n\/a|not applicable|[-–—]+)[\s.]*$/i;
/** Kinds where such a word is a real value ("Balance: Nil", "Restrictions: None"). */
const VALUE_KINDS: ReadonlySet<string> = new Set(['amount', 'total', 'extra', 'content']);

/** T05-02: the words and marks a printed frequency is made of. Anything else is for the person to check (rule 13). */
const FREQ_TOKEN =
  /^(\d+(\.\d+)?|[½¼¾]|od|bd|bid|tds|tid|qid|qds|qd|qod|eod|hs|qhs|qam|qpm|sos|prn|stat|om|on|mane|nocte|ac|pc|bbf|q\d+h|once|twice|thrice|one|two|three|four|five|six|daily|day|days|night|nightly|morning|afternoon|evening|noon|bedtime|bed|time|times|x|a|an|per|every|each|hour|hours|hourly|hr|hrs|h|week|weeks|weekly|month|months|monthly|fortnight|fortnightly|alternate|other|as|needed|required|when|if|before|after|with|without|food|meal|meals|breakfast|lunch|dinner|empty|stomach|in|at|the|and|or|then|for|of|to|only|tab|tabs|tablet|tablets|cap|caps|capsule|capsules|drop|drops|puff|puffs|ml|tsp|tbsp|spoon|spoons|unit|units|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/;
/** At least one token has to say how often. */
const FREQ_CORE = /^(\d+(\.\d+)?|[½¼¾]|od|bd|bid|tds|tid|qid|qds|qd|qod|eod|hs|qhs|qam|qpm|sos|prn|stat|om|mane|nocte|bbf|q\d+h|once|twice|thrice|daily|nightly|morning|afternoon|evening|night|noon|bedtime|hourly|weekly|monthly|fortnightly|needed|required|alternate)$/;

export function knownFrequency(value: string): boolean {
  const tokens = value
    .toLowerCase()
    // "Q.I.D." and "b. d." are qid and bd.
    .replace(/\b([a-z])\.\s?(?=[a-z]\b)/g, '$1')
    .replace(/(\d)\s*\/\s*(\d)/g, '$1 $2')
    // "1tab", "3times", "8hourly" come apart; "q8h" stays one token.
    .replace(/\bq\s?(\d+)\s?h(rs?|ourly)?\b/g, 'q$1h')
    .replace(/(?<![a-z\d])(\d+)(?=[a-z])/g, '$1 ')
    .replace(/([½¼¾])/g, ' $1 ')
    .split(/[\s,;:()&+*×\-–—./]+/)
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => FREQ_TOKEN.test(t)) && tokens.some((t) => FREQ_CORE.test(t));
}

/** A government id number (12 digits, as Aadhaar prints) or the word for one: never extracted (DOC-06 VAC-D05). */
const GOVT_ID = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|aadh?aa?r|passport\s*(no|number)?/i;
/** A card number or a UPI id: never extracted from a bill (DOC-07 BIL-A04). */
const PAYMENT_ID = /\b(?:\d[ -]?){13,19}\b|[a-z0-9._-]{2,}@[a-z]{2,}/i;

/** A sign in the as-written text that part of it could not be read. */
const ILLEGIBLE = /[?？\uFFFD]|\b(illegible|unreadable)\b|[[(]\s*(unclear|\.{2,}|…)\s*[\])]/i;

/** The numbers in a text, in order ("1,50,000" is one number). */
const numbersIn = (text: string): string[] => text.replace(/(?<=\p{Nd}),(?=\p{Nd})/gu, '').match(/\p{Nd}+(\.\p{Nd}+)?/gu) ?? [];

/** Whether every number of `value` appears in `source`, in the same order. */
function numbersAppearIn(value: string, source: string): boolean {
  const have = numbersIn(source);
  let from = 0;
  return numbersIn(value).every((n) => {
    const at = have.indexOf(n, from);
    from = at + 1;
    return at >= 0;
  });
}

/**
 * Rule 13 safety net for medicine fields: flag, never change. A field is unclear when its as-written text has an
 * illegible marker, when the model's value has a number that text does not, or when the printed line has a marker
 * and the field has a number the line does not.
 */
function doubtfulMedicineField(asWritten: string, modelValue: string | null, line: string | null): boolean {
  if (ILLEGIBLE.test(asWritten)) return true;
  if (modelValue !== null && !numbersAppearIn(modelValue, asWritten)) return true;
  return line !== null && ILLEGIBLE.test(line) && !numbersAppearIn(asWritten, line);
}

function clean(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const t = value.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.slice(0, MAX_TEXT);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function normalizeCrop(value: unknown): Crop | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const nums = value.map((n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 1000)) return null;
  const [ymin, xmin, ymax, xmax] = nums as Crop;
  if (ymin >= ymax || xmin >= xmax) return null;
  return [ymin, xmin, ymax, xmax];
}

function normalizePage(value: unknown, pageCount: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 1 && value <= pageCount ? value : null;
}

/** An empty details card: what a type with no content reading (genetic), or a read with no details, starts from. */
export function emptyDetailsItem(type: DocumentType): ExtractedItem {
  const def = kindDef(type, 'details', 'details')!;
  return {
    group: 'details',
    kind: 'details',
    section: null,
    sourcePage: null,
    crop: null,
    asWritten: null,
    fields: def.fields.map((key) => ({ key, asWritten: null, readValue: null, unclear: false })),
  };
}

function normalizeFields(type: DocumentType, group: string, kind: string, raw: unknown, line: string | null): ExtractedField[] {
  const def = kindDef(type, group, kind);
  if (!def) return [];
  const rawFields = asObject(raw) ?? {};
  const out: ExtractedField[] = [];
  for (const key of def.fields) {
    const entry = rawFields[key];
    const obj = asObject(entry);
    // A field may be sent as a bare string or as { text, value, unclear }.
    const text = clean(obj ? (obj.text ?? obj.value) : entry);
    const rawValue = obj ? clean(obj.value) : null;
    const flaggedUnclear = obj ? obj.unclear === true : false;
    if (text === null && rawValue === null) {
      out.push({ key, asWritten: null, readValue: null, unclear: false });
      continue;
    }
    const literal = text ?? rawValue;
    if (type === 'other_document' && key === 'subtype') {
      // The tag is one of the seven subtypes when the reading names one; any other wording stays as printed.
      out.push({ key, asWritten: literal, readValue: canonicalSubtype(literal) ?? literal, unclear: flaggedUnclear });
      continue;
    }
    if (DATE_FIELD_KEYS.has(key)) {
      // The printed wording stays; the reading is an ISO date only when it really is one. Never guessed, never today.
      const iso = validIsoDate(rawValue ?? literal ?? '');
      out.push({ key, asWritten: literal, readValue: iso, unclear: iso === null || flaggedUnclear });
    } else {
      const doubtful =
        group === 'medicines' && literal !== null && (doubtfulMedicineField(literal, rawValue, line) || (key === 'frequency' && !knownFrequency(literal)));
      out.push({ key, asWritten: literal, readValue: literal, unclear: flaggedUnclear || doubtful });
    }
  }
  return out;
}

function guardFields(type: DocumentType, kind: string, fields: ExtractedField[]): ExtractedField[] {
  return fields.map((f) => {
    const value = f.asWritten ?? '';
    const isGovtIdType = type === 'vaccination' || type === 'other_document';
    // The certificate and reference id fields too (T05-17): other reference formats pass the pattern.
    if (isGovtIdType && value && (GOVT_ID.test(value) || /aadh?aa?r|passport/i.test(value))) {
      return { key: f.key, asWritten: null, readValue: null, unclear: false };
    }
    if (type === 'medical_bill' && kind === 'payment_mode' && value && PAYMENT_ID.test(value)) {
      return { key: f.key, asWritten: null, readValue: null, unclear: false };
    }
    return f;
  });
}

/** Where a stop or hold instruction goes for each type with a medicines list (the reconcile step reads these). */
const STOP_LINE_HOME: Partial<Record<DocumentType, { group: string; kind: string }>> = {
  prescription: { group: 'diagnoses_notes', kind: 'note' },
  consultation: { group: 'notes', kind: 'advice' },
  hospitalization: { group: 'medicine_changes', kind: 'medicine_change' },
};

/** A medicine item that is only a stop or hold line, rewritten as that instruction. The printed wording is kept. */
function asInstruction(item: ExtractedItem, stop: StopLine, home: { group: string; kind: string }): ExtractedItem {
  // The printed line when it says it by itself; otherwise the verb and the name, flagged for the person to check.
  const printed = parseChange(item.asWritten) ? item.asWritten : null;
  const text = printed ?? `${stop.action === 'hold' ? 'Hold' : 'Stop'} ${stop.medicine}`;
  const unclear = printed === null || ILLEGIBLE.test(printed) || item.fields.some((f) => f.key === 'medicineName' && f.unclear);
  return { ...item, group: home.group, kind: home.kind, fields: [{ key: 'text', asWritten: text, readValue: text, unclear }] };
}

/**
 * The model's extraction JSON for `type` becomes a ReadingOutput. `pageCount` bounds page numbers.
 * Idempotent: running it over its own output changes nothing, so the API can re-check a worker's result.
 * `printedNone` is only for that re-check: the groups an earlier pass already found printed as "none" on the page.
 */
export function normalizeExtraction(
  type: DocumentType,
  raw: unknown,
  pageCount: number,
  printedNone: ReadonlySet<string> = new Set(),
): Pick<ReadingOutput, 'sections' | 'items'> {
  const def = typeDef(type);
  const root = asObject(raw) ?? {};
  const rawItems = Array.isArray(root.items) ? root.items : [];
  const rawSections = asObject(root.sections) ?? {};

  const items: ExtractedItem[] = [];
  let details: ExtractedItem | null = null;
  const saidNone = new Set<string>();

  for (const entry of rawItems.slice(0, MAX_ITEMS)) {
    const obj = asObject(entry);
    if (!obj) continue;
    const group = clean(obj.group);
    const kind = clean(obj.kind);
    if (!group || !kind) continue;
    const kd = kindDef(type, group, kind);
    if (!kd) continue; // not a group or kind of this type

    const rawFields = obj.fields;
    let line = clean(obj.line ?? obj.asWritten);
    const fields = guardFields(type, kind, normalizeFields(type, group, kind, Array.isArray(rawFields) ? fieldsFromList(rawFields) : rawFields, line));
    const primary = kd.primary ? fields.find((f) => f.key === kd.primary) : undefined;
    if (kd.primary) {
      // No main value, or a placeholder in its place: no row (B4). The section then reads as unreadable, not as "none".
      if (!primary || primary.readValue === null && primary.asWritten === null) continue;
      const main = primary.asWritten ?? '';
      if (!VALUE_KINDS.has(kind)) {
        if (SAYS_NONE.test(main) || (type === 'medical_bill' && group === 'lines' && BILL_NO_ITEMS.test(main))) {
          saidNone.add(group);
          continue;
        }
        if (BLANK_MARK.test(main) && fields.every((f) => f === primary || f.asWritten === null)) continue;
      }
      if (PLACEHOLDER.test(main) && !BLANK_MARK.test(main)) continue;
    } else if (fields.every((f) => f.asWritten === null)) {
      // A details card with nothing in it is made below; do not keep an empty duplicate.
      if (group !== 'details') continue;
    }

    // The whole printed line must not carry the ID number the fields had to drop.
    if ((type === 'vaccination' || type === 'other_document') && line !== null && GOVT_ID.test(line)) line = null;

    const item: ExtractedItem = {
      group,
      kind,
      section: clean(obj.section)?.slice(0, 200) ?? null,
      sourcePage: normalizePage(obj.page ?? obj.sourcePage, pageCount),
      crop: normalizeCrop(obj.box ?? obj.crop),
      asWritten: line,
      fields,
    };
    if (group === 'details') {
      details ??= item;
      continue;
    }
    const home = STOP_LINE_HOME[type];
    if (home && group === 'medicines') {
      const read = (key: string) => item.fields.find((f) => f.key === key)?.asWritten ?? null;
      const stop = medicineStopLine(read('medicineName'), read('instructions'), item.asWritten);
      if (stop && !stop.mixed) {
        items.push(asInstruction(item, stop, home));
        continue;
      }
    }
    items.push(item);
  }

  const withDetails: ExtractedItem[] = [details ?? emptyDetailsItem(type), ...items];
  withDetails.sort((a, b) => groupOrder(type, a.group) - groupOrder(type, b.group));

  const sections: Record<string, SectionFound> = {};
  for (const g of def.groups) {
    if (g.single) continue;
    const hasItems = withDetails.some((i) => i.group === g.group);
    if (hasItems) {
      sections[g.group] = 'found';
      continue;
    }
    const said = clean(rawSections[g.group])?.toLowerCase();
    // T05-01, rule 13: "none" only when the reading or the page says so. A group not reported is not read.
    const printed = saidNone.has(g.group) && said !== 'unreadable';
    const none = type === 'medical_bill' && PRINTED_NONE_ONLY.has(g.group) ? printed || printedNone.has(g.group) : said === 'none' || printed;
    sections[g.group] = none ? 'none' : 'unreadable';
  }
  return { sections, items: withDetails };
}

/**
 * T04-18, rule 13: whether nothing at all was read: no field, no line, and no words anywhere saying "none". A blank or
 * broken page looks like this, and a model may still answer "none" for its sections. That is unreadable, never "none".
 */
export function readNothing(raw: unknown, items: readonly ExtractedItem[]): boolean {
  if (items.some((i) => i.asWritten !== null || i.fields.some((f) => f.asWritten !== null || f.readValue !== null))) return false;
  const root = asObject(raw) ?? {};
  const rawItems = Array.isArray(root.items) ? root.items : [];
  return !rawItems.some((entry) => {
    const o = asObject(entry);
    if (!o) return false;
    const fields = Array.isArray(o.fields) ? fieldsFromList(o.fields) : (asObject(o.fields) ?? {});
    const texts = [o.line, o.asWritten, ...Object.values(fields).map((v) => (asObject(v) ? (asObject(v)!.text ?? asObject(v)!.value) : v))];
    return texts.some((t) => {
      const c = clean(t);
      return c !== null && SAYS_NONE.test(c);
    });
  });
}

/** The model may list fields as [{ key, text, unclear }] instead of an object. */
function fieldsFromList(list: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of list) {
    const o = asObject(e);
    const key = o ? clean(o.key) : null;
    if (key && o) out[key] = o;
  }
  return out;
}

export interface Classification {
  suggestedType: DocumentType | null;
  typeUncertain: boolean;
  segments: Segment[] | null;
}

/**
 * Classification JSON: { type, segments? }. An unknown or missing type is "can't tell" (no guess). Segments
 * count only when there are two or more of them, they stay in range and in order, and cover the pages.
 */
export function normalizeClassification(raw: unknown, pageCount: number): Classification {
  const root = asObject(raw) ?? {};
  const type = clean(root.type)?.toLowerCase();
  const segments = normalizeSegments(root.segments, pageCount);
  if (segments && segments.length >= 2) {
    return { suggestedType: null, typeUncertain: false, segments };
  }
  if (type && isDocumentType(type)) return { suggestedType: type, typeUncertain: false, segments: null };
  return { suggestedType: null, typeUncertain: true, segments: null };
}

export function normalizeSegments(raw: unknown, pageCount: number): Segment[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Segment[] = [];
  for (const e of raw.slice(0, 10)) {
    const o = asObject(e);
    if (!o) return null;
    const type = clean(o.type)?.toLowerCase();
    const from = o.fromPage;
    const to = o.toPage;
    if (!type || !isDocumentType(type) || typeof from !== 'number' || typeof to !== 'number') return null;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > pageCount) return null;
    out.push({ fromPage: from, toPage: to, type });
  }
  if (out.length === 0) return null;
  // Contiguous and covering 1..pageCount, or it is not a split we can offer.
  let next = 1;
  for (const s of out) {
    if (s.fromPage !== next) return null;
    next = s.toPage + 1;
  }
  if (next !== pageCount + 1) return null;
  return out;
}

/** Cheap structural re-check of a worker's payload before it is stored (defence in depth). */
export function reparseReadingOutput(payload: unknown, pageCount: number): ReadingOutput {
  const parsed = ReadingOutputSchema.parse(payload);
  const out: ReadingOutput = { ...parsed, segments: parsed.segments };
  if (parsed.extractedType) {
    const printedNone = new Set(Object.entries(parsed.sections).filter(([, found]) => found === 'none').map(([g]) => g));
    const again = normalizeExtraction(parsed.extractedType, { items: parsed.items.map(toRawItem), sections: parsed.sections }, pageCount, printedNone);
    out.items = parsed.contentRead ? again.items : [emptyDetailsItem(parsed.extractedType)];
    out.sections = parsed.contentRead ? again.sections : {};
  } else {
    out.items = [];
    out.sections = {};
  }
  if (parsed.extractedType === 'genetic_report') out.contentRead = false;
  return out;
}

function toRawItem(item: ExtractedItem): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const f of item.fields) {
    // Re-feed the stored reading: dates by their ISO value, the rest by their literal text.
    fields[f.key] = { text: f.asWritten, value: DATE_FIELD_KEYS.has(f.key) ? f.readValue : undefined, unclear: f.unclear };
  }
  return { group: item.group, kind: item.kind, section: item.section, page: item.sourcePage, box: item.crop, line: item.asWritten, fields };
}

export { TYPE_DEFS };
