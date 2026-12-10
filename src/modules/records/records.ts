import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { recordAudit } from './audit.js';
import type { StorageProvider } from '../storage/storage-provider.js';

/**
 * Plan v2 Phase 4 T1: health records. A record is one PDF (up to 10 pages) or 1 to 10 images, as ordered
 * pages. Every page is a Document that already went through upload-intent, PUT and confirm-upload, so the
 * magic-byte, size, page, dimension and SHA-256 checks and the key documents/<patient>/<uuid> are unchanged.
 * Nothing is read by AI yet: the status is always NOT_READ and the document date is unknown (D2).
 * Delete hides the record and keeps the stored files (D3). Audit rows hold ids and action codes only, and
 * no title or file name is ever logged.
 */

export const MAX_IMAGE_PAGES = 10;
export const MAX_PDF_PAGES = 10;
export const MAX_TITLE_LENGTH = 100;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png']);
const SIGNED_URL_SECONDS = 900;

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
}

export interface RecordSummary {
  id: string;
  title: string;
  titleIsDefault: boolean;
  status: 'NOT_READ';
  fileType: RecordFileType;
  /** Image pages, or the PDF's page count. */
  pageCount: number;
  /** Always null until a record is read (D2): the upload date is never used as the document date. */
  documentDate: null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordDetail extends RecordSummary {
  pages: RecordPageView[];
}

export type RecordResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; code: string; message: string };

const NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Record not found' } as const;
const UPLOAD_NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Upload not found' } as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Health record · 10 Dec 2026", the date in India time (the app is India-first). */
export function defaultRecordTitle(createdAt: Date): string {
  const ist = new Date(createdAt.getTime() + 330 * 60 * 1000);
  return `Health record · ${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
}

type RecordWithPages = Prisma.HealthRecordGetPayload<{
  include: { pages: { include: { document: true } } };
}>;

const withPages = { pages: { orderBy: { position: 'asc' as const }, include: { document: true } } };

function summarize(row: RecordWithPages): RecordSummary {
  const first = row.pages[0]?.document;
  const isPdf = first?.mimeType === 'application/pdf';
  return {
    id: row.id,
    title: row.title ?? defaultRecordTitle(row.createdAt),
    titleIsDefault: row.title === null,
    status: 'NOT_READ',
    fileType: isPdf ? 'PDF' : 'IMAGES',
    pageCount: isPdf ? (first?.pageCount ?? 1) : row.pages.length,
    documentDate: null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function detail(row: RecordWithPages): RecordDetail {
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
    })),
  };
}

export class RecordService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageProvider,
  ) {}

  /** `documentIds` are confirmed uploads, in page order. */
  async create(userId: string, patientProfileId: string, documentIds: string[]): Promise<RecordResult<RecordDetail>> {
    if (documentIds.length < 1) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Add at least one page' };
    if (new Set(documentIds).size !== documentIds.length) {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'The same upload is listed twice' };
    }
    if (documentIds.length > MAX_IMAGE_PAGES) {
      return { ok: false, status: 400, code: 'TOO_MANY_PAGES', message: `A record holds up to ${MAX_IMAGE_PAGES} pages` };
    }
    try {
      return await runTransaction(this.prisma, async (tx) => {
        // The scoped client and the explicit patient filter both apply: another patient's upload, a
        // missing one and one that was never confirmed all look the same (404, rule 4).
        const docs = await tx.document.findMany({
          where: { id: { in: documentIds }, patientProfileId, kind: 'UPLOAD' },
          include: { recordPage: { select: { id: true } } },
        });
        if (docs.length !== documentIds.length) return UPLOAD_NOT_FOUND;
        if (docs.some((d) => d.recordPage)) {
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
            pages: { create: ordered.map((d, i) => ({ patientProfileId, documentId: d.id, position: i + 1 })) },
          },
          include: withPages,
        });
        await recordAudit(tx, { userId, kind: 'CREATED', resourceId: record.id });
        return { ok: true as const, value: detail(record) };
      });
    } catch (err) {
      // Two requests claiming the same upload: the unique key lets one win.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ok: false, status: 409, code: 'UPLOAD_ALREADY_USED', message: 'An upload is already part of a record' };
      }
      throw err;
    }
  }

  async list(patientProfileId: string): Promise<RecordSummary[]> {
    const rows = await this.prisma.healthRecord.findMany({
      where: { patientProfileId, deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: withPages,
    });
    return rows.map(summarize);
  }

  async get(patientProfileId: string, id: string): Promise<RecordResult<RecordDetail>> {
    const row = await this.prisma.healthRecord.findFirst({ where: { id, patientProfileId, deletedAt: null }, include: withPages });
    return row ? { ok: true, value: detail(row) } : NOT_FOUND;
  }

  async rename(userId: string, patientProfileId: string, id: string, title: string): Promise<RecordResult<RecordDetail>> {
    return runTransaction(this.prisma, async (tx) => {
      const changed = await tx.healthRecord.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { title } });
      if (changed.count !== 1) return NOT_FOUND;
      await recordAudit(tx, { userId, kind: 'RENAMED', resourceId: id });
      const row = await tx.healthRecord.findFirstOrThrow({ where: { id, patientProfileId }, include: withPages });
      return { ok: true as const, value: detail(row) };
    });
  }

  /** Soft delete: hidden at once, stored files kept (D3). */
  async remove(userId: string, patientProfileId: string, id: string, now: Date = new Date()): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const changed = await tx.healthRecord.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { deletedAt: now } });
      if (changed.count !== 1) return false;
      await recordAudit(tx, { userId, kind: 'DELETED', resourceId: id });
      return true;
    });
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
      const signedUrl = await this.storage.getDownloadSignedUrl(page.document.storageKey, patientProfileId);
      return { ok: true, value: { signedUrl, expiresInSeconds: SIGNED_URL_SECONDS, mimeType: page.document.mimeType } };
    } catch (err) {
      if (err instanceof Error && /not found/i.test(err.message)) {
        return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Page not found' };
      }
      throw err;
    }
  }
}
