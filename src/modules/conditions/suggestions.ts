import type { Prisma, PrismaClient } from '@prisma/client';
import { effectiveValue, isChecked } from '../records/review-rules.js';
import { defaultRecordTitle } from '../records/records.js';
import { fold, suspectedByWording } from './rules.js';
import { oftenMeansFor } from './reviewed-lists.js';

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * D7, R-CON-01 section 5: a suggestion comes only from a CHECKED diagnosis item of a saved, not-deleted
 * consultation or hospitalization record (never an unchecked item, a lab, imaging, genetic, prescription or other
 * record, a restricted record or a deleted one). It is a suggestion only: nothing is created by reading it (rule 10).
 */
const SOURCE_GROUP: Record<string, string> = { consultation: 'diagnosis', hospitalization: 'diagnoses' };

export interface EligibleItem {
  itemId: string;
  recordId: string;
  wording: string;
  label: string | null;
  linked: boolean;
  dismissed: boolean;
  dismissedAt: Date | null;
  record: { id: string; title: string; documentType: string; documentDate: string | null; sortKey: string };
}

const isoDate = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

/** Every checked diagnosis item the rules allow, with whether it is already a condition's wording or dismissed. */
export async function eligibleItems(db: Db, patientProfileId: string): Promise<EligibleItem[]> {
  const rows = await db.recordReadingItem.findMany({
    where: {
      patientProfileId,
      kind: 'diagnosis',
      state: { in: ['confirmed', 'edited', 'added_by_you', 'not_on_document'] },
      reading: { supersededAt: null },
      record: { patientProfileId, deletedAt: null, savedAt: { not: null }, isRestricted: false, documentType: { in: Object.keys(SOURCE_GROUP) } },
    },
    select: {
      id: true,
      recordId: true,
      groupKey: true,
      state: true,
      position: true,
      fields: { select: { key: true, readValue: true, userValue: true, source: true } },
      record: { select: { id: true, title: true, createdAt: true, documentType: true, documentDate: true } },
      conditionWordings: { select: { id: true } },
      conditionDismissals: { select: { createdAt: true } },
    },
    orderBy: [{ recordId: 'asc' }, { position: 'asc' }],
  });
  const out: EligibleItem[] = [];
  for (const r of rows) {
    const type = r.record.documentType ?? '';
    if (SOURCE_GROUP[type] !== r.groupKey || !isChecked(r.state)) continue;
    const text = r.fields.find((f) => f.key === 'text');
    const wording = text ? effectiveValue(text)?.trim() : null;
    if (!wording) continue;
    const label = r.fields.find((f) => f.key === 'label');
    const date = isoDate(r.record.documentDate);
    out.push({
      itemId: r.id,
      recordId: r.recordId,
      wording,
      label: label ? (effectiveValue(label) ?? null) : null,
      linked: r.conditionWordings.length > 0,
      dismissed: r.conditionDismissals.length > 0,
      dismissedAt: r.conditionDismissals[0]?.createdAt ?? null,
      record: {
        id: r.record.id,
        title: r.record.title ?? defaultRecordTitle(r.record.createdAt),
        documentType: type,
        documentDate: date,
        sortKey: date ?? r.record.createdAt.toISOString().slice(0, 10),
      },
    });
  }
  return out;
}

/** The earliest record date among records whose checked diagnosis words match, and how many records mention it. */
export function firstMentioned(items: readonly EligibleItem[], wording: string): { date: string | null; recordCount: number } {
  const f = fold(wording);
  const records = new Map<string, string | null>();
  for (const i of items) if (fold(i.wording) === f) records.set(i.recordId, i.record.documentDate);
  const dates = [...records.values()].filter((d): d is string => d !== null).sort();
  return { date: dates[0] ?? null, recordCount: records.size };
}

export interface ActiveNames {
  id: string;
  nameAsTyped: string;
  matchedName: string | null;
}

export interface SuggestionDto {
  itemId: string;
  wording: string;
  suggestedCertainty: 'CONFIRMED' | 'SUSPECTED';
  /** The reviewed "Often means" names. Always an empty list until the reviewed list ships (D2). */
  oftenMeans: string[];
  /** An existing, listed condition with the same name as the wording: the app leads with Link to it. */
  matchingConditionId: string | null;
  firstMentioned: string | null;
  dismissedAt?: string;
}

export interface SuggestionGroupDto {
  record: { id: string; title: string; documentType: string; documentDate: string | null };
  suggestions: SuggestionDto[];
}

function toDto(i: EligibleItem, all: readonly EligibleItem[], names: readonly ActiveNames[]): SuggestionDto {
  const f = fold(i.wording);
  const match = names.find((n) => fold(n.nameAsTyped) === f || (n.matchedName !== null && fold(n.matchedName) === f));
  return {
    itemId: i.itemId,
    wording: i.wording,
    suggestedCertainty: suspectedByWording(i.wording, i.label) ? 'SUSPECTED' : 'CONFIRMED',
    oftenMeans: oftenMeansFor(f),
    matchingConditionId: match?.id ?? null,
    firstMentioned: firstMentioned(all, i.wording).date,
    ...(i.dismissedAt ? { dismissedAt: i.dismissedAt.toISOString() } : {}),
  };
}

function group(items: readonly EligibleItem[], all: readonly EligibleItem[], names: readonly ActiveNames[]): SuggestionGroupDto[] {
  const by = new Map<string, EligibleItem[]>();
  for (const i of items) by.set(i.recordId, [...(by.get(i.recordId) ?? []), i]);
  return [...by.values()]
    .sort((a, b) => b[0]!.record.sortKey.localeCompare(a[0]!.record.sortKey) || a[0]!.recordId.localeCompare(b[0]!.recordId))
    .map((g) => ({
      record: { id: g[0]!.record.id, title: g[0]!.record.title, documentType: g[0]!.record.documentType, documentDate: g[0]!.record.documentDate },
      suggestions: g.map((i) => toDto(i, all, names)),
    }));
}

/** Waiting suggestions (not linked, not dismissed) and the Dismissed section, both grouped by record, newest first. */
export function buildSuggestionGroups(all: readonly EligibleItem[], names: readonly ActiveNames[]) {
  const waiting = all.filter((i) => !i.linked && !i.dismissed);
  const dismissed = all.filter((i) => !i.linked && i.dismissed);
  return {
    count: waiting.length,
    groups: group(waiting, all, names),
    dismissedCount: dismissed.length,
    dismissed: group(dismissed, all, names),
  };
}
