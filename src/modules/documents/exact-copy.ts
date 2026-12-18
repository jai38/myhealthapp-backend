import type { PrismaClient } from '@prisma/client';
import { recordInclude, summarize } from '../records/records.js';
import type { DocumentType } from '../ai-extraction/document-types.js';

/**
 * S-RX-02 section 7: "You already saved this". The record the person already saved that holds a page with the
 * same bytes (the same server-computed SHA-256) as a page they just uploaded. Information only: nothing is blocked.
 */
export interface DuplicateOf {
  recordId: string;
  title: string;
  documentType: DocumentType | null;
  documentDate: string | null;
  savedAt: string;
  pageCount: number;
}

export interface ExactCopyFinder {
  find(patientProfileId: string, document: { id: string; sha256Checksum: string }): Promise<DuplicateOf | null>;
}

export class PrismaExactCopyFinder implements ExactCopyFinder {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Only the person's own records count (the profile comes from the token, never the client), and only saved,
   * not deleted ones. Another patient's identical file is never looked at. A restricted (genetic) record is
   * named as the records list names it: "Restricted record", with no date (CLR-08).
   */
  async find(patientProfileId: string, document: { id: string; sha256Checksum: string }): Promise<DuplicateOf | null> {
    const row = await this.prisma.healthRecord.findFirst({
      where: {
        patientProfileId,
        deletedAt: null,
        savedAt: { not: null },
        pages: { some: { patientProfileId, documentId: { not: document.id }, document: { patientProfileId, kind: 'UPLOAD', sha256Checksum: document.sha256Checksum } } },
      },
      orderBy: [{ savedAt: 'desc' }, { id: 'desc' }],
      include: recordInclude,
    });
    if (!row || !row.savedAt) return null;
    const s = summarize(row);
    return {
      recordId: row.id,
      title: row.isRestricted ? 'Restricted record' : s.title,
      documentType: s.documentType,
      documentDate: row.isRestricted ? null : s.documentDate,
      savedAt: row.savedAt.toISOString(),
      pageCount: s.pageCount,
    };
  }
}
