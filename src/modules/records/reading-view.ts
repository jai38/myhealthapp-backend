import type { Prisma } from '@prisma/client';
import { OTHER_SUBTYPES, groupOrder, isDocumentType, type DocumentType } from '../ai-extraction/document-types.js';
import {
  billFlags,
  computeVerification,
  effectiveValue,
  nameMatchesProfile,
  nameOnDocumentOf,
  providerOf,
  rowExtraOf,
  type RowExtra,
  type FieldLike,
  type ItemLike,
  type Progress,
  type ReadingFlag,
  type SectionsState,
  type VerificationStatus,
} from './review-rules.js';

export type ReadingRow = Prisma.RecordReadingGetPayload<{ include: { items: { include: { fields: true } } } }>;
export type ItemRow = ReadingRow['items'][number];
export type FieldRow = ItemRow['fields'][number];

export type ReadingStatusApi = 'not_read' | 'reading' | 'read' | 'failed';

export function readingStatusOf(status: string | null | undefined): ReadingStatusApi {
  if (!status) return 'not_read';
  if (status === 'read' || status === 'failed') return status;
  return 'reading';
}

export interface FieldDto {
  key: string;
  asWritten: string | null;
  readValue: string | null;
  userValue: string | null;
  value: string | null;
  source: string;
  unclear: boolean;
  history: Array<{ value: string | null; source: string; changedAt: string }>;
}

export interface ItemDto {
  id: string;
  group: string;
  kind: string;
  position: number;
  section?: string;
  sourcePage: number | null;
  crop: [number, number, number, number] | null;
  asWritten: string | null;
  state: string;
  origin: 'read' | 'you';
  fields: FieldDto[];
}

function history(value: Prisma.JsonValue): FieldDto['history'] {
  return Array.isArray(value) ? (value as FieldDto['history']) : [];
}

export function toFieldDto(f: FieldRow): FieldDto {
  return {
    key: f.key,
    asWritten: f.asWritten,
    readValue: f.readValue,
    userValue: f.userValue,
    value: effectiveValue(f),
    source: f.source,
    unclear: f.unclear,
    history: history(f.history),
  };
}

export function toItemDto(i: ItemRow): ItemDto {
  const crop = Array.isArray(i.crop) && i.crop.length === 4 ? (i.crop as [number, number, number, number]) : null;
  return {
    id: i.id,
    group: i.groupKey,
    kind: i.kind,
    position: i.position,
    ...(i.section ? { section: i.section } : {}),
    sourcePage: i.sourcePage,
    crop,
    asWritten: i.asWritten,
    state: i.state,
    origin: i.origin === 'you' ? 'you' : 'read',
    fields: [...i.fields].sort((a, b) => a.position - b.position).map(toFieldDto),
  };
}

export function itemsAsLike(items: readonly ItemRow[]): ItemLike[] {
  return items.map((i) => ({ group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields }));
}

export function sectionsOf(row: Pick<ReadingRow, 'sections'>): SectionsState {
  const raw = row.sections && typeof row.sections === 'object' && !Array.isArray(row.sections) ? (row.sections as Record<string, unknown>) : {};
  const out: SectionsState = {};
  for (const [g, v] of Object.entries(raw)) {
    const o = v as { found?: string; decision?: string | null; kindDecisions?: Record<string, unknown> };
    const kindDecisions: Record<string, 'none' | 'unable'> = {};
    for (const [k, d] of Object.entries(o.kindDecisions ?? {})) if (d === 'none' || d === 'unable') kindDecisions[k] = d;
    out[g] = {
      found: o.found === 'found' || o.found === 'none' || o.found === 'unreadable' ? o.found : 'unreadable',
      decision: o.decision === 'none' || o.decision === 'unable' ? o.decision : null,
      ...(Object.keys(kindDecisions).length > 0 ? { kindDecisions } : {}),
    };
  }
  return out;
}

/** The parts of the current reading a list row needs (one query with the records, never one per record). */
export interface ReadingLite {
  extractedType: string | null;
  sections: Prisma.JsonValue;
  items: Array<{ groupKey: string; kind: string; state: string; fields: FieldLike[] }>;
}

/** The same verification the reading itself reports (computed on the server only, D3). */
export function verificationOf(confirmedType: DocumentType | null, reading: ReadingLite | undefined) {
  const extracted = reading ? typeOrNull(reading.extractedType) : null;
  const verifyType = confirmedType ?? extracted;
  if (!reading || !verifyType || extracted !== verifyType) {
    return { status: 'unverified' as const, progress: { total: 0, checked: 0, needAttention: 0 } };
  }
  const items: ItemLike[] = reading.items.map((i) => ({ group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields }));
  return computeVerification(verifyType, items, sectionsOf(reading));
}

/** The confirmed provider of a record, from its current reading; null unless the type is confirmed and its details checked. */
export function providerFor(confirmedType: DocumentType | null, reading: ReadingLite | undefined): string | null {
  if (!confirmedType || !reading || typeOrNull(reading.extractedType) !== confirmedType) return null;
  return providerOf(
    confirmedType,
    reading.items.map((i) => ({ group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields })),
  );
}

export function typeOrNull(value: string | null): DocumentType | null {
  return value && isDocumentType(value) ? value : null;
}

export function sortedItems(type: DocumentType | null, items: readonly ItemRow[]): ItemRow[] {
  return [...items].sort((a, b) => {
    const g = (type ? groupOrder(type, a.groupKey) - groupOrder(type, b.groupKey) : 0) || a.groupKey.localeCompare(b.groupKey);
    return g || a.position - b.position;
  });
}

export interface ReadingDto {
  id: string;
  recordId: string;
  readingStatus: 'reading' | 'read' | 'failed';
  failureCode?: string;
  suggestedType: DocumentType | null;
  typeUncertain: boolean;
  documentType: DocumentType | null;
  typeConfirmed: boolean;
  extractedType: DocumentType | null;
  contentRead: boolean;
  mixedFile: { segments: Array<{ fromPage: number; toPage: number; type: DocumentType }> } | null;
  counts: Record<string, number>;
  sections: SectionsState;
  nameOnDocument: string | null;
  nameMatchesProfile: boolean | null;
  progress: Progress;
  verificationStatus: VerificationStatus;
  /** Server-worked checks the app shows as flags (a bill whose lines do not add up to its total). Never an amount. */
  flags: ReadingFlag[];
  /** Other documents only: the subtypes the person may pick for the tag (the details item's `subtype` holds a key). */
  subtypes?: Array<{ key: string; label: string }>;
  items: ItemDto[];
  outOfDate: Array<{ id: string; extractedType: DocumentType | null; supersededAt: string }>;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecordFacts {
  id: string;
  documentType: string | null;
}

export function toReadingDto(
  record: RecordFacts,
  reading: ReadingRow,
  outOfDate: Array<{ id: string; extractedType: string | null; supersededAt: Date | null }>,
  profileName: string | null,
): ReadingDto {
  const confirmed = typeOrNull(record.documentType);
  const extracted = typeOrNull(reading.extractedType);
  const items = sortedItems(extracted, reading.items);
  const sections = sectionsOf(reading);
  const verifyType = confirmed ?? extracted;
  const verification = verifyType && extracted === verifyType
    ? computeVerification(verifyType, itemsAsLike(items), sections)
    : { status: 'unverified' as const, progress: { total: 0, checked: 0, needAttention: 0 } };

  const counts: Record<string, number> = {};
  for (const i of items) if (i.state !== 'removed' && i.groupKey !== 'details') counts[i.groupKey] = (counts[i.groupKey] ?? 0) + 1;

  const nameOnDoc = extracted ? nameOnDocumentOf(itemsAsLike(items)) : null;
  const segs = reading.mixedSegments;
  return {
    id: reading.id,
    recordId: reading.recordId,
    readingStatus: reading.status === 'read' ? 'read' : reading.status === 'failed' ? 'failed' : 'reading',
    ...(reading.failureCode ? { failureCode: reading.failureCode } : {}),
    suggestedType: typeOrNull(reading.suggestedType),
    typeUncertain: reading.typeUncertain,
    documentType: confirmed,
    typeConfirmed: confirmed !== null,
    extractedType: extracted,
    contentRead: reading.contentRead,
    mixedFile: Array.isArray(segs) ? { segments: segs as Array<{ fromPage: number; toPage: number; type: DocumentType }> } : null,
    counts,
    sections,
    nameOnDocument: nameOnDoc,
    nameMatchesProfile: nameMatchesProfile(nameOnDoc, profileName),
    progress: verification.progress,
    verificationStatus: verification.status,
    flags: extracted === 'medical_bill' ? billFlags(items.map((i) => ({ id: i.id, group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields }))) : [],
    ...(extracted === 'other_document' ? { subtypes: OTHER_SUBTYPES.map((s) => ({ key: s.key, label: s.label })) } : {}),
    items: items.map(toItemDto),
    outOfDate: outOfDate.map((o) => ({ id: o.id, extractedType: typeOrNull(o.extractedType), supersededAt: (o.supersededAt ?? new Date()).toISOString() })),
    ...(reading.startedAt ? { startedAt: reading.startedAt.toISOString() } : {}),
    ...(reading.completedAt ? { completedAt: reading.completedAt.toISOString() } : {}),
    createdAt: reading.createdAt.toISOString(),
    updatedAt: reading.updatedAt.toISOString(),
  };
}

/** Row line 2's extra ("4 medicines", "12 results", a bill's total), from checked items only; null until the type is confirmed and something is checked. */
export function rowExtraFor(confirmedType: DocumentType | null, reading: ReadingLite | undefined): RowExtra | null {
  if (!confirmedType || !reading || typeOrNull(reading.extractedType) !== confirmedType) return null;
  return rowExtraOf(
    confirmedType,
    reading.items.map((i) => ({ group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields })),
  );
}
