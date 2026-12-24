import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';

export type DocumentStatus =
  | 'UPLOADED'
  | 'EXTRACTING'
  | 'READY_FOR_REVIEW'
  | 'CONFIRMED'
  | 'FAILED';

/** UPLOAD: a file the patient uploaded. REPORT: a PDF the server generated. */
export type DocumentKind = 'UPLOAD' | 'REPORT';

export interface DocumentRecord {
  id: string;
  patientProfileId: string;
  storageKey: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Checksum: string;
  status: DocumentStatus;
  /** Defaults to UPLOAD when not given on create. */
  kind?: DocumentKind;
  pageCount?: number;
  imageWidth?: number;
  imageHeight?: number;
  uploadedAt: Date;
  updatedAt: Date;
}

export interface DocumentRepository {
  create(data: Omit<DocumentRecord, 'id' | 'uploadedAt' | 'updatedAt'> & { id?: string }): Promise<DocumentRecord>;
  findById(id: string): Promise<DocumentRecord | null>;
  findByStorageKey(storageKey: string): Promise<DocumentRecord | null>;
  updateStatus(id: string, status: DocumentStatus): Promise<DocumentRecord>;
  listByPatient(patientProfileId: string): Promise<DocumentRecord[]>;
  delete(id: string): Promise<void>;
  /** True when the document is a page of a soft-deleted health record: its bytes are no longer served. */
  isPageOfDeletedRecord(id: string): Promise<boolean>;
  /** True when the document was split into parts and one of them is restricted: the whole file is then never served. */
  holdsRestrictedPart(id: string): Promise<boolean>;
}

export class PrismaDocumentRepository implements DocumentRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async create(data: Omit<DocumentRecord, 'id' | 'uploadedAt' | 'updatedAt'> & { id?: string }): Promise<DocumentRecord> {
    const doc = await this.prisma.document.create({
      data: {
        id: data.id || crypto.randomUUID(),
        patientProfileId: data.patientProfileId,
        storageKey: data.storageKey,
        originalFilename: data.originalFilename,
        mimeType: data.mimeType,
        fileSizeBytes: data.fileSizeBytes,
        sha256Checksum: data.sha256Checksum,
        status: data.status,
        kind: data.kind ?? 'UPLOAD',
        pageCount: data.pageCount,
        imageWidth: data.imageWidth,
        imageHeight: data.imageHeight,
      },
    });

    return {
      ...doc,
      pageCount: doc.pageCount ?? undefined,
      imageWidth: doc.imageWidth ?? undefined,
      imageHeight: doc.imageHeight ?? undefined,
    };
  }

  async findById(id: string): Promise<DocumentRecord | null> {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) return null;
    return {
      ...doc,
      pageCount: doc.pageCount ?? undefined,
      imageWidth: doc.imageWidth ?? undefined,
      imageHeight: doc.imageHeight ?? undefined,
    };
  }

  async findByStorageKey(storageKey: string): Promise<DocumentRecord | null> {
    const doc = await this.prisma.document.findUnique({ where: { storageKey } });
    if (!doc) return null;
    return {
      ...doc,
      pageCount: doc.pageCount ?? undefined,
      imageWidth: doc.imageWidth ?? undefined,
      imageHeight: doc.imageHeight ?? undefined,
    };
  }

  async updateStatus(id: string, status: DocumentStatus): Promise<DocumentRecord> {
    const doc = await this.prisma.document.update({
      where: { id },
      data: { status },
    });
    return {
      ...doc,
      pageCount: doc.pageCount ?? undefined,
      imageWidth: doc.imageWidth ?? undefined,
      imageHeight: doc.imageHeight ?? undefined,
    };
  }

  async listByPatient(patientProfileId: string): Promise<DocumentRecord[]> {
    const docs = await this.prisma.document.findMany({
      where: { patientProfileId },
      orderBy: { uploadedAt: 'desc' },
    });
    return docs.map((doc) => ({
      ...doc,
      pageCount: doc.pageCount ?? undefined,
      imageWidth: doc.imageWidth ?? undefined,
      imageHeight: doc.imageHeight ?? undefined,
    }));
  }

  async delete(id: string): Promise<void> {
    await this.prisma.document.delete({ where: { id } });
  }

  async isPageOfDeletedRecord(id: string): Promise<boolean> {
    const page = await this.prisma.healthRecordPage.findFirst({
      where: { documentId: id, record: { deletedAt: { not: null } } },
      select: { id: true },
    });
    return page !== null;
  }

  async holdsRestrictedPart(id: string): Promise<boolean> {
    const page = await this.prisma.healthRecordPage.findFirst({
      where: { documentId: id, isSplitCopy: true, record: { isRestricted: true } },
      select: { id: true },
    });
    return page !== null;
  }
}
