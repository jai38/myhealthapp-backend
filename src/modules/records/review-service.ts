import crypto from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';
import { DOCUMENT_TYPES, allFieldKeys, groupDef, isPersonField, kindDef, typeDef, type DocumentType } from '../ai-extraction/document-types.js';
import { reassignTasks } from './record-tasks.js';
import { recordAudit, type RecordAuditKind } from './audit.js';
import { ReadingService, syncRecord } from './reading-service.js';
import {
  computeVerification,
  isChecked,
  lookAlikeFacts,
  lookAlikeMatch,
  nameMatchesProfile,
  nameOnDocumentOf,
  validateFieldEdits,
  type FieldEdit,
} from './review-rules.js';
import {
  itemsAsLike,
  sectionsOf,
  toItemDto,
  toReadingDto,
  typeOrNull,
  type FieldRow,
  type ItemDto,
  type ItemRow,
  type ReadingDto,
  type ReadingRow,
} from './reading-view.js';
import { OPEN_SAVED_REASON, recordInclude, toDetail, type RecordDetail, type RecordRow } from './records.js';

type Tx = Prisma.TransactionClient;

export type Out<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; code: string; message: string; details?: unknown; fields?: Array<{ path: string; message: string }> };

const fail = (status: 400 | 404 | 409, code: string, message: string, extra: { details?: unknown; fields?: Array<{ path: string; message: string }> } = {}): Out<never> => ({
  ok: false,
  status,
  code,
  message,
  ...extra,
});
const NOT_FOUND = fail(404, 'NOT_FOUND', 'Record not found');
const ITEM_NOT_FOUND = fail(404, 'NOT_FOUND', 'Item not found');

const REREAD_AFTER_MS = 5 * 60_000;

export interface ReviewSummary {
  verificationStatus: string;
  progress: { total: number; checked: number; needAttention: number };
}

export type SaveResult =
  | { saved: true; record: RecordDetail; summary: { total: number; checked: number; needAttention: number } }
  | {
      saved: false;
      reason: 'needs_decision';
      nameMismatch: boolean;
      nameOnDocument: string | null;
      lookAlikes: Array<{
        recordId: string;
        title?: string;
        documentType?: DocumentType | null;
        documentDate: string | null;
        provider?: string | null;
        pageCount: number;
        savedAt: string;
        matchedOn: Array<'date' | 'provider' | 'items'>;
      }>;
    }
  | { saved: false; reason: 'opened_saved'; openRecordId: string };

export interface SplitSegment {
  fromPage: number;
  toPage: number;
  type: DocumentType;
}

const readingInclude = { items: { include: { fields: true } } } as const;

const NORMAL_FLAGS = new Set(['n', 'normal', 'wnl', 'within normal limits', '-', '--']);
const textOf = (f: { userValue: string | null; readValue: string | null; asWritten: string | null }) => (f.userValue ?? f.readValue ?? f.asWritten ?? '').trim();

/**
 * A lab value with a flag (H, L, HH, LL or any other mark that is not "normal") or a critical note is never confirmed in
 * bulk: the person confirms it one by one. Fails closed: any non-empty flag that is not a known "normal" marker counts.
 */
function needsOwnLook(fields: Array<{ key: string; userValue: string | null; readValue: string | null; asWritten: string | null }>): boolean {
  for (const f of fields) {
    if (f.key === 'criticalNote' && textOf(f) !== '') return true;
    if (f.key === 'flag') {
      const t = textOf(f);
      if (t !== '' && !NORMAL_FLAGS.has(t.toLowerCase())) return true;
    }
  }
  return false;
}

export class ReviewService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly readings: ReadingService,
  ) {}

  // ---------------------------------------------------------------------------------------------- loading

  private async record(tx: Tx, pid: string, id: string) {
    return tx.healthRecord.findFirst({ where: { id, patientProfileId: pid, deletedAt: null } });
  }

  /** Holds the record's row until the transaction ends, so a double tap on a change of the whole record runs one at a time. */
  private async lockRecord(tx: Tx, recordId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM health_records WHERE id = ${recordId}::uuid FOR UPDATE`;
  }

  private async current(tx: Tx, recordId: string): Promise<ReadingRow | null> {
    return tx.recordReading.findFirst({ where: { recordId, supersededAt: null }, include: readingInclude });
  }

  private async buildDto(tx: Tx, pid: string, record: { id: string; documentType: string | null }, reading: ReadingRow): Promise<ReadingDto> {
    const [old, profile] = await Promise.all([
      tx.recordReading.findMany({ where: { recordId: record.id, supersededAt: { not: null } }, orderBy: { supersededAt: 'desc' }, select: { id: true, extractedType: true, supersededAt: true } }),
      tx.patientProfile.findUnique({ where: { id: pid }, select: { fullName: true } }),
    ]);
    return toReadingDto(record, reading, old, profile?.fullName ?? null);
  }

  private summaryOf(type: DocumentType | null, reading: ReadingRow): ReviewSummary {
    const extracted = typeOrNull(reading.extractedType);
    if (!type || extracted !== type) return { verificationStatus: 'unverified', progress: { total: 0, checked: 0, needAttention: 0 } };
    const v = computeVerification(type, itemsAsLike(reading.items), sectionsOf(reading));
    return { verificationStatus: v.status, progress: v.progress };
  }

  async getReading(pid: string, recordId: string): Promise<Out<ReadingDto | null>> {
    return runTransaction(this.prisma, async (tx) => {
      const record = await this.record(tx, pid, recordId);
      if (!record) return NOT_FOUND;
      const reading = await this.current(tx, recordId);
      if (!reading) return { ok: true as const, value: null };
      return { ok: true as const, value: await this.buildDto(tx, pid, record, reading) };
    });
  }

  // -------------------------------------------------------------------------------------- type and reread

  async confirmType(userId: string, pid: string, recordId: string, input: { type: DocumentType; removeRestriction?: boolean }): Promise<Out<ReadingDto>> {
    const kicks: Array<{ id: string }> = [];
    const out = await runTransaction(this.prisma, async (tx) => {
      await this.lockRecord(tx, recordId);
      const record = await this.record(tx, pid, recordId);
      if (!record) return NOT_FOUND;
      const cur = await this.current(tx, recordId);
      const first = record.documentType === null;
      const changed = record.documentType !== input.type;

      let restricted = record.isRestricted;
      if (input.type === 'genetic_report') restricted = true;
      else if (input.removeRestriction) restricted = false;
      await tx.healthRecord.update({
        where: { id: recordId },
        data: { documentType: input.type, typeConfirmedAt: first || changed ? new Date() : record.typeConfirmedAt, isRestricted: restricted },
      });
      if (first || changed) await recordAudit(tx, { userId, kind: first ? 'TYPE_CONFIRMED' : 'TYPE_CHANGED', resourceId: recordId });

      const keep =
        cur &&
        (cur.status === 'failed' ||
          (cur.status === 'read' && cur.extractedType === input.type) ||
          ((cur.status === 'queued' || cur.status === 'reading') && cur.requestedType === input.type));
      if (!keep) {
        // A different type, or nothing read for this type yet: the old reading is out of date, never reused (CLR-06).
        if (cur) await tx.recordReading.update({ where: { id: cur.id }, data: { supersededAt: new Date() } });
        const created = await this.readings.createReading(tx, {
          recordId,
          patientProfileId: pid,
          userId,
          requestedType: input.type,
          carry: cur ? { suggestedType: cur.suggestedType, typeUncertain: cur.typeUncertain } : undefined,
        });
        if (created.needsJob) kicks.push({ id: created.id });
      }
      await syncRecord(tx, recordId);
      const fresh = await this.current(tx, recordId);
      const rec = await tx.healthRecord.findUniqueOrThrow({ where: { id: recordId } });
      return { ok: true as const, value: await this.buildDto(tx, pid, rec, fresh!) };
    });
    if (out.ok) for (const k of kicks) this.readings.kick(k.id, pid);
    return out;
  }

  async reread(userId: string, pid: string, recordId: string, discardChecked: boolean): Promise<Out<ReadingDto>> {
    const kicks: string[] = [];
    const out = await runTransaction(this.prisma, async (tx) => {
      const record = await this.record(tx, pid, recordId);
      if (!record) return NOT_FOUND;
      // Phase 10 D7: with AI reading off, a new reading is never queued.
      if (!(await this.readings.aiReadingOn(tx, userId, pid))) return fail(409, 'AI_READING_OFF', 'AI reading is off. Type the details yourself, or turn AI reading on.');
      const cur = await this.current(tx, recordId);
      if (cur && (cur.status === 'queued' || cur.status === 'reading') && Date.now() - cur.updatedAt.getTime() < REREAD_AFTER_MS) {
        return fail(409, 'READING_IN_PROGRESS', 'Reading is still running');
      }
      if (cur && !discardChecked && cur.items.some((i) => i.origin === 'you' || i.state !== 'needs_check' || i.fields.some((x) => x.source !== 'read'))) {
        return fail(409, 'READING_HAS_CHECKED_ITEMS', 'Some items are already checked');
      }
      if (cur) await tx.recordReading.update({ where: { id: cur.id }, data: { supersededAt: new Date() } });
      // Asking for the reading withdraws an earlier `read: false`.
      if (record.readingDeclined) await tx.healthRecord.update({ where: { id: recordId }, data: { readingDeclined: false } });
      const created = await this.readings.createReading(tx, {
        recordId,
        patientProfileId: pid,
        userId,
        requestedType: typeOrNull(record.documentType),
        carry: cur ? { suggestedType: cur.suggestedType, typeUncertain: cur.typeUncertain, mixedSegments: cur.mixedSegments } : undefined,
      });
      if (created.needsJob) kicks.push(created.id);
      await syncRecord(tx, recordId);
      const fresh = await this.current(tx, recordId);
      return { ok: true as const, value: await this.buildDto(tx, pid, record, fresh!) };
    });
    if (out.ok) for (const id of kicks) this.readings.kick(id, pid);
    return out;
  }

  // ------------------------------------------------------------------------------------------------ split

  async split(userId: string, pid: string, recordId: string, segments: SplitSegment[]): Promise<Out<RecordDetail[]>> {
    const kicks: string[] = [];
    const out = await runTransaction(this.prisma, async (tx) => {
      await this.lockRecord(tx, recordId);
      const record = await tx.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, include: { pages: { orderBy: { position: 'asc' }, include: { document: true } } } });
      if (!record) return NOT_FOUND;
      if (record.savedAt) return fail(409, 'ALREADY_SAVED', 'A saved record is not split');
      if (record.splitFromRecordId || record.pages.some((p) => p.isSplitCopy)) return fail(409, 'ALREADY_SPLIT', 'This record is already part of a split');

      const first = record.pages[0]?.document;
      const isPdf = first?.mimeType === 'application/pdf';
      const pageCount = isPdf ? (first?.pageCount ?? 1) : record.pages.length;
      let next = 1;
      for (const s of segments) {
        if (s.fromPage !== next || s.toPage < s.fromPage || s.toPage > pageCount) return fail(400, 'INVALID_SEGMENTS', 'Segments must cover every page once, in order');
        next = s.toPage + 1;
      }
      if (next !== pageCount + 1 || segments.length < 2) return fail(400, 'INVALID_SEGMENTS', 'Segments must cover every page once, in order');

      const created: string[] = [];
      for (const seg of segments) {
        const id = crypto.randomUUID();
        const genetic = !typeDef(seg.type).contentRead;
        await tx.healthRecord.create({
          data: {
            id,
            patientProfileId: pid,
            documentType: seg.type,
            typeConfirmedAt: new Date(),
            splitFromRecordId: recordId,
            readingDeclined: record.readingDeclined,
            isRestricted: genetic,
            pages: {
              create: isPdf
                ? [{ patientProfileId: pid, documentId: first!.id, position: 1, isSplitCopy: true, pdfPageFrom: seg.fromPage, pdfPageTo: seg.toPage }]
                : record.pages
                    .filter((p) => p.position >= seg.fromPage && p.position <= seg.toPage)
                    .map((p, i) => ({ patientProfileId: pid, documentId: p.documentId, position: i + 1, isSplitCopy: true })),
            },
          },
        });
        await recordAudit(tx, { userId, kind: 'CREATED', resourceId: id });
        const reading = await this.readings.createReading(tx, { recordId: id, patientProfileId: pid, userId, requestedType: seg.type });
        if (reading.needsJob) kicks.push(reading.id);
        await syncRecord(tx, id);
        created.push(id);
      }
      // The original record is hidden; its uploads stay whole and now serve the new records.
      await tx.healthRecord.update({ where: { id: recordId }, data: { deletedAt: new Date() } });
      await recordAudit(tx, { userId, kind: 'SPLIT', resourceId: recordId });
      const rows = await tx.healthRecord.findMany({ where: { id: { in: created } }, include: recordInclude });
      const byId = new Map(rows.map((r) => [r.id, r]));
      return { ok: true as const, value: created.map((id) => toDetail(byId.get(id)!)) };
    });
    if (out.ok) for (const id of kicks) this.readings.kick(id, pid);
    return out;
  }

  // ------------------------------------------------------------------------------------------------ items

  /** Runs an item change on the current reading of a confirmed-type record. */
  private async inReview<T extends object>(
    pid: string,
    recordId: string,
    fn: (ctx: { tx: Tx; record: NonNullable<Awaited<ReturnType<ReviewService['record']>>>; type: DocumentType; reading: ReadingRow }) => Promise<Out<T>>,
    opts: { allowWhileReading?: boolean; ifMatch?: IfMatch } = {},
  ): Promise<Out<T & { recordUpdatedAt: string }>> {
    return runTransaction(this.prisma, async (tx) => {
      const record = await this.record(tx, pid, recordId);
      if (!record) return NOT_FOUND;
      // D15: any change to an item moves the record's updatedAt. The record is locked and compared with the person's If-Match
      // before anything is written, so a stale header writes nothing.
      await assertFresh(tx, 'health_records', recordId, opts.ifMatch);
      const type = typeOrNull(record.documentType);
      // T1-23: an unconfirmed type is the answer even when nothing was read (AI reading off).
      if (!type) return fail(409, 'TYPE_NOT_CONFIRMED', 'Confirm the document type first');
      const reading = await this.current(tx, recordId);
      if (!reading) return NOT_FOUND;
      if (!opts.allowWhileReading && (reading.status === 'queued' || reading.status === 'reading')) return fail(409, 'READING_IN_PROGRESS', 'Reading is still running');
      const out = await fn({ tx, record, type, reading });
      if (!out.ok) return out;
      // The record's updatedAt as it is now, so the screen can send it back as the next If-Match.
      const now = await tx.healthRecord.findUniqueOrThrow({ where: { id: recordId }, select: { updatedAt: true } });
      return { ok: true as const, value: { ...out.value, recordUpdatedAt: now.updatedAt.toISOString() } };
    });
  }

  private async finish(tx: Tx, userId: string, recordId: string, kind: RecordAuditKind, auditId: string): Promise<ReadingRow> {
    await recordAudit(tx, { userId, kind, resourceId: auditId });
    // Who checked it: the person who last confirmed or edited an item (their own name is shown only to people with access).
    if (kind === 'ITEM_CONFIRMED' || kind === 'GROUP_CONFIRMED') await tx.healthRecord.updateMany({ where: { id: recordId }, data: { checkedByUserId: userId } });
    await syncRecord(tx, recordId);
    return (await this.current(tx, recordId))!;
  }

  private itemOf(reading: ReadingRow, itemId: string): ItemRow | undefined {
    return reading.items.find((i) => i.id === itemId);
  }

  private reply(type: DocumentType, reading: ReadingRow, itemId: string): Out<{ item: ItemDto; reading: ReviewSummary }> {
    const item = this.itemOf(reading, itemId)!;
    return { ok: true, value: { item: toItemDto(item), reading: this.summaryOf(type, reading) } };
  }

  /** Applies edits to an item's fields; returns whether anything changed. Appends the old value to history. */
  private async applyEdits(tx: Tx, item: ItemRow, edits: Record<string, FieldEdit>): Promise<boolean> {
    const now = new Date().toISOString();
    let changed = false;
    for (const [key, edit] of Object.entries(edits)) {
      const prev: FieldRow | undefined = item.fields.find((f) => f.key === key);
      const nextUser = edit.notOnDocument ? null : (edit.value ?? '').trim();
      const nextSource = edit.notOnDocument ? 'not_on_document' : 'edited';
      if (!prev) {
        const created = await tx.recordReadingField.create({
          data: { itemId: item.id, recordId: item.recordId, patientProfileId: item.patientProfileId, key, position: item.fields.length, userValue: nextUser, source: nextSource, unclear: false, history: [] },
        });
        item.fields.push(created);
        changed = true;
        continue;
      }
      const prevValue = prev.source === 'edited' ? prev.userValue : prev.source === 'not_on_document' ? null : prev.readValue;
      const same = prev.source === nextSource && prev.userValue === nextUser && !prev.unclear;
      if (same) continue;
      const history = [...(Array.isArray(prev.history) ? (prev.history as unknown[]) : []), { value: prevValue, source: prev.source, changedAt: now }];
      const updated = await tx.recordReadingField.update({
        where: { id: prev.id },
        data: { userValue: nextUser, source: nextSource, unclear: false, history: history as Prisma.InputJsonValue },
      });
      Object.assign(prev, updated);
      changed = true;
    }
    return changed;
  }

  async editItem(userId: string, pid: string, recordId: string, itemId: string, edits: Record<string, FieldEdit>, ifMatch?: IfMatch) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const item = this.itemOf(reading, itemId);
      if (!item) return ITEM_NOT_FOUND;
      if (item.state === 'removed') return fail(409, 'ITEM_REMOVED', 'Restore the item first');
      const problems = validateFieldEdits(type, item.groupKey, item.kind, edits);
      if (problems.length) return fail(400, 'VALIDATION_ERROR', 'Invalid request', { fields: problems });
      const changed = await this.applyEdits(tx, item, edits);
      // Notes are the person's own and never blocking: changing only them leaves the item as it is.
      const kd = kindDef(type, item.groupKey, item.kind);
      const readChanged = Object.keys(edits).some((k) => !isPersonField(kd, k));
      if (changed && readChanged && ['confirmed', 'edited', 'not_on_document'].includes(item.state)) {
        // Editing a checked item reopens it (RX-VER-06); the earlier value is kept in the field's history.
        await tx.recordReadingItem.update({ where: { id: item.id }, data: { state: 'needs_check', checkedAt: null } });
      }
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_EDITED', itemId);
      return this.reply(type, fresh, itemId);
    }, { ifMatch });
  }

  async confirmItem(userId: string, pid: string, recordId: string, itemId: string, edits: Record<string, FieldEdit> | undefined, ifMatch?: IfMatch) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const item = this.itemOf(reading, itemId);
      if (!item) return ITEM_NOT_FOUND;
      if (item.state === 'removed') return fail(409, 'ITEM_REMOVED', 'Restore the item first');
      if (edits && Object.keys(edits).length) {
        const problems = validateFieldEdits(type, item.groupKey, item.kind, edits);
        if (problems.length) return fail(400, 'VALIDATION_ERROR', 'Invalid request', { fields: problems });
        await this.applyEdits(tx, item, edits);
      }
      const unresolved = item.fields.filter((f) => f.unclear || f.source === 'unable').map((f) => f.key);
      if (unresolved.length) {
        return fail(400, 'UNRESOLVED_FIELDS', 'Some values are unclear or unverified: give your value or mark them', { details: { fields: unresolved } });
      }
      const personKd = kindDef(type, item.groupKey, item.kind);
      const edited = item.fields.some((f) => f.source === 'edited' && !isPersonField(personKd, f.key));
      const state = item.state === 'added_by_you' ? 'added_by_you' : edited ? 'edited' : 'confirmed';
      await tx.recordReadingItem.update({ where: { id: item.id }, data: { state, checkedAt: new Date() } });
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_CONFIRMED', itemId);
      return this.reply(type, fresh, itemId);
    }, { ifMatch });
  }

  async markUnable(userId: string, pid: string, recordId: string, itemId: string, fieldKeys: string[] | undefined, ifMatch?: IfMatch) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const item = this.itemOf(reading, itemId);
      if (!item) return ITEM_NOT_FOUND;
      if (item.state === 'removed') return fail(409, 'ITEM_REMOVED', 'Restore the item first');
      const keys = fieldKeys ?? [];
      const unknown = keys.filter((k) => !item.fields.some((f) => f.key === k));
      if (unknown.length) return fail(400, 'VALIDATION_ERROR', 'Invalid request', { fields: unknown.map((k) => ({ path: `fields.${k}`, message: 'Unknown field for this item' })) });
      const now = new Date().toISOString();
      for (const f of item.fields.filter((x) => keys.includes(x.key) && x.source !== 'unable')) {
        const prevValue = f.source === 'edited' ? f.userValue : f.source === 'not_on_document' ? null : f.readValue;
        const history = [...(Array.isArray(f.history) ? (f.history as unknown[]) : []), { value: prevValue, source: f.source, changedAt: now }];
        const u = await tx.recordReadingField.update({ where: { id: f.id }, data: { source: 'unable', history: history as Prisma.InputJsonValue } });
        Object.assign(f, u);
      }
      await tx.recordReadingItem.update({ where: { id: item.id }, data: { state: 'unable_to_verify', checkedAt: null } });
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_UNABLE', itemId);
      return this.reply(type, fresh, itemId);
    }, { ifMatch });
  }

  async removeItem(userId: string, pid: string, recordId: string, itemId: string, ifMatch?: IfMatch) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const item = this.itemOf(reading, itemId);
      if (!item) return ITEM_NOT_FOUND;
      await tx.recordReadingItem.update({ where: { id: item.id }, data: { state: 'removed', checkedAt: null } });
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_REMOVED', itemId);
      return this.reply(type, fresh, itemId);
    }, { ifMatch });
  }

  async restoreItem(userId: string, pid: string, recordId: string, itemId: string, ifMatch?: IfMatch) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const item = this.itemOf(reading, itemId);
      if (!item) return ITEM_NOT_FOUND;
      if (item.state !== 'removed') return this.reply(type, reading, itemId);
      await tx.recordReadingItem.update({ where: { id: item.id }, data: { state: item.origin === 'you' ? 'added_by_you' : 'needs_check' } });
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_RESTORED', itemId);
      return this.reply(type, fresh, itemId);
    }, { ifMatch });
  }

  async addItem(
    userId: string,
    pid: string,
    recordId: string,
    input: { group: string; kind: string; fields: Record<string, string>; sourcePage?: number; section?: string },
    ifMatch?: IfMatch,
  ) {
    return this.inReview(pid, recordId, async ({ tx, type, reading }) => {
      const gd = groupDef(type, input.group);
      const kd = kindDef(type, input.group, input.kind);
      if (!gd || !kd) return fail(400, 'INVALID_GROUP', 'Not a group or kind of this document type');
      if (gd.single && reading.items.some((i) => i.groupKey === input.group && i.state !== 'removed')) {
        return fail(400, 'INVALID_GROUP', 'This group has its item already');
      }
      const edits: Record<string, FieldEdit> = {};
      for (const [k, v] of Object.entries(input.fields)) edits[k] = { value: v };
      const problems = validateFieldEdits(type, input.group, input.kind, edits);
      if (kd.primary && !(input.fields[kd.primary] ?? '').trim()) problems.push({ path: `fields.${kd.primary}`, message: 'A value is required' });
      if (problems.length) return fail(400, 'VALIDATION_ERROR', 'Invalid request', { fields: problems });

      const last = reading.items.filter((i) => i.groupKey === input.group).reduce((m, i) => Math.max(m, i.position), -1);
      const id = crypto.randomUUID();
      await tx.recordReadingItem.create({
        data: {
          id,
          readingId: reading.id,
          recordId,
          patientProfileId: pid,
          groupKey: input.group,
          kind: input.kind,
          position: last + 1,
          section: input.section ?? null,
          sourcePage: input.sourcePage ?? null,
          state: 'added_by_you',
          origin: 'you',
          checkedAt: new Date(),
          fields: {
            create: allFieldKeys(kd).map((key, i) => {
              const v = input.fields[key]?.trim();
              return {
                patientProfileId: pid,
                recordId,
                key,
                position: i,
                userValue: v ? v : null,
                source: v ? 'edited' : 'read',
                unclear: false,
                history: [],
              };
            }),
          },
        },
      });
      // A section that was empty or unread is not any more: its earlier decision no longer applies.
      const sections = sectionsOf(reading);
      if (sections[input.group]) {
        // A required kind that was settled as "not on the document" is no longer: this item is it.
        const { [input.kind]: _settled, ...otherKinds } = sections[input.group]!.kindDecisions ?? {};
        sections[input.group] = { found: 'found', decision: null, ...(Object.keys(otherKinds).length > 0 ? { kindDecisions: otherKinds } : {}) };
        await tx.recordReading.update({ where: { id: reading.id }, data: { sections: sections as unknown as Prisma.InputJsonValue } });
      }
      const fresh = await this.finish(tx, userId, recordId, 'ITEM_ADDED', id);
      return this.reply(type, fresh, id);
    }, { ifMatch });
  }

  async confirmGroup(userId: string, pid: string, recordId: string, group: string, decision: 'none' | 'unable' | undefined, kind?: string, ifMatch?: IfMatch) {
    return this.inReview<Record<string, unknown>>(pid, recordId, async ({ tx, type, reading }) => {
      const gd = groupDef(type, group);
      if (!gd) return fail(400, 'INVALID_GROUP', 'Not a group of this document type');
      const active = reading.items.filter((i) => i.groupKey === group && i.state !== 'removed');

      if (kind !== undefined && decision) {
        // "No impression on this report": a decision for one required kind that is not on the record.
        if (!gd.requiredKinds?.includes(kind)) return fail(400, 'INVALID_KIND', 'This kind has no decision of its own');
        if (active.some((i) => i.kind === kind)) return fail(400, 'KIND_HAS_ITEMS', 'This kind has items; check them instead');
        const sections = sectionsOf(reading);
        const section = sections[group] ?? { found: 'none' as const, decision: null };
        if (decision === 'none' && section.found === 'unreadable') {
          // RX-MAT-17: a part that could not be read is never "none".
          return fail(400, 'SECTION_UNREADABLE', 'This part could not be read, so it cannot be confirmed as empty');
        }
        sections[group] = { ...section, kindDecisions: { ...(section.kindDecisions ?? {}), [kind]: decision } };
        await tx.recordReading.update({ where: { id: reading.id }, data: { sections: sections as unknown as Prisma.InputJsonValue } });
        const fresh = await this.finish(tx, userId, recordId, 'GROUP_CONFIRMED', recordId);
        return { ok: true as const, value: { group, kind, found: section.found, decision, reading: this.summaryOf(type, fresh) } };
      }

      if (decision) {
        if (active.length > 0) return fail(400, 'SECTION_HAS_ITEMS', 'This group has items; check them instead');
        const sections = sectionsOf(reading);
        const section = sections[group] ?? { found: 'none' as const, decision: null };
        if (decision === 'none' && section.found === 'unreadable') {
          // RX-MAT-17: a section that could not be read is never "none".
          return fail(400, 'SECTION_UNREADABLE', 'This part could not be read, so it cannot be confirmed as empty');
        }
        sections[group] = { ...section, found: section.found, decision };
        await tx.recordReading.update({ where: { id: reading.id }, data: { sections: sections as unknown as Prisma.InputJsonValue } });
        const fresh = await this.finish(tx, userId, recordId, 'GROUP_CONFIRMED', recordId);
        return { ok: true as const, value: { group, found: sections[group]!.found, decision, reading: this.summaryOf(type, fresh) } };
      }

      if (!gd.bulkKinds?.length) return fail(400, 'GROUP_CONFIRM_NOT_ALLOWED', 'Each item in this group is confirmed one by one');
      const confirmed: string[] = [];
      const skipped: string[] = [];
      for (const item of active.filter((i) => gd.bulkKinds!.includes(i.kind))) {
        if (isChecked(item.state)) continue;
        const unclear = item.fields.some((f) => f.unclear || f.source === 'unable');
        if (item.state !== 'needs_check' || unclear || needsOwnLook(item.fields)) {
          skipped.push(item.id);
          continue;
        }
        await tx.recordReadingItem.update({ where: { id: item.id }, data: { state: 'confirmed', checkedAt: new Date() } });
        confirmed.push(item.id);
      }
      const fresh = await this.finish(tx, userId, recordId, 'GROUP_CONFIRMED', recordId);
      return { ok: true as const, value: { confirmedItemIds: confirmed, skippedItemIds: skipped, reading: this.summaryOf(type, fresh) } };
    }, { ifMatch });
  }

  // --------------------------------------------------------------------------------------------- save

  async save(
    userId: string,
    pid: string,
    recordId: string,
    input: { duplicate?: { choice: 'updated_copy' | 'different' | 'open_saved'; recordId?: string }; nameDecision?: 'mine' },
  ): Promise<Out<SaveResult>> {
    return runTransaction(this.prisma, async (tx) => {
      const record = await tx.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null } });
      if (!record) return NOT_FOUND;
      const type = typeOrNull(record.documentType);
      if (!type) return fail(409, 'TYPE_NOT_CONFIRMED', 'Confirm the document type first');
      const reading = await this.current(tx, recordId);
      const items = reading && reading.extractedType === type ? reading.items : [];
      const like = itemsAsLike(items);

      const done = async (): Promise<Out<SaveResult>> => {
        await syncRecord(tx, recordId);
        const rec = await tx.healthRecord.findFirstOrThrow({ where: { id: recordId }, include: recordInclude });
        const summary = reading ? this.summaryOf(type, (await this.current(tx, recordId))!) : { progress: { total: 0, checked: 0, needAttention: 0 } };
        return { ok: true, value: { saved: true, record: toDetail(rec), summary: summary.progress } };
      };

      // A second save, or a retry after a lost reply, returns the same record (AT-03-17).
      if (record.savedAt) return done();

      // D10: the name on the document.
      const profile = await tx.patientProfile.findUnique({ where: { id: pid }, select: { fullName: true } });
      const nameOnDocument = nameOnDocumentOf(like);
      const nameMismatch = nameMatchesProfile(nameOnDocument, profile?.fullName) === false && input.nameDecision !== 'mine';

      // D8: look-alikes, unless the request already says how to resolve them.
      let candidates: Array<{ row: RecordRow; matchedOn: Array<'date' | 'provider' | 'items'> }> = [];
      if (!input.duplicate) {
        const mine = lookAlikeFacts(type, like);
        const others = await tx.healthRecord.findMany({
          where: { patientProfileId: pid, id: { not: recordId }, deletedAt: null, savedAt: { not: null }, documentType: type },
          include: { ...recordInclude, readings: { where: { supersededAt: null }, include: readingInclude } },
          orderBy: { savedAt: 'desc' },
          take: 200,
        });
        for (const o of others) {
          const r = (o as unknown as { readings: ReadingRow[] }).readings[0];
          if (!r || r.extractedType !== type) continue;
          const matchedOn = lookAlikeMatch(mine, lookAlikeFacts(type, itemsAsLike(r.items)));
          if (matchedOn) candidates.push({ row: o as unknown as RecordRow, matchedOn });
        }
      }

      if (nameMismatch || candidates.length > 0) {
        return {
          ok: true,
          value: {
            saved: false,
            reason: 'needs_decision',
            nameMismatch,
            nameOnDocument: nameMismatch ? nameOnDocument : null,
            lookAlikes: candidates.map((c) => {
              const restricted = c.row.isRestricted;
              const sum = toDetail(c.row);
              const providerKey = typeDef(type).providerKeys.find((k) => lookAlikeProviderValue(c.row, k));
              return {
                recordId: c.row.id,
                ...(restricted ? {} : { title: sum.title, documentType: typeOrNull(c.row.documentType), provider: providerKey ? lookAlikeProviderValue(c.row, providerKey) : null }),
                documentDate: restricted ? null : sum.documentDate,
                pageCount: sum.pageCount,
                savedAt: (c.row.savedAt ?? c.row.createdAt).toISOString(),
                matchedOn: c.matchedOn,
              };
            }),
          },
        };
      }

      let previousVersionId: string | null = null;
      if (input.duplicate) {
        const { choice } = input.duplicate;
        if (choice === 'updated_copy' || choice === 'open_saved') {
          const target = input.duplicate.recordId
            ? await tx.healthRecord.findFirst({ where: { id: input.duplicate.recordId, patientProfileId: pid, deletedAt: null, savedAt: { not: null } } })
            : null;
          if (!target || target.id === recordId) return fail(404, 'NOT_FOUND', 'Record not found');
          if (choice === 'open_saved') {
            await tx.healthRecord.update({ where: { id: recordId }, data: { deletedAt: new Date(), deletedReason: OPEN_SAVED_REASON } });
            await recordAudit(tx, { userId, kind: 'OPEN_SAVED', resourceId: recordId });
            return { ok: true, value: { saved: false, reason: 'opened_saved', openRecordId: target.id } };
          }
          previousVersionId = target.id;
        }
      }

      const claimed = await tx.healthRecord.updateMany({
        where: { id: recordId, savedAt: null },
        data: { savedAt: new Date(), previousVersionId, nameAcceptedAt: input.nameDecision === 'mine' ? new Date() : null, checkedByUserId: userId },
      });
      if (claimed.count === 1) await recordAudit(tx, { userId, kind: 'SAVED', resourceId: recordId });
      return done();
    });
  }

  async notMine(userId: string, pid: string, recordId: string): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const changed = await tx.healthRecord.updateMany({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, data: { deletedAt: new Date() } });
      if (changed.count !== 1) return false;
      await reassignTasks(tx, pid, recordId);
      await recordAudit(tx, { userId, kind: 'NOT_MINE', resourceId: recordId });
      return true;
    });
  }
}

/** The provider name shown for a look-alike candidate: the first provider key that has a value on its details card. */
function lookAlikeProviderValue(row: RecordRow, key: string): string | null {
  const reading = (row as unknown as { readings?: ReadingRow[] }).readings?.[0];
  const details = reading?.items.find((i) => i.groupKey === 'details' && i.state !== 'removed');
  const f = details?.fields.find((x) => x.key === key);
  const v = f ? (f.source === 'edited' ? f.userValue : f.readValue ?? f.asWritten) : null;
  return v?.trim() || null;
}

export { DOCUMENT_TYPES };
