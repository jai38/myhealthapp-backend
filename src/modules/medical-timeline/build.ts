import type { Prisma } from '@prisma/client';
import { canonicalSubtype, OTHER_SUBTYPES, type DocumentType } from '../ai-extraction/document-types.js';
import { effectiveValue, isChecked, type VerificationStatus } from '../records/review-rules.js';
import { verificationOf, typeOrNull } from '../records/reading-view.js';
import { dateInfo, writtenDate, type DateInfo } from './dates.js';

/**
 * R-TL-01 / Plan v2 Phase 9 D4: the timeline is a view built at read time. Nothing here is stored, written or sent
 * to a log. D1: a title, a date, a count or a search word comes only from what the person typed or CHECKED (an item
 * in the state confirmed, edited, added_by_you or not_on_document). An unchecked record is still listed, as "Not
 * checked yet", with no date and a plain type word, so the person can go and check it. The upload date is never a
 * health date. No dose is read or listed (rules 14 and 15).
 */

export const FILTER_TYPES = ['VISITS', 'HOSPITAL', 'TESTS', 'MEDICINES', 'VACCINATIONS', 'CONDITIONS', 'REACTIONS'] as const;
export type FilterType = (typeof FILTER_TYPES)[number];

export type EntryType =
  | 'VISIT'
  | 'HOSPITAL_STAY'
  | 'PROCEDURE'
  | 'LAB_REPORT'
  | 'SCAN'
  | 'PRESCRIPTION'
  | 'VACCINATION'
  | 'MEDICINE'
  | 'MEDICINE_TAKEN'
  | 'CONDITION'
  | 'REACTION'
  | 'OTHER_DOCUMENT'
  | 'RESTRICTED';

/** Same-day order (R-TL-01 section 2): stay, visit, procedure, tests, prescription, vaccination, medicines, conditions, reactions. */
const RANK: Record<EntryType, number> = {
  HOSPITAL_STAY: 10,
  VISIT: 20,
  OTHER_DOCUMENT: 25,
  PROCEDURE: 30,
  LAB_REPORT: 40,
  SCAN: 41,
  PRESCRIPTION: 50,
  VACCINATION: 60,
  MEDICINE: 70,
  MEDICINE_TAKEN: 71,
  CONDITION: 80,
  REACTION: 90,
  RESTRICTED: 95,
};

const FILTER_OF: Record<EntryType, FilterType | null> = {
  VISIT: 'VISITS',
  OTHER_DOCUMENT: 'VISITS',
  HOSPITAL_STAY: 'HOSPITAL',
  PROCEDURE: 'HOSPITAL',
  LAB_REPORT: 'TESTS',
  SCAN: 'TESTS',
  PRESCRIPTION: 'MEDICINES',
  MEDICINE: 'MEDICINES',
  MEDICINE_TAKEN: 'MEDICINES',
  VACCINATION: 'VACCINATIONS',
  CONDITION: 'CONDITIONS',
  REACTION: 'REACTIONS',
  RESTRICTED: null,
};

export interface Opens {
  type: 'RECORD' | 'MEDICINE' | 'CONDITION' | 'REACTION';
  id: string;
}

export interface Entry {
  /** Opaque: r_ (record), p_ (procedure item), v_ (vaccine dose item), c_ (course event), s_ and o_ (condition started and over), x_ (reaction). */
  id: string;
  type: EntryType;
  /** The filter chip this entry falls under. Null only for a restricted record, which shows under All. */
  filterType: FilterType | null;
  /** MEDICINE: STARTED | PAUSED | RESUMED | EXTENDED | STOPPED | FINISHED. MEDICINE_TAKEN: TOOK. CONDITION: STARTED | OVER. */
  kind: string | null;
  title: string;
  detail: string | null;
  /** Null: no checked date ("Dates not known"). */
  date: DateInfo | null;
  /** A stay with a checked admission and no checked discharge: "Since 3 Nov". */
  ongoing: boolean;
  /** The medicine of a course entry, as the person wrote it. */
  subject: string | null;
  /** A stop or pause reason, in the person's words. */
  reason: string | null;
  /** EXTENDED: the new end date. */
  newEndDate: string | null;
  /** Records only: verified | partially_verified | unverified. Null for what the person entered (medicines, conditions, reactions). */
  status: VerificationStatus | null;
  progress: { checked: number; total: number } | null;
  /** True when nothing on the record is checked yet: the row reads "Not checked yet". */
  notChecked: boolean;
  restricted: boolean;
  /** A private condition (shown with a lock; never shared). */
  isPrivate: boolean;
  /** CONDITION: CONFIRMED | SUSPECTED, shown as "Doctor confirmed" or "Not confirmed". */
  certainty: string | null;
  opens: Opens;
  /** A procedure entry's stay. */
  parentEntryId: string | null;
  /** A stay's checked procedures, dated or not. */
  contains: Array<{ itemId: string; entryId: string | null; title: string; date: DateInfo | null }>;
}

export interface Hay {
  field: string;
  text: string;
}

export interface Built {
  entry: Entry;
  recordId: string | null;
  courseId: string | null;
  conditionId: string | null;
  /** Checked words only (D6). Empty for a restricted record. */
  hay: Hay[];
  rank: number;
  /** A stable order within a day and type. */
  ord: string;
}

// ---------------------------------------------------------------------------------------------------- loaded rows

export const recordSelect = {
  id: true,
  documentType: true,
  isRestricted: true,
  readings: {
    where: { supersededAt: null },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
    select: {
      extractedType: true,
      sections: true,
      items: {
        select: {
          id: true,
          groupKey: true,
          kind: true,
          position: true,
          section: true,
          state: true,
          fields: { select: { key: true, position: true, readValue: true, userValue: true, source: true, unclear: true, asWritten: true } },
        },
      },
    },
  },
} satisfies Prisma.HealthRecordSelect;

export type RecordRow = Prisma.HealthRecordGetPayload<{ select: typeof recordSelect }>;
export type EventRow = Prisma.CourseEventGetPayload<{ include: { course: { select: { nameAsWritten: true; strength: true } } } }>;
export type ConditionRow = Prisma.ConditionGetPayload<object>;
/** A reaction with a When (typed by the person). The allergy table itself is read only in the health-profile module. */
export interface ReactionRow {
  id: string;
  allergyId: string;
  allergenAsTyped: string;
  whatHappened: string | null;
  severity: string | null;
  whatWasDone: string | null;
  whenYear: number | null;
  whenMonth: number | null;
}

export interface LItem {
  id: string;
  group: string;
  kind: string;
  position: number;
  section: string | null;
  state: string;
  fields: Array<{ key: string; position: number; readValue: string | null; userValue: string | null; source: string; unclear: boolean; asWritten: string | null }>;
}

export interface LRecord {
  id: string;
  type: DocumentType;
  isRestricted: boolean;
  items: LItem[];
  status: VerificationStatus;
  progress: { checked: number; total: number };
}

export function toLRecord(row: RecordRow): LRecord | null {
  const type = typeOrNull(row.documentType);
  if (!type) return null;
  const reading = row.readings[0];
  // A reading made for another type than the confirmed one says nothing about this record.
  const usable = reading && typeOrNull(reading.extractedType) === type ? reading : undefined;
  const items: LItem[] = (usable?.items ?? []).map((i) => ({
    id: i.id,
    group: i.groupKey,
    kind: i.kind,
    position: i.position,
    section: i.section,
    state: i.state,
    fields: i.fields,
  }));
  const v = verificationOf(
    type,
    usable ? { extractedType: usable.extractedType, sections: usable.sections, items: usable.items.map((i) => ({ groupKey: i.groupKey, kind: i.kind, state: i.state, fields: i.fields })) } : undefined,
  );
  return { id: row.id, type, isRestricted: row.isRestricted, items, status: v.status, progress: { checked: v.progress.checked, total: v.progress.total } };
}

// ---------------------------------------------------------------------------------------------------- field access

const live = (i: LItem): boolean => i.state !== 'removed';
export const itemChecked = (i: LItem): boolean => isChecked(i.state);

/** What the field says, whether or not it is checked. For the preview of an unchecked record only. */
export function rawValue(i: LItem, key: string): string | null {
  const f = i.fields.find((x) => x.key === key);
  const v = f ? effectiveValue(f)?.trim() : null;
  return v ? v : null;
}

/** The value only if its item is checked (D1). */
export const checkedValue = (i: LItem | undefined, key: string): string | null => (i && itemChecked(i) ? rawValue(i, key) : null);

export function detailsOf(r: LRecord): LItem | undefined {
  return r.items.find((i) => i.group === 'details' && i.kind === 'details' && live(i));
}

const checkedItems = (r: LRecord, kind: string): LItem[] => r.items.filter((i) => i.kind === kind && live(i) && itemChecked(i)).sort((a, b) => a.position - b.position);

const join = (...parts: Array<string | null | undefined>): string | null => {
  const p = parts.filter((x): x is string => Boolean(x));
  return p.length > 0 ? p.join(' · ') : null;
};

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The first of the keys whose checked value is a real date as written (a full day, or a month or a year on its own). */
function pickDate(details: LItem | undefined, picks: Array<[string, string]>): { value: string; basis: string } | null {
  for (const [key, basis] of picks) {
    const v = writtenDate(checkedValue(details, key));
    if (v) return { value: v, basis };
  }
  return null;
}

// Words searched on a record: only these checked fields, never an identifier, a result value or the patient's own name.
const SEARCH_KEYS = new Set([
  'doctorName', 'clinicName', 'specialty', 'hospitalName', 'department', 'treatingDoctor', 'labName', 'referredBy', 'centreName', 'reportedBy',
  'testType', 'bodyPart', 'issuer', 'title', 'medicineName', 'testName', 'vaccineName', 'brand', 'name', 'text', 'label', 'content',
]);

function recordHay(r: LRecord): Hay[] {
  if (r.isRestricted || r.type === 'genetic_report') return [];
  const out: Hay[] = [];
  for (const i of r.items) {
    if (!live(i) || !itemChecked(i)) continue;
    for (const f of i.fields) {
      if (f.key === 'subtype') {
        const sub = canonicalSubtype(effectiveValue(f));
        if (sub) out.push({ field: 'subtype', text: OTHER_SUBTYPES.find((s) => s.key === sub)!.label });
        continue;
      }
      if (!SEARCH_KEYS.has(f.key)) continue;
      const v = effectiveValue(f)?.trim();
      if (v) out.push({ field: f.key, text: v });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- records

const blank = (): Omit<Entry, 'id' | 'type' | 'filterType' | 'title' | 'opens'> => ({
  kind: null,
  detail: null,
  date: null,
  ongoing: false,
  subject: null,
  reason: null,
  newEndDate: null,
  status: null,
  progress: null,
  notChecked: false,
  restricted: false,
  isPrivate: false,
  certainty: null,
  parentEntryId: null,
  contains: [],
});

function make(type: EntryType, id: string, title: string, opens: Opens, over: Partial<Entry>): Entry {
  return { ...blank(), id, type, filterType: FILTER_OF[type], title, opens, ...over };
}

const recordFacts = (r: LRecord): Partial<Entry> => ({
  status: r.status,
  progress: r.progress,
  notChecked: r.status === 'unverified',
});

/** Every entry one saved record makes. Bills never reach here (they are never on the timeline). */
export function recordEntries(r: LRecord): Built[] {
  if (r.type === 'medical_bill') return [];
  const opens: Opens = { type: 'RECORD', id: r.id };
  const facts = recordFacts(r);
  const hay = recordHay(r);
  const d = detailsOf(r);
  const out: Built[] = [];
  const push = (entry: Entry, extra: Partial<Built> = {}): Built => {
    const b: Built = { entry, recordId: r.id, courseId: null, conditionId: null, hay, rank: RANK[entry.type], ord: entry.id, ...extra };
    out.push(b);
    return b;
  };
  const c = (key: string) => checkedValue(d, key);

  if (r.isRestricted || r.type === 'genetic_report') {
    // A neutral "Restricted record": no name, no detail, no words (DOC-08). Only the checked report date places it.
    const dt = r.type === 'genetic_report' ? pickDate(d, [['reportDate', 'REPORT']]) : null;
    push(make('RESTRICTED', `r_${r.id}`, 'Restricted record', opens, { ...facts, restricted: true, date: dt ? dateInfo(dt.value, dt.basis) : null }), { hay: [] });
    return out;
  }

  switch (r.type) {
    case 'consultation': {
      const dt = pickDate(d, [['visitDate', 'VISIT']]);
      push(make('VISIT', `r_${r.id}`, join('Visit', c('doctorName'))!, opens, { ...facts, detail: join(c('specialty'), c('clinicName')), date: dt ? dateInfo(dt.value, dt.basis) : null }));
      break;
    }
    case 'hospitalization': {
      const admission = writtenDate(c('admissionDate'));
      const discharge = writtenDate(c('dischargeDate'));
      const procs = checkedItems(r, 'procedure');
      let date: DateInfo | null = null;
      let ongoing = false;
      if (admission) {
        date = dateInfo(admission, 'ADMISSION', { to: discharge });
        ongoing = discharge === null;
      } else if (discharge) {
        date = dateInfo(discharge, 'DISCHARGE');
      }
      const stayId = `r_${r.id}`;
      const children: Built[] = [];
      const contains: Entry['contains'] = [];
      for (const p of procs) {
        const name = rawValue(p, 'name');
        if (!name) continue;
        const pd = writtenDate(rawValue(p, 'date'));
        const eid = pd ? `p_${p.id}` : null;
        contains.push({ itemId: p.id, entryId: eid, title: `Procedure · ${name}`, date: pd ? dateInfo(pd, 'PROCEDURE') : null });
        if (pd) {
          const hospital = c('hospitalName');
          const pe = make('PROCEDURE', `p_${p.id}`, `Procedure · ${name}`, opens, {
            ...facts,
            detail: hospital ? `During your stay at ${hospital}` : 'During a hospital stay',
            date: dateInfo(pd, 'PROCEDURE'),
            parentEntryId: stayId,
          });
          children.push({ entry: pe, recordId: r.id, courseId: null, conditionId: null, hay: [{ field: 'name', text: name }], rank: RANK.PROCEDURE, ord: pe.id });
        }
      }
      push(
        make('HOSPITAL_STAY', stayId, join('Hospital stay', c('hospitalName'))!, opens, {
          ...facts,
          detail: procs.length > 0 ? plural(procs.length, 'procedure', 'procedures') : null,
          date,
          ongoing,
          contains,
        }),
      );
      out.push(...children);
      break;
    }
    case 'laboratory_report': {
      const dt = pickDate(d, [['collectedDate', 'COLLECTION'], ['reportedDate', 'REPORT']]);
      const results = checkedItems(r, 'result');
      const panels = [...new Set(results.map((i) => i.section?.trim()).filter((x): x is string => Boolean(x)))];
      push(
        make('LAB_REPORT', `r_${r.id}`, join('Lab report', panels.length === 1 ? panels[0] : null)!, opens, {
          ...facts,
          detail: join(results.length > 0 ? plural(results.length, 'result', 'results') : null, c('labName')),
          date: dt ? dateInfo(dt.value, dt.basis) : null,
        }),
      );
      break;
    }
    case 'imaging_report': {
      const dt = pickDate(d, [['studyDate', 'STUDY'], ['reportDate', 'REPORT']]);
      push(make('SCAN', `r_${r.id}`, join(c('testType'), c('bodyPart')) ?? 'Scan', opens, { ...facts, detail: c('centreName'), date: dt ? dateInfo(dt.value, dt.basis) : null }));
      break;
    }
    case 'prescription': {
      const dt = pickDate(d, [['documentDate', 'DOCUMENT']]);
      const meds = checkedItems(r, 'medicine');
      push(
        make('PRESCRIPTION', `r_${r.id}`, join('Prescription', c('doctorName'))!, opens, {
          ...facts,
          detail: meds.length > 0 ? plural(meds.length, 'medicine', 'medicines') : null,
          date: dt ? dateInfo(dt.value, dt.basis) : null,
        }),
      );
      break;
    }
    case 'vaccination': {
      // One entry per CHECKED dose with a CHECKED date given. A checked dose with no date stays with its document.
      const doses = checkedItems(r, 'dose');
      let placed = 0;
      for (const dose of doses) {
        const given = writtenDate(rawValue(dose, 'dateGiven'));
        if (!given) continue;
        placed += 1;
        const name = rawValue(dose, 'vaccineName');
        const label = rawValue(dose, 'doseLabel');
        const e = make('VACCINATION', `v_${dose.id}`, join('Vaccination', name, label)!, opens, { ...facts, detail: c('issuer'), date: dateInfo(given, 'DOSE') });
        const doseHay = [name, label, rawValue(dose, 'brand'), c('issuer')].filter((x): x is string => Boolean(x)).map((text) => ({ field: 'dose', text }));
        push(e, { hay: doseHay });
      }
      // A record nobody has checked yet is still listed, so it can be checked. A checked one with no dated dose is not placed.
      if (placed === 0 && doses.length === 0) push(make('VACCINATION', `r_${r.id}`, 'Vaccination', opens, facts));
      break;
    }
    case 'other_document': {
      const dt = pickDate(d, [['documentDate', 'DOCUMENT']]);
      const sub = canonicalSubtype(c('subtype'));
      const subLabel = sub && sub !== 'unclassified' ? OTHER_SUBTYPES.find((s) => s.key === sub)!.label : null;
      push(make('OTHER_DOCUMENT', `r_${r.id}`, join(subLabel ?? c('title') ?? 'Document', c('issuer'))!, opens, { ...facts, date: dt ? dateInfo(dt.value, dt.basis) : null }));
      break;
    }
    default:
      break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- courses

const KIND_OF: Record<string, string> = { STARTED: 'STARTED', PAUSED: 'PAUSED', RESUMED: 'RESUMED', STOPPED: 'STOPPED', COMPLETED: 'FINISHED', EXTENDED: 'EXTENDED', RECORDED: 'TOOK' };

export function medicineSubject(name: string, strength: string | null): string {
  const s = strength?.trim();
  return s && !name.toLowerCase().includes(s.toLowerCase()) ? `${name} ${s}` : name;
}

const iso = (d: Date): string => d.toISOString().slice(0, 10);

/** One entry per course event. Doses are never read here: a course event is a history line, not an intake. */
export function eventEntry(e: EventRow): Built | null {
  const kind = KIND_OF[e.type];
  if (!kind) return null;
  const subject = medicineSubject(e.course.nameAsWritten, e.course.strength);
  const month = e.datePrecision === 'MONTH';
  const from = month ? iso(e.occurredOn).slice(0, 7) : iso(e.occurredOn);
  const to = e.occurredTo ? (month ? iso(e.occurredTo).slice(0, 7) : iso(e.occurredTo)) : null;
  const date = dateInfo(from, e.type === 'RECORDED' ? 'RECORDED' : 'COURSE', { to, approximate: e.approximate });
  const words: Record<string, string> = {
    STARTED: `Started ${subject}`,
    PAUSED: `Paused ${subject}`,
    RESUMED: `Resumed ${subject}`,
    EXTENDED: `Course extended · ${subject}`,
    STOPPED: `Stopped ${subject}`,
    FINISHED: `Finished course · ${subject}`,
    TOOK: `Took ${subject}`,
  };
  const type: EntryType = e.type === 'RECORDED' ? 'MEDICINE_TAKEN' : 'MEDICINE';
  const entry = make(type, `c_${e.id}`, words[kind]!, { type: 'MEDICINE', id: e.courseId }, {
    kind,
    date,
    subject,
    reason: kind === 'PAUSED' || kind === 'STOPPED' ? (e.reason?.trim() || null) : null,
    detail: kind === 'PAUSED' || kind === 'STOPPED' ? (e.reason?.trim() || null) : null,
    newEndDate: e.newEndDate ? iso(e.newEndDate) : null,
  });
  return { entry, recordId: null, courseId: e.courseId, conditionId: null, hay: [{ field: 'medicine', text: subject }], rank: RANK[type], ord: `${e.createdAt.toISOString()}|${e.id}` };
}

// ---------------------------------------------------------------------------------------------------- conditions and reactions

const ym = (year: number, month: number | null): string => (month ? `${year}-${String(month).padStart(2, '0')}` : String(year));

/** "Started" from Since and "Over" from Until: the condition's own dates only. No Since, no Started entry. Never an "Added" entry. */
export function conditionEntries(c: ConditionRow): Built[] {
  if (c.deletedAt || c.mergedIntoId) return [];
  const out: Built[] = [];
  const opens: Opens = { type: 'CONDITION', id: c.id };
  const base = { certainty: c.certainty, isPrivate: c.isPrivate };
  const hay = [{ field: 'condition', text: c.nameAsTyped }];
  if (c.sinceYear !== null) {
    const e = make('CONDITION', `s_${c.id}`, `Started: ${c.nameAsTyped}`, opens, { ...base, kind: 'STARTED', date: dateInfo(ym(c.sinceYear, c.sinceMonth), 'SINCE') });
    out.push({ entry: e, recordId: null, courseId: null, conditionId: c.id, hay, rank: RANK.CONDITION, ord: e.id });
  }
  if (c.untilYear !== null) {
    const e = make('CONDITION', `o_${c.id}`, `Over: ${c.nameAsTyped}`, opens, { ...base, kind: 'OVER', date: dateInfo(ym(c.untilYear, c.untilMonth), 'UNTIL') });
    out.push({ entry: e, recordId: null, courseId: null, conditionId: c.id, hay, rank: RANK.CONDITION, ord: e.id });
  }
  return out;
}

/** A reaction with a "When" (month and year, or a year). One with "Not sure" is not placed and never guessed. */
export function reactionEntry(r: ReactionRow): Built | null {
  if (r.whenYear === null) return null;
  const when = ym(r.whenYear, r.whenMonth);
  const title = join('Reaction', r.allergenAsTyped, r.whatHappened?.trim() || null)!;
  const e = make('REACTION', `x_${r.id}`, title, { type: 'REACTION', id: r.allergyId }, { date: dateInfo(when, 'WHEN') });
  const hay = [r.allergenAsTyped, r.whatHappened?.trim()].filter((x): x is string => Boolean(x)).map((text) => ({ field: 'reaction', text }));
  return { entry: e, recordId: null, courseId: null, conditionId: null, hay, rank: RANK.REACTION, ord: e.id };
}

