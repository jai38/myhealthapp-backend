import type { PrismaClient } from '@prisma/client';
import { inOneScope } from '../persistence/database.js';
import { isUuid } from '../../middleware/ids.js';
import { eligibleItems } from '../conditions/suggestions.js';
import { fold } from '../conditions/rules.js';
import { listDatedReactions } from '../health-profile/dated-reactions.js';
import {
  FILTER_TYPES,
  conditionEntries,
  detailsOf,
  eventEntry,
  itemChecked,
  rawValue,
  reactionEntry,
  recordEntries,
  recordSelect,
  toLRecord,
  type Built,
  type ConditionRow,
  type Entry,
  type EventRow,
  type FilterType,
  type LItem,
  type LRecord,
  type ReactionRow,
} from './build.js';
import { sortDay, yearOf, type DateInfo } from './dates.js';
import type { DocumentType } from '../ai-extraction/document-types.js';

export class TimelineError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}
const notFound = () => new TimelineError(404, 'NOT_FOUND', 'Not found');

export interface TimelineQuery {
  types?: FilterType[];
  conditionId?: string;
  needsChecking?: boolean;
  q?: string;
  /** The day view: YYYY-MM-DD. */
  date?: string;
  limit: number;
  cursor?: string;
}

export interface Loaded {
  builts: Built[];
  records: LRecord[];
  recordById: Map<string, LRecord>;
  events: Map<string, EventRow>;
  conditions: Map<string, ConditionRow>;
  reactions: Map<string, ReactionRow>;
}

/** Everything the timeline is built from, for one patient. Read only; nothing is written. */
export async function loadTimeline(prisma: PrismaClient, pid: string): Promise<Loaded> {
  // One scope for the four reads (one transaction, not one each).
  const [recordRows, eventRows, conditionRows, reactionRows] = await inOneScope(prisma, () => Promise.all([
    prisma.healthRecord.findMany({
      where: { patientProfileId: pid, deletedAt: null, savedAt: { not: null }, documentType: { notIn: ['medical_bill'] } },
      select: recordSelect,
    }),
    prisma.courseEvent.findMany({ where: { patientProfileId: pid }, include: { course: { select: { nameAsWritten: true, strength: true } } } }),
    prisma.condition.findMany({ where: { patientProfileId: pid, deletedAt: null, mergedIntoId: null } }),
    listDatedReactions(prisma, pid),
  ]));
  const records = recordRows.map(toLRecord).filter((r): r is LRecord => r !== null);
  const builts: Built[] = [];
  for (const r of records) builts.push(...recordEntries(r));
  for (const e of eventRows) {
    const b = eventEntry(e);
    if (b) builts.push(b);
  }
  for (const c of conditionRows) builts.push(...conditionEntries(c));
  for (const r of reactionRows) {
    const b = reactionEntry(r);
    if (b) builts.push(b);
  }
  return {
    builts,
    records,
    recordById: new Map(records.map((r) => [r.id, r])),
    events: new Map(eventRows.map((e) => [`c_${e.id}`, e])),
    conditions: new Map(conditionRows.map((c) => [c.id, c])),
    reactions: new Map(reactionRows.map((r) => [`x_${r.id}`, r])),
  };
}

// ---------------------------------------------------------------------------------------------------- ordering

/** Newest first. A partial date sorts at the start of its period, after the days of that period. Undated entries come last. */
export interface SortKey {
  day: string | null;
  sub: number;
  rank: number;
  ord: string;
}

export const keyOf = (b: Built): SortKey => ({ day: b.entry.date ? sortDay(b.entry.date) : null, sub: b.entry.date?.precision === 'day' ? 1 : 0, rank: b.rank, ord: b.ord });

export function compareKeys(a: SortKey, b: SortKey): number {
  if (a.day !== b.day) {
    if (a.day === null) return 1;
    if (b.day === null) return -1;
    return a.day < b.day ? 1 : -1;
  }
  if (a.sub !== b.sub) return b.sub - a.sub;
  if (a.rank !== b.rank) return a.rank - b.rank;
  return a.ord < b.ord ? -1 : a.ord > b.ord ? 1 : 0;
}

export const sortBuilt = (list: Built[]): Built[] => [...list].sort((a, b) => compareKeys(keyOf(a), keyOf(b)));

const encodeCursor = (k: SortKey): string => Buffer.from(JSON.stringify([k.day, k.sub, k.rank, k.ord])).toString('base64url');

function decodeCursor(c: string): SortKey {
  const bad = () => new TimelineError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: 'cursor', message: 'Invalid cursor' }]);
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(v) || v.length !== 4) throw bad();
    const [day, sub, rank, ord] = v as [unknown, unknown, unknown, unknown];
    if ((day !== null && typeof day !== 'string') || typeof sub !== 'number' || typeof rank !== 'number' || typeof ord !== 'string') throw bad();
    return { day: day as string | null, sub, rank, ord };
  } catch (e) {
    throw e instanceof TimelineError ? e : bad();
  }
}

// ---------------------------------------------------------------------------------------------------- the list

/** D6: every word must be found in checked words (or the person's own entries). Returns what matched, or null for no match. */
export function searchMatch(b: Built, q: string): Array<{ field: string; text: string }> | null {
  const tokens = fold(q).split(' ').filter(Boolean);
  if (tokens.length === 0) return [];
  if (b.entry.restricted) return null;
  const hay = b.hay.map((h) => ({ ...h, folded: fold(h.text) }));
  if (!tokens.every((t) => hay.some((h) => h.folded.includes(t)))) return null;
  const seen = new Set<string>();
  const matched: Array<{ field: string; text: string }> = [];
  for (const h of hay) {
    if (!tokens.some((t) => h.folded.includes(t)) || seen.has(h.folded)) continue;
    seen.add(h.folded);
    matched.push({ field: h.field, text: h.text });
    if (matched.length >= 5) break;
  }
  return matched;
}

export interface ConditionCard {
  id: string;
  name: string;
  status: string;
  certainty: string;
  isPrivate: boolean;
  since: { year: number; month: number | null } | null;
  until: { year: number; month: number | null } | null;
  counts: { visits: number; hospitalStays: number; medicines: number; tests: number; vaccinations: number; prescriptions: number; otherDocuments: number };
  /** Linked records nobody has fully checked: "Includes 2 records not checked yet." */
  includesNotChecked: number;
  /** Records whose checked diagnosis words match this condition but that are not linked or dismissed: "2 more records mention it". */
  moreRecordsMention: number;
}

export class MedicalTimelineService {
  constructor(private readonly prisma: PrismaClient) {}

  async list(pid: string, q: TimelineQuery) {
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;
    const loaded = await loadTimeline(this.prisma, pid);
    const all = loaded.builts;

    // What the whole timeline holds, whatever is filtered: the chips, and the one notice line.
    const typesPresent = FILTER_TYPES.filter((t) => all.some((b) => b.entry.filterType === t));
    const notices = noticesOf(loaded);

    let card: ConditionCard | null = null;
    let list = all;
    if (q.conditionId) {
      const c = loaded.conditions.get(q.conditionId);
      if (!c) throw notFound();
      const [recLinks, courseLinks] = await Promise.all([
        this.prisma.conditionRecordLink.findMany({ where: { patientProfileId: pid, conditionId: c.id }, select: { recordId: true } }),
        this.prisma.conditionCourseLink.findMany({ where: { patientProfileId: pid, conditionId: c.id }, select: { courseId: true } }),
      ]);
      const recordIds = new Set(recLinks.map((l) => l.recordId));
      const courseIds = new Set(courseLinks.map((l) => l.courseId));
      list = all.filter((b) => b.conditionId === c.id || (b.recordId !== null && recordIds.has(b.recordId)) || (b.courseId !== null && courseIds.has(b.courseId)));
      card = await this.card(pid, loaded, c, recordIds, courseIds);
    }
    if (q.types && q.types.length > 0) {
      const want = new Set(q.types);
      list = list.filter((b) => b.entry.filterType !== null && want.has(b.entry.filterType));
    }
    if (q.needsChecking) list = list.filter((b) => b.entry.status !== null && b.entry.status !== 'verified');
    if (q.date) list = list.filter((b) => b.entry.date?.precision === 'day' && b.entry.date.from === q.date);

    const matches = new Map<string, Array<{ field: string; text: string }>>();
    if (q.q && fold(q.q)) {
      const found: Built[] = [];
      for (const b of list) {
        const m = searchMatch(b, q.q);
        if (m) {
          matches.set(b.entry.id, m);
          found.push(b);
        }
      }
      list = found;
    }

    const sorted = sortBuilt(list);
    const years = new Map<number, number>();
    for (const b of sorted) if (b.entry.date) years.set(yearOf(b.entry.date), (years.get(yearOf(b.entry.date)) ?? 0) + 1);

    let start = 0;
    if (cursor) {
      start = sorted.findIndex((b) => compareKeys(keyOf(b), cursor) > 0);
      if (start < 0) start = sorted.length;
    }
    const page = sorted.slice(start, start + q.limit);
    const more = start + q.limit < sorted.length;
    return {
      entries: page.map((b) => (matches.has(b.entry.id) ? { ...b.entry, matched: matches.get(b.entry.id)! } : b.entry)),
      nextCursor: more && page.length > 0 ? encodeCursor(keyOf(page[page.length - 1]!)) : null,
      total: sorted.length,
      notices,
      years: [...years].sort((a, b) => b[0] - a[0]).map(([year, count]) => ({ year, count })),
      typesPresent,
      conditionCard: card,
    };
  }

  private async card(pid: string, loaded: Loaded, c: ConditionRow, recordIds: Set<string>, courseIds: Set<string>): Promise<ConditionCard> {
    const counts: ConditionCard['counts'] = { visits: 0, hospitalStays: 0, medicines: courseIds.size, tests: 0, vaccinations: 0, prescriptions: 0, otherDocuments: 0 };
    let includesNotChecked = 0;
    const slot: Partial<Record<DocumentType, keyof ConditionCard['counts']>> = {
      consultation: 'visits',
      hospitalization: 'hospitalStays',
      laboratory_report: 'tests',
      imaging_report: 'tests',
      vaccination: 'vaccinations',
      prescription: 'prescriptions',
      other_document: 'otherDocuments',
    };
    for (const id of recordIds) {
      const r = loaded.recordById.get(id);
      if (!r || r.isRestricted) continue;
      const key = slot[r.type];
      if (key) counts[key] += 1;
      if (r.status !== 'verified') includesNotChecked += 1;
    }
    // "More records mention it": a CHECKED diagnosis whose words are this condition's name or one of its own wordings,
    // on a record the person has not linked, and has not said "not a condition" about. Nothing is linked by guess.
    const wordings = await this.prisma.conditionWording.findMany({ where: { patientProfileId: pid, conditionId: c.id }, select: { wording: true } });
    const names = new Set([c.nameAsTyped, ...(c.matchedName ? [c.matchedName] : []), ...wordings.map((w) => w.wording)].map(fold));
    const mentions = new Set(
      (await eligibleItems(this.prisma, pid))
        .filter((i) => !i.linked && !i.dismissed && names.has(fold(i.wording)) && !recordIds.has(i.recordId))
        .map((i) => i.recordId),
    );
    return {
      id: c.id,
      name: c.nameAsTyped,
      status: c.status,
      certainty: c.certainty,
      isPrivate: c.isPrivate,
      since: c.sinceYear !== null ? { year: c.sinceYear, month: c.sinceMonth } : null,
      until: c.untilYear !== null ? { year: c.untilYear, month: c.untilMonth } : null,
      counts,
      includesNotChecked,
      moreRecordsMention: mentions.size,
    };
  }

  // ------------------------------------------------------------------------------------------------ preview

  async preview(pid: string, entryId: string) {
    const m = /^([rpvcsox])_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(entryId);
    if (!m || !isUuid(m[2])) throw notFound();
    const id = `${m[1]!.toLowerCase()}_${m[2]!.toLowerCase()}`;
    const loaded = await loadTimeline(this.prisma, pid);
    const built = loaded.builts.find((b) => b.entry.id === id);
    if (!built) throw notFound();
    const entry = built.entry;
    let fields: PreviewField[] = [];
    let lists: PreviewList[] = [];
    if (built.recordId && !entry.restricted) {
      const r = loaded.recordById.get(built.recordId)!;
      ({ fields, lists } = recordPreview(r, id.startsWith('v_') ? id.slice(2) : null));
    } else if (id.startsWith('c_')) {
      const e = loaded.events.get(id)!;
      fields = [
        pf('medicine', entry.subject),
        pf('event', entry.kind),
        pf('date', entry.date?.from ?? null),
        pf('dateTo', entry.date?.to ?? null),
        pf('reason', e.reason?.trim() || null),
        pf('newEndDate', entry.newEndDate),
      ];
    } else if (id.startsWith('s_') || id.startsWith('o_')) {
      const c = loaded.conditions.get(id.slice(2))!;
      fields = [
        pf('name', c.nameAsTyped),
        pf('status', c.status),
        pf('certainty', c.certainty),
        pf('since', c.sinceYear !== null ? `${c.sinceYear}${c.sinceMonth ? `-${String(c.sinceMonth).padStart(2, '0')}` : ''}` : null),
        pf('until', c.untilYear !== null ? `${c.untilYear}${c.untilMonth ? `-${String(c.untilMonth).padStart(2, '0')}` : ''}` : null),
      ];
    } else if (id.startsWith('x_')) {
      const x = loaded.reactions.get(id)!;
      fields = [
        pf('allergen', x.allergenAsTyped),
        pf('whatHappened', x.whatHappened?.trim() || null),
        pf('severity', x.severity),
        pf('when', x.whenYear !== null ? `${x.whenYear}${x.whenMonth ? `-${String(x.whenMonth).padStart(2, '0')}` : ''}` : null),
        pf('whatWasDone', x.whatWasDone),
      ];
    }
    const hasUnchecked = [...fields, ...lists.flatMap((l) => l.items.flatMap((i) => i.fields))].some((f) => !f.checked && f.value !== null);
    return { entry, open: entry.opens, status: entry.status, progress: entry.progress, notChecked: entry.notChecked, hasUncheckedFields: hasUnchecked, fields, lists };
  }
}

// ---------------------------------------------------------------------------------------------------- notices and preview helpers

/** The one notice line: records not fully checked, and records with no date. Whatever the filters, bills left out. */
export function noticesOf(loaded: Loaded): { needsChecking: number; noDate: number } {
  const needsChecking = loaded.records.filter((r) => r.status !== 'verified').length;
  const byRecord = new Map<string, boolean>();
  for (const b of loaded.builts) if (b.recordId) byRecord.set(b.recordId, (byRecord.get(b.recordId) ?? false) || b.entry.date !== null);
  const noDate = [...byRecord.values()].filter((dated) => !dated).length;
  return { needsChecking, noDate };
}

export interface PreviewField {
  key: string;
  value: string | null;
  /** False: read from the document and not checked by the person. The app tags it "Not checked". */
  checked: boolean;
}
export interface PreviewList {
  key: string;
  items: Array<{ itemId: string; checked: boolean; fields: PreviewField[] }>;
}

const pf = (key: string, value: string | null): PreviewField => ({ key, value, checked: true });

const DETAIL_KEYS: Partial<Record<DocumentType, string[]>> = {
  consultation: ['doctorName', 'specialty', 'clinicName', 'visitDate', 'visitType'],
  hospitalization: ['hospitalName', 'department', 'admissionDate', 'dischargeDate', 'treatingDoctor'],
  laboratory_report: ['labName', 'collectedDate', 'reportedDate'],
  imaging_report: ['testType', 'bodyPart', 'side', 'studyDate', 'reportDate', 'centreName'],
  prescription: ['doctorName', 'clinicName', 'documentDate'],
  vaccination: ['issuer', 'documentDate'],
  other_document: ['title', 'subtype', 'issuer', 'documentDate'],
};

const LISTS: Partial<Record<DocumentType, Array<{ key: string; kind: string; fields: string[] }>>> = {
  consultation: [
    { key: 'diagnoses', kind: 'diagnosis', fields: ['text'] },
    { key: 'medicines', kind: 'medicine', fields: ['medicineName', 'strength', 'form'] },
  ],
  hospitalization: [
    { key: 'diagnoses', kind: 'diagnosis', fields: ['text'] },
    { key: 'procedures', kind: 'procedure', fields: ['name', 'date'] },
    { key: 'medicines', kind: 'medicine', fields: ['medicineName', 'strength', 'form'] },
  ],
  prescription: [
    { key: 'medicines', kind: 'medicine', fields: ['medicineName', 'strength', 'form'] },
    { key: 'diagnoses', kind: 'diagnosis', fields: ['text'] },
  ],
  imaging_report: [{ key: 'impression', kind: 'impression', fields: ['text'] }],
  vaccination: [{ key: 'doses', kind: 'dose', fields: ['vaccineName', 'dateGiven', 'doseLabel', 'brand'] }],
};

/**
 * The preview of one record (R-TL-01 section 2b, v1.3). Unchecked read text may be shown here, and only here, with
 * `checked: false` on every field of an item the person has not checked. A lab report shows a count of results and
 * never a value or a flag. Never a name on the document, an identifier or an amount.
 */
function recordPreview(r: LRecord, focusDoseId: string | null): { fields: PreviewField[]; lists: PreviewList[] } {
  const d = detailsOf(r);
  const fields: PreviewField[] = (DETAIL_KEYS[r.type] ?? []).map((key) => ({ key, value: d ? rawValue(d, key) : null, checked: d ? itemChecked(d) : false }));
  const lists: PreviewList[] = [];
  const itemFields = (i: LItem, keys: string[]): PreviewField[] => keys.map((key) => ({ key, value: rawValue(i, key), checked: itemChecked(i) }));
  for (const def of LISTS[r.type] ?? []) {
    let items = r.items.filter((i) => i.kind === def.kind && i.state !== 'removed').sort((a, b) => a.position - b.position);
    if (def.kind === 'dose' && focusDoseId) items = items.filter((i) => i.id === focusDoseId);
    if (items.length > 0) lists.push({ key: def.key, items: items.map((i) => ({ itemId: i.id, checked: itemChecked(i), fields: itemFields(i, def.fields) })) });
  }
  if (r.type === 'laboratory_report') {
    const results = r.items.filter((i) => i.kind === 'result' && i.state !== 'removed');
    const checked = results.filter(itemChecked).length;
    fields.push({ key: 'resultCount', value: String(checked), checked: true });
    if (results.length > checked) fields.push({ key: 'resultCountNotChecked', value: String(results.length - checked), checked: false });
  }
  return { fields, lists };
}

export type { Entry, DateInfo };
