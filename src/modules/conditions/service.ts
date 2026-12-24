import { BEFORE_BIRTH_MESSAGE, DATE_BEFORE_BIRTH, beforeBirth, birthDateOf } from '../access/birth-date.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';
import { defaultRecordTitle } from '../records/records.js';
import { recordConditionAudit } from './audit.js';
import { fold, untilBeforeSince, type YearMonth } from './rules.js';
import { standardConditionFor, oftenMeansFor } from './reviewed-lists.js';
import { buildSuggestionGroups, eligibleItems, firstMentioned, type EligibleItem } from './suggestions.js';

/**
 * Plan v2 Phase 9 T1, R-CON-01. The person's own list of conditions. A condition exists only after the person's
 * POST (rule 10); words are kept as written (rule 12); Since and Until are never prefilled (rule 13). Nothing here
 * logs a name or writes one to an audit row (rule 8). Another patient's id of any kind is a 404 (rule 4).
 */

export class ConditionError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
    readonly fields?: Array<{ path: string; message: string }>,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const notFound = (what = 'Condition') => new ConditionError(404, 'NOT_FOUND', `${what} not found`);

export type Status = 'CURRENT' | 'PAST' | 'NOT_SURE';
export type Certainty = 'CONFIRMED' | 'SUSPECTED';
export type RemovalReason = 'ADDED_BY_MISTAKE' | 'RULED_OUT' | 'OTHER';

export interface ConditionInput {
  nameAsTyped: string;
  matchedName?: string | null;
  status: Status;
  certainty: Certainty;
  since?: YearMonth | null;
  until?: YearMonth | null;
  notes?: string | null;
  isPrivate?: boolean;
  addAnyway?: boolean;
}
export type ConditionPatch = Partial<Omit<ConditionInput, 'addAnyway'>>;

type Tx = Prisma.TransactionClient;
const EDIT_CODES = ['EDITED', 'MARKED_PAST', 'MARKED_CURRENT', 'MARKED_NOT_SURE', 'MADE_PRIVATE', 'MADE_PUBLIC'];

const ym = (year: number | null, month: number | null): YearMonth | null => (year === null ? null : { year, month });
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const isoDay = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

type ConditionRow = Prisma.ConditionGetPayload<object>;

function rowView(c: ConditionRow, recordCount: number) {
  return {
    id: c.id,
    nameAsTyped: c.nameAsTyped,
    status: c.status as Status,
    certainty: c.certainty as Certainty,
    since: ym(c.sinceYear, c.sinceMonth),
    until: ym(c.untilYear, c.untilMonth),
    isPrivate: c.isPrivate,
    source: c.source as 'ADDED_BY_YOU' | 'DOCUMENT',
    editedFromDocument: c.editedFromDocument,
    recordCount,
  };
}

export class ConditionService {
  constructor(private readonly prisma: PrismaClient, private readonly now: () => Date = () => new Date()) {}

  // ---------- list ----------

  async list(pid: string) {
    const [rows, items] = await Promise.all([
      this.prisma.condition.findMany({
        where: { patientProfileId: pid, mergedIntoId: null },
        include: { recordLinks: { where: { record: { deletedAt: null } }, select: { recordId: true } } },
      }),
      eligibleItems(this.prisma, pid),
    ]);
    const byName = (a: { nameAsTyped: string }, b: { nameAsTyped: string }) => fold(a.nameAsTyped).localeCompare(fold(b.nameAsTyped));
    const view = (r: (typeof rows)[number]) => rowView(r, r.recordLinks.length);
    const active = rows.filter((r) => r.deletedAt === null);
    const names = active.map((r) => ({ id: r.id, nameAsTyped: r.nameAsTyped, matchedName: r.matchedName }));
    const sug = buildSuggestionGroups(items, names);
    return {
      // Not sure rows sit with Current (R-CON-01 section 3).
      current: active.filter((r) => r.status !== 'PAST').sort(byName).map(view),
      past: active.filter((r) => r.status === 'PAST').sort(byName).map(view),
      removed: rows
        .filter((r) => r.deletedAt !== null)
        .sort((a, b) => b.deletedAt!.getTime() - a.deletedAt!.getTime())
        .map((r) => ({ ...view(r), removedAt: r.deletedAt!.toISOString(), removalReason: r.removalReason as RemovalReason | null })),
      /** Wordings waiting for the person: the "n things to review" card and the Records home count. */
      toReview: sug.count,
    };
  }

  // ---------- detail ----------

  async get(pid: string, id: string) {
    return this.detail(this.prisma as unknown as Tx, pid, id);
  }

  private async detail(db: Tx, pid: string, id: string) {
    const c = await db.condition.findFirst({
      where: { id, patientProfileId: pid, mergedIntoId: null },
      include: {
        wordings: { orderBy: { createdAt: 'asc' } },
        recordLinks: { where: { record: { deletedAt: null } }, include: { record: { select: { id: true, title: true, createdAt: true, documentType: true, documentDate: true, isRestricted: true } } } },
        courseLinks: { include: { course: { select: { id: true, nameAsWritten: true, status: true } } } },
        history: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!c) throw notFound();
    const t = db;
    const relatedIds = [...new Set(c.history.flatMap((h) => (h.relatedConditionId ? [h.relatedConditionId] : [])))];
    const related = relatedIds.length ? await t.condition.findMany({ where: { id: { in: relatedIds }, patientProfileId: pid }, select: { id: true, nameAsTyped: true } }) : [];
    const relatedName = new Map(related.map((r) => [r.id, r.nameAsTyped]));
    const merges = await t.conditionMerge.findMany({ where: { patientProfileId: pid, keptId: id, undoneAt: null }, orderBy: { createdAt: 'desc' } });
    const mergedNames = merges.length ? await t.condition.findMany({ where: { id: { in: merges.map((m) => m.mergedId) }, patientProfileId: pid }, select: { id: true, nameAsTyped: true } }) : [];
    const mergedName = new Map(mergedNames.map((m) => [m.id, m.nameAsTyped]));

    const recordMap = new Map(c.recordLinks.map((l) => [l.recordId, l]));
    const records = c.recordLinks
      .map((l) => ({
        id: l.record.id,
        title: l.record.isRestricted ? 'Restricted record' : (l.record.title ?? defaultRecordTitle(l.record.createdAt)),
        documentType: l.record.documentType,
        documentDate: l.record.isRestricted ? null : isoDay(l.record.documentDate),
        isRestricted: l.record.isRestricted,
        linkedAt: l.createdAt.toISOString(),
      }))
      .sort((a, b) => (b.documentDate ?? '').localeCompare(a.documentDate ?? '') || b.linkedAt.localeCompare(a.linkedAt));
    const dates = records.map((r) => r.documentDate).filter((d): d is string => d !== null).sort();

    // "Different records say different things": only when the wordings map to different STANDARD conditions in the
    // reviewed list (D2). The list ships empty, so this is always an empty list for now.
    const standard = new Map<string, string[]>();
    for (const w of c.wordings) {
      const std = standardConditionFor(fold(w.wording));
      if (std) standard.set(std, [...(standard.get(std) ?? []), w.id]);
    }
    const differentRecords = standard.size >= 2 ? [...standard.entries()].map(([standardId, wordingIds]) => ({ standardId, wordingIds })) : [];

    return {
      ...rowView(c, c.recordLinks.length),
      matchedName: c.matchedName,
      notes: c.notes,
      sourceRecordId: c.sourceRecordId,
      removed: c.deletedAt !== null,
      removedAt: iso(c.deletedAt),
      removalReason: c.removalReason as RemovalReason | null,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
      /** The earliest checked record date among the linked records. A hint only; it never fills Since (rule 13). */
      firstMentioned: dates[0] ?? null,
      wordings: c.wordings.map((w) => {
        const link = recordMap.get(w.recordId);
        return {
          id: w.id,
          wording: w.wording,
          oftenMeans: oftenMeansFor(fold(w.wording)),
          recordId: w.recordId,
          recordTitle: link ? (link.record.isRestricted ? 'Restricted record' : (link.record.title ?? defaultRecordTitle(link.record.createdAt))) : null,
          documentType: link?.record.documentType ?? null,
          documentDate: link && !link.record.isRestricted ? isoDay(link.record.documentDate) : null,
        };
      }),
      differentRecords,
      records,
      courses: c.courseLinks.map((l) => ({ id: l.course.id, nameAsWritten: l.course.nameAsWritten, status: l.course.status })),
      history: c.history.map((h) => ({
        id: h.id,
        code: h.code,
        at: h.createdAt.toISOString(),
        relatedCondition: h.relatedConditionId ? { id: h.relatedConditionId, nameAsTyped: relatedName.get(h.relatedConditionId) ?? null } : null,
        recordId: h.recordId,
        mergeId: h.mergeId,
        extra: h.details,
      })),
      merges: merges.map((m) => ({ id: m.id, mergedConditionId: m.mergedId, mergedName: mergedName.get(m.mergedId) ?? null, at: m.createdAt.toISOString() })),
    };
  }

  // ---------- create, edit, remove, restore ----------

  private validateDates(status: Status, since: YearMonth | null, until: YearMonth | null): void {
    const year = this.now().getUTCFullYear();
    const fields: Array<{ path: string; message: string }> = [];
    for (const [k, v] of [['since', since], ['until', until]] as const) {
      if (v && v.year > year) fields.push({ path: `${k}.year`, message: 'Cannot be in the future' });
    }
    if (until && status !== 'PAST') fields.push({ path: 'until', message: 'Only a past condition has an end' });
    if (since && until && untilBeforeSince(since, until)) fields.push({ path: 'until', message: 'Cannot be before Since' });
    if (fields.length) throw new ConditionError(400, 'VALIDATION_ERROR', 'Invalid condition', fields);
  }

  private async checkAfterBirth(tx: Tx, pid: string, dates: Record<string, YearMonth | null | undefined>): Promise<void> {
    const dob = await birthDateOf(tx, pid);
    const fields = Object.entries(dates)
      .filter(([, v]) => v && beforeBirth(v.year, v.month, dob))
      .map(([k]) => ({ path: `${k}.year`, message: BEFORE_BIRTH_MESSAGE }));
    if (fields.length) throw new ConditionError(400, DATE_BEFORE_BIRTH, BEFORE_BIRTH_MESSAGE, fields);
  }

  private async duplicate(tx: Tx, pid: string, name: string, matched: string | null | undefined, exceptId?: string) {
    const f = fold(name);
    const m = matched ? fold(matched) : null;
    const active = await tx.condition.findMany({ where: { patientProfileId: pid, deletedAt: null, mergedIntoId: null }, select: { id: true, nameAsTyped: true, matchedName: true } });
    return active.find((c) => c.id !== exceptId && [fold(c.nameAsTyped), c.matchedName ? fold(c.matchedName) : null].some((x) => x !== null && (x === f || x === m)));
  }

  private async history(tx: Tx, pid: string, conditionId: string, code: string, extra: { relatedConditionId?: string; recordId?: string; mergeId?: string; details?: Prisma.InputJsonObject } = {}) {
    await tx.conditionHistory.create({ data: { patientProfileId: pid, conditionId, code, details: extra.details ?? {}, relatedConditionId: extra.relatedConditionId, recordId: extra.recordId, mergeId: extra.mergeId } });
  }

  private async createRow(tx: Tx, userId: string, pid: string, input: ConditionInput, from?: { recordId: string; wording: string; itemId: string }) {
    if (!input.addAnyway) {
      const dup = await this.duplicate(tx, pid, input.nameAsTyped, input.matchedName);
      if (dup) throw new ConditionError(409, 'CONDITION_ALREADY_LISTED', 'This condition is already in your list', undefined, { conditionId: dup.id });
    }
    const since = input.since ?? null;
    const until = input.until ?? null;
    this.validateDates(input.status, since, until);
    await this.checkAfterBirth(tx, pid, { since, until });
    const row = await tx.condition.create({
      data: {
        patientProfileId: pid,
        nameAsTyped: input.nameAsTyped,
        matchedName: input.matchedName ?? null,
        status: input.status,
        certainty: input.certainty,
        sinceYear: since?.year ?? null,
        sinceMonth: since?.month ?? null,
        untilYear: until?.year ?? null,
        untilMonth: until?.month ?? null,
        notes: input.notes ?? null,
        isPrivate: input.isPrivate ?? false,
        source: from ? 'DOCUMENT' : 'ADDED_BY_YOU',
        sourceRecordId: from?.recordId ?? null,
      },
    });
    await recordConditionAudit(tx, { userId, kind: 'CREATED', resourceId: row.id });
    await this.history(tx, pid, row.id, 'ADDED', { recordId: from?.recordId });
    if (from) {
      await tx.conditionWording.create({ data: { patientProfileId: pid, conditionId: row.id, recordId: from.recordId, itemId: from.itemId, wording: from.wording } });
      await tx.conditionRecordLink.create({ data: { patientProfileId: pid, conditionId: row.id, recordId: from.recordId } });
    }
    return row.id;
  }

  async create(userId: string, pid: string, input: ConditionInput) {
    return runTransaction(this.prisma, async (tx) => {
      const id = await this.createRow(tx, userId, pid, input);
      return this.detail(tx, pid, id);
    });
  }

  async update(userId: string, pid: string, id: string, patch: ConditionPatch, ifMatch?: IfMatch) {
    return runTransaction(this.prisma, async (tx) => {
      const c = await tx.condition.findFirst({ where: { id, patientProfileId: pid, deletedAt: null, mergedIntoId: null } });
      if (!c) throw notFound();
      // Phase 10 D15: a stale If-Match writes nothing (the row is locked and compared before anything changes).
      await assertFresh(tx, 'conditions', id, ifMatch);
      const status = patch.status ?? (c.status as Status);
      const since = patch.since !== undefined ? patch.since : ym(c.sinceYear, c.sinceMonth);
      let until = patch.until !== undefined ? patch.until : ym(c.untilYear, c.untilMonth);
      // Moving off Past clears the end; sending an end for a non-past condition is a 400 (validateDates).
      if (patch.status && patch.status !== 'PAST' && patch.until === undefined) until = null;
      this.validateDates(status, since, until);
      // Only a date being sent now is checked, so an older entry can still be renamed or removed.
      await this.checkAfterBirth(tx, pid, { since: patch.since, until: patch.until });
      const data: Prisma.ConditionUncheckedUpdateInput = {
        ...(patch.nameAsTyped !== undefined ? { nameAsTyped: patch.nameAsTyped } : {}),
        ...(patch.matchedName !== undefined ? { matchedName: patch.matchedName } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.certainty !== undefined ? { certainty: patch.certainty } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.isPrivate !== undefined ? { isPrivate: patch.isPrivate } : {}),
        sinceYear: since?.year ?? null,
        sinceMonth: since?.month ?? null,
        untilYear: until?.year ?? null,
        untilMonth: until?.month ?? null,
      };
      const changedStatus = patch.status !== undefined && patch.status !== c.status;
      const changedPrivate = patch.isPrivate !== undefined && patch.isPrivate !== c.isPrivate;
      const touched = Object.keys(patch).filter((k) => !(k === 'status' && changedStatus) && !(k === 'isPrivate' && changedPrivate));
      if (c.source === 'DOCUMENT' && Object.keys(patch).length > 0) data.editedFromDocument = true;
      await tx.condition.update({ where: { id }, data });
      await recordConditionAudit(tx, { userId, kind: 'UPDATED', resourceId: id });
      if (changedStatus) await this.history(tx, pid, id, patch.status === 'PAST' ? 'MARKED_PAST' : patch.status === 'CURRENT' ? 'MARKED_CURRENT' : 'MARKED_NOT_SURE');
      if (changedPrivate) await this.history(tx, pid, id, patch.isPrivate ? 'MADE_PRIVATE' : 'MADE_PUBLIC');
      // Field names only (codes), never values.
      if (touched.length > 0) await this.history(tx, pid, id, 'EDITED', { details: { fields: touched } });
      return this.detail(tx, pid, id);
    });
  }

  async remove(userId: string, pid: string, id: string, reason: RemovalReason | null) {
    return runTransaction(this.prisma, async (tx) => {
      const n = await tx.condition.updateMany({ where: { id, patientProfileId: pid, deletedAt: null, mergedIntoId: null }, data: { deletedAt: this.now(), removalReason: reason } });
      if (n.count !== 1) throw notFound();
      await recordConditionAudit(tx, { userId, kind: 'REMOVED', resourceId: id });
      await this.history(tx, pid, id, 'REMOVED', { details: reason ? { reason } : {} });
      return this.detail(tx, pid, id);
    });
  }

  async restore(userId: string, pid: string, id: string) {
    return runTransaction(this.prisma, async (tx) => {
      const n = await tx.condition.updateMany({ where: { id, patientProfileId: pid, deletedAt: { not: null }, mergedIntoId: null }, data: { deletedAt: null, removalReason: null } });
      if (n.count !== 1) throw notFound();
      await recordConditionAudit(tx, { userId, kind: 'RESTORED', resourceId: id });
      await this.history(tx, pid, id, 'RESTORED');
      return this.detail(tx, pid, id);
    });
  }

  // ---------- links ----------

  private async activeCondition(tx: Tx, pid: string, id: string) {
    const c = await tx.condition.findFirst({ where: { id, patientProfileId: pid, deletedAt: null, mergedIntoId: null }, select: { id: true } });
    if (!c) throw notFound();
  }

  async linkRecord(userId: string, pid: string, id: string, recordId: string) {
    return runTransaction(this.prisma, async (tx) => {
      await this.activeCondition(tx, pid, id);
      const rec = await tx.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null, savedAt: { not: null }, isRestricted: false }, select: { id: true } });
      if (!rec) throw notFound('Record');
      const had = await tx.conditionRecordLink.findFirst({ where: { conditionId: id, recordId }, select: { id: true } });
      if (!had) {
        await tx.conditionRecordLink.create({ data: { patientProfileId: pid, conditionId: id, recordId } });
        await recordConditionAudit(tx, { userId, kind: 'RECORD_LINKED', resourceId: id });
        await this.history(tx, pid, id, 'RECORD_LINKED', { recordId });
      }
      return this.detail(tx, pid, id);
    });
  }

  /** Unlinking never deletes the record; the wordings it gave leave "As written" (AT-CON-07). */
  async unlinkRecord(userId: string, pid: string, id: string, recordId: string) {
    return runTransaction(this.prisma, async (tx) => {
      await this.activeCondition(tx, pid, id);
      const n = await tx.conditionRecordLink.deleteMany({ where: { conditionId: id, recordId, patientProfileId: pid } });
      if (n.count !== 1) throw notFound('Link');
      await tx.conditionWording.deleteMany({ where: { conditionId: id, recordId, patientProfileId: pid } });
      await recordConditionAudit(tx, { userId, kind: 'RECORD_UNLINKED', resourceId: id });
      await this.history(tx, pid, id, 'RECORD_UNLINKED', { recordId });
      return this.detail(tx, pid, id);
    });
  }

  async linkCourse(userId: string, pid: string, id: string, courseId: string) {
    return runTransaction(this.prisma, async (tx) => {
      await this.activeCondition(tx, pid, id);
      const course = await tx.course.findFirst({ where: { id: courseId, patientProfileId: pid }, select: { id: true } });
      if (!course) throw notFound('Course');
      const had = await tx.conditionCourseLink.findFirst({ where: { conditionId: id, courseId }, select: { id: true } });
      if (!had) {
        await tx.conditionCourseLink.create({ data: { patientProfileId: pid, conditionId: id, courseId } });
        await recordConditionAudit(tx, { userId, kind: 'COURSE_LINKED', resourceId: id });
        await this.history(tx, pid, id, 'COURSE_LINKED');
      }
      return this.detail(tx, pid, id);
    });
  }

  async unlinkCourse(userId: string, pid: string, id: string, courseId: string) {
    return runTransaction(this.prisma, async (tx) => {
      await this.activeCondition(tx, pid, id);
      const n = await tx.conditionCourseLink.deleteMany({ where: { conditionId: id, courseId, patientProfileId: pid } });
      if (n.count !== 1) throw notFound('Link');
      await recordConditionAudit(tx, { userId, kind: 'COURSE_UNLINKED', resourceId: id });
      await this.history(tx, pid, id, 'COURSE_UNLINKED');
      return this.detail(tx, pid, id);
    });
  }

  // ---------- suggestions ----------

  async suggestions(pid: string) {
    const [items, active] = await Promise.all([
      eligibleItems(this.prisma, pid),
      this.prisma.condition.findMany({ where: { patientProfileId: pid, deletedAt: null, mergedIntoId: null }, select: { id: true, nameAsTyped: true, matchedName: true } }),
    ]);
    return buildSuggestionGroups(items, active);
  }

  async firstMentionedFor(pid: string, wording: string) {
    const r = firstMentioned(await eligibleItems(this.prisma, pid), wording);
    return { firstMentioned: r.date, recordCount: r.recordCount };
  }

  /** The item must be a checked diagnosis item the rules allow and not already a condition's wording; else 404. */
  private async candidate(tx: Tx, pid: string, itemId: string): Promise<EligibleItem> {
    const found = (await eligibleItems(tx, pid)).find((i) => i.itemId === itemId && !i.linked);
    if (!found) throw notFound('Suggestion');
    return found;
  }

  async linkSuggestion(userId: string, pid: string, itemId: string, conditionId: string) {
    return runTransaction(this.prisma, async (tx) => {
      const item = await this.candidate(tx, pid, itemId);
      await this.activeCondition(tx, pid, conditionId);
      await tx.conditionSuggestionDismissal.deleteMany({ where: { itemId, patientProfileId: pid } });
      await tx.conditionWording.create({ data: { patientProfileId: pid, conditionId, recordId: item.recordId, itemId, wording: item.wording } });
      const had = await tx.conditionRecordLink.findFirst({ where: { conditionId, recordId: item.recordId }, select: { id: true } });
      if (!had) await tx.conditionRecordLink.create({ data: { patientProfileId: pid, conditionId, recordId: item.recordId } });
      await recordConditionAudit(tx, { userId, kind: 'SUGGESTION_LINKED', resourceId: itemId });
      await this.history(tx, pid, conditionId, 'WORDING_ADDED', { recordId: item.recordId });
      return this.detail(tx, pid, conditionId);
    });
  }

  /** "Add as Condition": the person's POST, with the fields they chose. Since and Until are only what they sent. */
  async addFromSuggestion(userId: string, pid: string, itemId: string, input: ConditionInput) {
    return runTransaction(this.prisma, async (tx) => {
      const item = await this.candidate(tx, pid, itemId);
      await tx.conditionSuggestionDismissal.deleteMany({ where: { itemId, patientProfileId: pid } });
      const id = await this.createRow(tx, userId, pid, input, { recordId: item.recordId, wording: item.wording, itemId });
      await recordConditionAudit(tx, { userId, kind: 'SUGGESTION_ADDED', resourceId: itemId });
      return this.detail(tx, pid, id);
    });
  }

  async dismiss(userId: string, pid: string, itemId: string) {
    return runTransaction(this.prisma, async (tx) => {
      const item = await this.candidate(tx, pid, itemId);
      if (!item.dismissed) {
        await tx.conditionSuggestionDismissal.create({ data: { patientProfileId: pid, itemId, recordId: item.recordId } });
        await recordConditionAudit(tx, { userId, kind: 'SUGGESTION_DISMISSED', resourceId: itemId });
      }
      return { itemId, dismissed: true };
    });
  }

  async restoreSuggestion(userId: string, pid: string, itemId: string) {
    return runTransaction(this.prisma, async (tx) => {
      await this.candidate(tx, pid, itemId);
      const n = await tx.conditionSuggestionDismissal.deleteMany({ where: { itemId, patientProfileId: pid } });
      if (n.count > 0) await recordConditionAudit(tx, { userId, kind: 'SUGGESTION_RESTORED', resourceId: itemId });
      return { itemId, dismissed: false };
    });
  }

  /** "None Are Conditions" for one record's group. */
  async dismissAll(userId: string, pid: string, recordId: string) {
    return runTransaction(this.prisma, async (tx) => {
      const rec = await tx.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, select: { id: true } });
      if (!rec) throw notFound('Record');
      const waiting = (await eligibleItems(tx, pid)).filter((i) => i.recordId === recordId && !i.linked && !i.dismissed);
      if (waiting.length > 0) {
        await tx.conditionSuggestionDismissal.createMany({ data: waiting.map((i) => ({ patientProfileId: pid, itemId: i.itemId, recordId })) });
        await recordConditionAudit(tx, { userId, kind: 'SUGGESTIONS_DISMISSED_ALL', resourceId: recordId });
      }
      return { recordId, dismissed: waiting.length };
    });
  }

  // ---------- merge ----------

  /** Merges `mergedId` INTO `keptId`. The kept condition keeps its name. */
  async merge(userId: string, pid: string, mergedId: string, keptId: string, keepCertainty?: Certainty) {
    return runTransaction(this.prisma, async (tx) => {
      const [a, k] = await Promise.all([
        tx.condition.findFirst({ where: { id: mergedId, patientProfileId: pid, deletedAt: null, mergedIntoId: null } }),
        tx.condition.findFirst({ where: { id: keptId, patientProfileId: pid, deletedAt: null, mergedIntoId: null } }),
      ]);
      if (!a || !k) throw notFound();
      if (a.id === k.id) throw new ConditionError(400, 'VALIDATION_ERROR', 'Choose two different conditions', [{ path: 'intoId', message: 'Must be a different condition' }]);
      let certainty = k.certainty as Certainty;
      if (a.certainty !== k.certainty) {
        if (!keepCertainty) throw new ConditionError(409, 'CERTAINTY_CHOICE_REQUIRED', 'One says Doctor confirmed, the other Not confirmed. Choose which to keep.');
        certainty = keepCertainty;
      } else if (keepCertainty && keepCertainty !== certainty) {
        throw new ConditionError(400, 'VALIDATION_ERROR', 'Invalid certainty', [{ path: 'keepCertainty', message: 'Must be one of the two conditions\' values' }]);
      }
      const [wordings, aRecs, kRecs, aCourses, kCourses] = await Promise.all([
        tx.conditionWording.findMany({ where: { conditionId: a.id }, select: { id: true } }),
        tx.conditionRecordLink.findMany({ where: { conditionId: a.id } }),
        tx.conditionRecordLink.findMany({ where: { conditionId: k.id }, select: { recordId: true } }),
        tx.conditionCourseLink.findMany({ where: { conditionId: a.id } }),
        tx.conditionCourseLink.findMany({ where: { conditionId: k.id }, select: { courseId: true } }),
      ]);
      const kRecIds = new Set(kRecs.map((r) => r.recordId));
      const kCourseIds = new Set(kCourses.map((r) => r.courseId));
      const movedRecs = aRecs.filter((r) => !kRecIds.has(r.recordId));
      const droppedRecs = aRecs.filter((r) => kRecIds.has(r.recordId));
      const movedCourses = aCourses.filter((r) => !kCourseIds.has(r.courseId));
      const droppedCourses = aCourses.filter((r) => kCourseIds.has(r.courseId));
      const keptPrivate = k.isPrivate || a.isPrivate;

      await tx.conditionWording.updateMany({ where: { conditionId: a.id }, data: { conditionId: k.id } });
      await tx.conditionRecordLink.updateMany({ where: { id: { in: movedRecs.map((r) => r.id) } }, data: { conditionId: k.id } });
      await tx.conditionRecordLink.deleteMany({ where: { id: { in: droppedRecs.map((r) => r.id) } } });
      await tx.conditionCourseLink.updateMany({ where: { id: { in: movedCourses.map((r) => r.id) } }, data: { conditionId: k.id } });
      await tx.conditionCourseLink.deleteMany({ where: { id: { in: droppedCourses.map((r) => r.id) } } });
      await tx.condition.update({ where: { id: k.id }, data: { certainty, isPrivate: keptPrivate } });
      await tx.condition.update({ where: { id: a.id }, data: { mergedIntoId: k.id, mergedAt: this.now() } });

      const snapshot: Prisma.InputJsonObject = {
        keptBefore: { certainty: k.certainty, isPrivate: k.isPrivate },
        keptAfter: { certainty, isPrivate: keptPrivate },
        mergedCertainty: a.certainty,
        wordingIds: wordings.map((w) => w.id),
        movedRecordLinkIds: movedRecs.map((r) => r.id),
        droppedRecordLinks: droppedRecs.map((r) => ({ id: r.id, recordId: r.recordId, createdAt: r.createdAt.toISOString() })),
        movedCourseLinkIds: movedCourses.map((r) => r.id),
        droppedCourseLinks: droppedCourses.map((r) => ({ id: r.id, courseId: r.courseId, createdAt: r.createdAt.toISOString() })),
      };
      const merge = await tx.conditionMerge.create({ data: { patientProfileId: pid, keptId: k.id, mergedId: a.id, snapshot } });
      await recordConditionAudit(tx, { userId, kind: 'MERGED', resourceId: k.id });
      // Both "how sure" values stay in History as codes (AT-CON-13).
      await this.history(tx, pid, k.id, 'MERGED', { relatedConditionId: a.id, mergeId: merge.id, details: { keptCertainty: certainty, otherCertainties: [k.certainty, a.certainty] } });
      await this.history(tx, pid, a.id, 'MERGED_INTO', { relatedConditionId: k.id, mergeId: merge.id });
      return this.detail(tx, pid, k.id);
    });
  }

  async undoMerge(userId: string, pid: string, keptId: string, mergeId: string) {
    return runTransaction(this.prisma, async (tx) => {
      const m = await tx.conditionMerge.findFirst({ where: { id: mergeId, keptId, patientProfileId: pid, undoneAt: null } });
      if (!m) throw notFound('Merge');
      const [k, a] = await Promise.all([
        tx.condition.findFirst({ where: { id: m.keptId, patientProfileId: pid, deletedAt: null, mergedIntoId: null } }),
        tx.condition.findFirst({ where: { id: m.mergedId, patientProfileId: pid, mergedIntoId: m.keptId } }),
      ]);
      if (!k || !a) throw new ConditionError(409, 'MERGE_CANNOT_BE_UNDONE', 'This merge can no longer be undone');
      const s = m.snapshot as {
        keptBefore: { certainty: string; isPrivate: boolean };
        keptAfter: { certainty: string; isPrivate: boolean };
        wordingIds: string[];
        movedRecordLinkIds: string[];
        droppedRecordLinks: Array<{ id: string; recordId: string; createdAt: string }>;
        movedCourseLinkIds: string[];
        droppedCourseLinks: Array<{ id: string; courseId: string; createdAt: string }>;
      };
      await tx.conditionWording.updateMany({ where: { id: { in: s.wordingIds }, conditionId: k.id }, data: { conditionId: a.id } });
      await tx.conditionRecordLink.updateMany({ where: { id: { in: s.movedRecordLinkIds }, conditionId: k.id }, data: { conditionId: a.id } });
      await tx.conditionCourseLink.updateMany({ where: { id: { in: s.movedCourseLinkIds }, conditionId: k.id }, data: { conditionId: a.id } });
      for (const l of s.droppedRecordLinks) {
        const rec = await tx.healthRecord.findFirst({ where: { id: l.recordId, patientProfileId: pid }, select: { id: true } });
        if (rec) await tx.conditionRecordLink.create({ data: { id: l.id, patientProfileId: pid, conditionId: a.id, recordId: l.recordId, createdAt: new Date(l.createdAt) } });
      }
      for (const l of s.droppedCourseLinks) {
        const c = await tx.course.findFirst({ where: { id: l.courseId, patientProfileId: pid }, select: { id: true } });
        if (c) await tx.conditionCourseLink.create({ data: { id: l.id, patientProfileId: pid, conditionId: a.id, courseId: l.courseId, createdAt: new Date(l.createdAt) } });
      }
      // Later edits on the kept condition stay: a value is put back only if nothing changed it since the merge.
      const later = await tx.conditionHistory.findMany({ where: { conditionId: k.id, patientProfileId: pid, createdAt: { gt: m.createdAt }, code: { in: EDIT_CODES } }, select: { code: true, details: true } });
      const editedAfter = later.length;
      const certaintyTouched = later.some((h) => h.code === 'EDITED' && ((h.details as { fields?: string[] } | null)?.fields ?? []).includes('certainty'));
      const privacyTouched = later.some((h) => h.code === 'MADE_PRIVATE' || h.code === 'MADE_PUBLIC');
      await tx.condition.update({
        where: { id: k.id },
        data: {
          ...(!certaintyTouched && k.certainty === s.keptAfter.certainty ? { certainty: s.keptBefore.certainty } : {}),
          ...(!privacyTouched && k.isPrivate === s.keptAfter.isPrivate ? { isPrivate: s.keptBefore.isPrivate } : {}),
        },
      });
      await tx.condition.update({ where: { id: a.id }, data: { mergedIntoId: null, mergedAt: null } });
      await tx.conditionMerge.update({ where: { id: m.id }, data: { undoneAt: this.now() } });
      await recordConditionAudit(tx, { userId, kind: 'MERGE_UNDONE', resourceId: k.id });
      await this.history(tx, pid, k.id, 'MERGE_UNDONE', { relatedConditionId: a.id, mergeId: m.id });
      await this.history(tx, pid, a.id, 'MERGE_UNDONE', { relatedConditionId: k.id, mergeId: m.id });
      if (editedAfter > 0) await this.history(tx, pid, k.id, 'EDITS_KEPT_AFTER_UNMERGE', { mergeId: m.id });
      return this.detail(tx, pid, k.id);
    });
  }
}
