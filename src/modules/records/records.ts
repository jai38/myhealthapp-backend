import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';
import { recordAudit } from './audit.js';
import type { StorageProvider } from '../storage/storage-provider.js';
import { isDocumentType, type DocumentType } from '../ai-extraction/document-types.js';
import { ReadingService } from './reading-service.js';
import type { RowExtra } from './review-rules.js';
import { providerFor, rowExtraFor, readingStatusOf, verificationOf, type ReadingStatusApi } from './reading-view.js';
import type { Progress } from './review-rules.js';
import { PopplerPageRenderer, renderStorageKey, RenderUnavailableError, type PdfPageRenderer } from './page-render.js';
import { buildPartOriginal, partStorageKey } from './part-original.js';
import { reassignTasks } from './record-tasks.js';

/**
 * Plan v2 Phase 4 T1: health records. A record is one PDF (up to 10 pages) or 1 to 10 images, as ordered
 * pages. Every page is a Document that already went through upload-intent, PUT and confirm-upload, so the
 * magic-byte, size, page, dimension and SHA-256 checks and the key documents/<patient>/<uuid> are unchanged.
 * Phase 5: creating a record queues its reading (D2); the type, the checked items and the save live in
 * review-service.ts. The document date is only ever a value the person confirmed (B3).
 * Delete hides the record and keeps the stored files (D3). Audit rows hold ids and action codes only, and
 * no title or file name is ever logged.
 */

export const MAX_IMAGE_PAGES = 10;
export const MAX_PDF_PAGES = 10;
export const MAX_TITLE_LENGTH = 100;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png']);
const SIGNED_URL_SECONDS = 900;
/** How long "Open Saved Record" can be undone (Plan v2 Phase 5 follow-up). */
export const RESTORE_WINDOW_MS = 10 * 60_000;
export const OPEN_SAVED_REASON = 'open_saved';

export type RecordFileType = 'IMAGES' | 'PDF';

export interface RecordPageView {
  id: string;
  /** 1-based, in the order the person sent them. */
  position: number;
  mimeType: string;
  fileSizeBytes: number;
  imageWidth: number | null;
  imageHeight: number | null;
  /** PDF only: how many pages the file has. */
  pdfPageCount: number | null;
  /** Only on a record made by splitting a PDF: the pages of the file this record covers. */
  pdfPageFrom?: number;
  pdfPageTo?: number;
}

export interface RecordSummary {
  id: string;
  /** Who added and who last checked it, as ids; the response step turns them into addedBy and checkedBy (names, for people who may see them). */
  createdByUserId: string | null;
  checkedByUserId: string | null;
  title: string;
  titleIsDefault: boolean;
  /** Older clients: the same as readingStatus, upper-case. */
  status: 'NOT_READ' | 'READING' | 'READ' | 'FAILED';
  readingStatus: ReadingStatusApi;
  verificationStatus: 'unverified' | 'partially_verified' | 'verified';
  documentType: DocumentType | null;
  typeConfirmed: boolean;
  saved: boolean;
  savedAt?: string;
  isRestricted: boolean;
  previousVersionId?: string;
  fileType: RecordFileType;
  /** Image pages, or the PDF's page count (or the pages of a split segment). */
  pageCount: number;
  /** Only from a value the person confirmed; null otherwise. Never the upload date (B3). */
  documentDate: string | null;
  /** "N of M checked": the same counts as the reading's. Null on a restricted record in a list. */
  progress: Progress | null;
  /** The confirmed lab, centre, hospital, doctor or clinic, issuer or provider; null until the person confirmed it. Null on a restricted record in a list. */
  provider: string | null;
  /** Row line 2's extra: `{ kind: 'medicines'|'results'|'doses', count }` or `{ kind: 'bill_total', amount }`, from items the person checked; null otherwise. Null on a restricted record in a list. */
  rowExtra: RowExtra | null;
  /** Phase 8 D13: the "finish checking" reminder the person set, or null. Off by default. */
  checkReminderAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordDetail extends RecordSummary {
  pages: RecordPageView[];
}

export type RecordResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409 | 503; code: string; message: string };

const NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Record not found' } as const;
const UPLOAD_NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Upload not found' } as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Health record · 10 Dec 2026", the date in India time (the app is India-first). */
export function defaultRecordTitle(createdAt: Date): string {
  const ist = new Date(createdAt.getTime() + 330 * 60 * 1000);
  return `Health record · ${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
}

export const recordInclude = {
  pages: { orderBy: { position: 'asc' as const }, include: { document: true } },
  // The current reading with just what a row needs for its counts and provider, in the same query (no N+1).
  readings: {
    where: { supersededAt: null },
    select: {
      status: true,
      extractedType: true,
      sections: true,
      items: {
        select: {
          groupKey: true,
          kind: true,
          state: true,
          fields: { select: { key: true, readValue: true, userValue: true, source: true, unclear: true, asWritten: true } },
        },
      },
    },
  },
} satisfies Prisma.HealthRecordInclude;

export type RecordRow = Prisma.HealthRecordGetPayload<{ include: typeof recordInclude }>;

const isoDate = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

export function summarize(row: RecordRow): RecordSummary {
  const first = row.pages[0]?.document;
  const isPdf = first?.mimeType === 'application/pdf';
  const page = row.pages[0];
  const splitPages = isPdf && page?.pdfPageFrom && page.pdfPageTo ? page.pdfPageTo - page.pdfPageFrom + 1 : null;
  const readingStatus = readingStatusOf(row.readings[0]?.status);
  const type = row.documentType && isDocumentType(row.documentType) ? row.documentType : null;
  const reading = row.readings[0];
  return {
    id: row.id,
    title: row.title ?? defaultRecordTitle(row.createdAt),
    titleIsDefault: row.title === null,
    status: readingStatus.toUpperCase() as RecordSummary['status'],
    readingStatus,
    verificationStatus: row.verificationStatus as RecordSummary['verificationStatus'],
    documentType: type,
    typeConfirmed: type !== null,
    saved: row.savedAt !== null,
    ...(row.savedAt ? { savedAt: row.savedAt.toISOString() } : {}),
    isRestricted: row.isRestricted,
    ...(row.previousVersionId ? { previousVersionId: row.previousVersionId } : {}),
    fileType: isPdf ? 'PDF' : 'IMAGES',
    pageCount: isPdf ? (splitPages ?? first?.pageCount ?? 1) : row.pages.length,
    documentDate: isoDate(row.documentDate),
    progress: verificationOf(type, reading).progress,
    provider: providerFor(type, reading),
    rowExtra: rowExtraFor(type, reading),
    checkReminderAt: row.checkReminderAt ? row.checkReminderAt.toISOString() : null,
    // Resolved to names (addedBy, checkedBy) by the response step, only for people who may see them.
    createdByUserId: row.createdByUserId,
    checkedByUserId: row.checkedByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toDetail(row: RecordRow): RecordDetail {
  return {
    ...summarize(row),
    pages: row.pages.map((p) => ({
      id: p.id,
      position: p.position,
      mimeType: p.document.mimeType,
      fileSizeBytes: p.document.fileSizeBytes,
      imageWidth: p.document.imageWidth,
      imageHeight: p.document.imageHeight,
      pdfPageCount: p.document.mimeType === 'application/pdf' ? p.document.pageCount : null,
      ...(p.pdfPageFrom && p.pdfPageTo ? { pdfPageFrom: p.pdfPageFrom, pdfPageTo: p.pdfPageTo } : {}),
    })),
  };
}

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 50;

export interface RecordCursor {
  at: Date;
  id: string;
}

const encodeRecordCursor = (r: { createdAt: Date; id: string }): string => Buffer.from(`${r.createdAt.toISOString()}|${r.id}`).toString('base64url');

/** Null when the text is not a cursor this API gave out. */
export function decodeRecordCursor(cursor: string): RecordCursor | null {
  const [at = '', id = ''] = Buffer.from(cursor, 'base64url').toString().split('|');
  const date = new Date(at);
  // R3-09: only the exact toISOString() form with a 4-digit year (never year 0): anything else can be beyond Postgres.
  const exact = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) && !at.startsWith('0000') && !Number.isNaN(date.getTime()) && date.toISOString() === at;
  return exact && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? { at: date, id } : null;
}

export class RecordService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageProvider,
    private readonly readings: ReadingService,
    private readonly renderer: PdfPageRenderer = new PopplerPageRenderer(),
  ) {}

  /** `documentIds` are confirmed uploads, in page order. With `read: false` the record is not read at all. */
  async create(userId: string, patientProfileId: string, documentIds: string[], options: { read?: boolean } = {}): Promise<RecordResult<RecordDetail>> {
    const read = options.read ?? true;
    if (documentIds.length < 1) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Add at least one page' };
    if (new Set(documentIds).size !== documentIds.length) {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'The same upload is listed twice' };
    }
    if (documentIds.length > MAX_IMAGE_PAGES) {
      return { ok: false, status: 400, code: 'TOO_MANY_PAGES', message: `A record holds up to ${MAX_IMAGE_PAGES} pages` };
    }
    try {
      const created = await runTransaction(this.prisma, async (tx) => {
        // The scoped client and the explicit patient filter both apply: another patient's upload, a
        // missing one and one that was never confirmed all look the same (404, rule 4).
        const docs = await tx.document.findMany({
          where: { id: { in: documentIds }, patientProfileId, kind: 'UPLOAD' },
          include: { recordPages: { where: { isSplitCopy: false }, select: { id: true } } },
        });
        if (docs.length !== documentIds.length) return UPLOAD_NOT_FOUND;
        if (docs.some((d) => d.recordPages.length > 0)) {
          return { ok: false as const, status: 409 as const, code: 'UPLOAD_ALREADY_USED', message: 'An upload is already part of a record' };
        }
        const byId = new Map(docs.map((d) => [d.id, d]));
        const ordered = documentIds.map((id) => byId.get(id)!);

        const pdfs = ordered.filter((d) => d.mimeType === 'application/pdf');
        const images = ordered.filter((d) => IMAGE_TYPES.has(d.mimeType));
        if (pdfs.length + images.length !== ordered.length) {
          return { ok: false as const, status: 400 as const, code: 'UNSUPPORTED_FILE_TYPE', message: 'Only photos and PDF files can be added' };
        }
        if (pdfs.length > 0 && images.length > 0) {
          return { ok: false as const, status: 400 as const, code: 'MIXED_PAGE_TYPES', message: 'A record is either one PDF or photos, not both' };
        }
        if (pdfs.length > 1) {
          return { ok: false as const, status: 400 as const, code: 'TOO_MANY_PDFS', message: 'A record holds only one PDF' };
        }
        // Fail closed: a PDF whose page count was not recorded by the upload checks is not accepted.
        if (pdfs.length === 1 && (pdfs[0]!.pageCount == null || pdfs[0]!.pageCount < 1 || pdfs[0]!.pageCount > MAX_PDF_PAGES)) {
          return { ok: false as const, status: 400 as const, code: 'TOO_MANY_PAGES', message: `A PDF record holds up to ${MAX_PDF_PAGES} pages` };
        }

        const record = await tx.healthRecord.create({
          data: {
            patientProfileId,
            createdByUserId: userId,
            readingDeclined: !read,
            pages: { create: ordered.map((d, i) => ({ patientProfileId, documentId: d.id, position: i + 1 })) },
          },
        });
        await recordAudit(tx, { userId, kind: 'CREATED', resourceId: record.id });
        // D2: reading starts by itself. The job starts after this transaction commits. Phase 10 D7: with AI reading
        // off, no reading is queued at all (readingStatus stays 'not_read') and the person types the details.
        // `read: false` takes the same path.
        if (!read) await recordAudit(tx, { userId, kind: 'READING_DECLINED', resourceId: record.id });
        const reading = read && (await this.readings.aiReadingOn(tx, userId, patientProfileId))
          ? await this.readings.createReading(tx, { recordId: record.id, patientProfileId, userId, requestedType: null })
          : null;
        const row = await tx.healthRecord.findUniqueOrThrow({ where: { id: record.id }, include: recordInclude });
        return { ok: true as const, value: { detail: toDetail(row), readingId: reading?.id ?? null } };
      });
      if (created.ok) {
        if (created.value.readingId) this.readings.kick(created.value.readingId, patientProfileId);
        return { ok: true, value: created.value.detail };
      }
      return created;
    } catch (err) {
      // Two requests claiming the same upload: the unique key lets one win.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ok: false, status: 409, code: 'UPLOAD_ALREADY_USED', message: 'An upload is already part of a record' };
      }
      throw err;
    }
  }

  /**
   * `pending` = records still to check (S06 Records to Review): saved ones that are unverified or partially verified,
   * and ones whose reading finished but were never saved.
   * Newest first. With `limit` (or a `cursor`) one page is returned (T3-25); without, every record, as before.
   * The cursor is the last row's time and id, so a record added or deleted meanwhile neither repeats nor skips one.
   */
  async list(
    patientProfileId: string,
    opts: { pending?: boolean; limit?: number; after?: RecordCursor } = {},
  ): Promise<{ records: RecordSummary[]; nextCursor: string | null }> {
    const limit = opts.limit ?? (opts.after ? DEFAULT_PAGE_SIZE : undefined);
    const filters: Prisma.HealthRecordWhereInput[] = [];
    if (opts.pending) {
      filters.push({
        OR: [
          { savedAt: { not: null }, verificationStatus: { in: ['unverified', 'partially_verified'] } },
          { savedAt: null, readings: { some: { supersededAt: null, status: 'read' } } },
        ],
      });
    }
    if (opts.after) filters.push({ OR: [{ createdAt: { lt: opts.after.at } }, { createdAt: opts.after.at, id: { lt: opts.after.id } }] });
    const found = await this.prisma.healthRecord.findMany({
      where: { patientProfileId, deletedAt: null, AND: filters },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: recordInclude,
      ...(limit ? { take: limit + 1 } : {}),
    });
    const rows = limit ? found.slice(0, limit) : found;
    const last = limit && found.length > limit ? rows[rows.length - 1] : undefined;
    // A restricted record is never named in a list (CLR-08): the date and title stay behind the unlock.
    const records = rows.map((r) => {
      const s = summarize(r);
      return r.isRestricted ? { ...s, title: 'Restricted record', titleIsDefault: false, documentDate: null, progress: null, provider: null, rowExtra: null } : s;
    });
    return { records, nextCursor: last ? encodeRecordCursor(last) : null };
  }

  async get(patientProfileId: string, id: string): Promise<RecordResult<RecordDetail>> {
    const row = await this.prisma.healthRecord.findFirst({ where: { id, patientProfileId, deletedAt: null }, include: recordInclude });
    return row ? { ok: true, value: toDetail(row) } : NOT_FOUND;
  }

  async rename(userId: string, patientProfileId: string, id: string, title: string, ifMatch?: IfMatch): Promise<RecordResult<RecordDetail>> {
    return runTransaction(this.prisma, async (tx) => {
      // D15: a stale If-Match writes nothing. Another patient's id has no row of ours to lock, and stays a 404 below.
      const own = ifMatch ? await tx.healthRecord.findFirst({ where: { id, patientProfileId, deletedAt: null }, select: { id: true } }) : null;
      if (own) await assertFresh(tx, 'health_records', id, ifMatch);
      const changed = await tx.healthRecord.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { title } });
      if (changed.count !== 1) return NOT_FOUND;
      await recordAudit(tx, { userId, kind: 'RENAMED', resourceId: id });
      const row = await tx.healthRecord.findFirstOrThrow({ where: { id, patientProfileId }, include: recordInclude });
      return { ok: true as const, value: toDetail(row) };
    });
  }

  /** Soft delete: hidden at once, stored files kept (D3). */
  async remove(userId: string, patientProfileId: string, id: string, now: Date = new Date()): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const changed = await tx.healthRecord.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { deletedAt: now } });
      if (changed.count !== 1) return false;
      await reassignTasks(tx, patientProfileId, id);
      await recordAudit(tx, { userId, kind: 'DELETED', resourceId: id });
      return true;
    });
  }

  /**
   * Undo for "Open Saved Record" (D8): only a record hidden that way, only within RESTORE_WINDOW_MS, only the
   * patient's own. Anything else, including a record that was deleted on purpose, is a plain 404.
   */
  async restore(userId: string, patientProfileId: string, id: string, now: Date = new Date()): Promise<RecordResult<RecordDetail>> {
    return runTransaction(this.prisma, async (tx) => {
      const changed = await tx.healthRecord.updateMany({
        where: {
          id,
          patientProfileId,
          deletedReason: OPEN_SAVED_REASON,
          deletedAt: { not: null, gte: new Date(now.getTime() - RESTORE_WINDOW_MS) },
        },
        data: { deletedAt: null, deletedReason: null },
      });
      if (changed.count !== 1) return NOT_FOUND;
      await recordAudit(tx, { userId, kind: 'RESTORED', resourceId: id });
      const row = await tx.healthRecord.findFirstOrThrow({ where: { id, patientProfileId }, include: recordInclude });
      return { ok: true as const, value: toDetail(row) };
    });
  }

  /**
   * A PDF page as a PNG for the crop view: `page` is the page of the PDF file (1-based). Fail closed: a page
   * outside the file (or outside a split record's pages) is a 400, another patient's page is a 404, and a
   * renderer that is missing or fails is a 503. The image is cached under documents/<patient>/<uuid>.
   */
  async renderPage(
    patientProfileId: string,
    recordId: string,
    pageId: string,
    pdfPage: number,
  ): Promise<RecordResult<{ signedUrl: string; expiresInSeconds: number; mimeType: 'image/png'; page: number }>> {
    const row = await this.prisma.healthRecordPage.findFirst({
      where: { id: pageId, recordId, patientProfileId, record: { deletedAt: null } },
      include: { document: true },
    });
    if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Page not found' };
    const doc = row.document;
    if (doc.mimeType !== 'application/pdf') return { ok: false, status: 400, code: 'NOT_A_PDF', message: 'Only a PDF page can be drawn' };
    const total = doc.pageCount;
    if (total == null || total < 1) return { ok: false, status: 400, code: 'INVALID_PAGE', message: 'This file has no page count' };
    const from = row.pdfPageFrom ?? 1;
    const to = Math.min(row.pdfPageTo ?? total, total);
    if (!Number.isInteger(pdfPage) || pdfPage < from || pdfPage > to) {
      return { ok: false, status: 400, code: 'INVALID_PAGE', message: `Page must be from ${from} to ${to}` };
    }
    const key = renderStorageKey(patientProfileId, doc.id, pdfPage);
    try {
      const cached = await this.storage.checkObjectExists(key, patientProfileId);
      if (!cached.exists) {
        const pdf = await this.storage.getObjectBuffer(doc.storageKey, patientProfileId);
        const png = await this.renderer.render(pdf, pdfPage);
        await this.storage.putObject(key, patientProfileId, png, 'image/png');
      }
      const signedUrl = await this.storage.getDownloadSignedUrl(key, patientProfileId, 'image/png');
      return { ok: true, value: { signedUrl, expiresInSeconds: SIGNED_URL_SECONDS, mimeType: 'image/png', page: pdfPage } };
    } catch (err) {
      if (err instanceof RenderUnavailableError) return { ok: false, status: 503, code: 'RENDER_UNAVAILABLE', message: 'This page could not be drawn right now' };
      if (err instanceof Error && /not found/i.test(err.message)) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Page not found' };
      throw err;
    }
  }

  async pageSignedUrl(
    patientProfileId: string,
    recordId: string,
    pageId: string,
  ): Promise<RecordResult<{ signedUrl: string; expiresInSeconds: number; mimeType: string }>> {
    const page = await this.prisma.healthRecordPage.findFirst({
      where: { id: pageId, recordId, patientProfileId, record: { deletedAt: null } },
      include: { document: true },
    });
    if (!page) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Page not found' };
    try {
      // A part of a split PDF: never the whole upload, only a file of this part's own pages.
      if (page.document.mimeType === 'application/pdf' && page.pdfPageFrom && page.pdfPageTo) {
        const key = partStorageKey(patientProfileId, page.document.id, page.pdfPageFrom, page.pdfPageTo);
        if (!(await this.storage.checkObjectExists(key, patientProfileId)).exists) {
          const whole = await this.storage.getObjectBuffer(page.document.storageKey, patientProfileId);
          const part = await buildPartOriginal(this.renderer, whole, page.pdfPageFrom, page.pdfPageTo);
          await this.storage.putObject(key, patientProfileId, part, 'application/pdf');
        }
        const url = await this.storage.getDownloadSignedUrl(key, patientProfileId, 'application/pdf');
        return { ok: true, value: { signedUrl: url, expiresInSeconds: SIGNED_URL_SECONDS, mimeType: 'application/pdf' } };
      }
      const signedUrl = await this.storage.getDownloadSignedUrl(page.document.storageKey, patientProfileId, page.document.mimeType);
      return { ok: true, value: { signedUrl, expiresInSeconds: SIGNED_URL_SECONDS, mimeType: page.document.mimeType } };
    } catch (err) {
      if (err instanceof RenderUnavailableError) return { ok: false, status: 503, code: 'RENDER_UNAVAILABLE', message: 'This file could not be prepared right now' };
      if (err instanceof Error && /not found/i.test(err.message)) {
        return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Page not found' };
      }
      throw err;
    }
  }
}
