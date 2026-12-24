import crypto from 'crypto';
import {
  StorageProvider,
  UploadIntentResponse,
  StorageObjectMetadata,
} from '../storage/storage-provider.js';
import {
  DocumentRepository,
  DocumentRecord,
  DocumentStatus,
} from './document-repository.js';
import { Gate } from './confirm-gate.js';
import { UploadAlreadyClaimedError } from './upload-intent-repository.js';
import { StorageKeyError, validateStorageKey } from '../storage/storage-keys.js';
import { ServiceBusyError } from '../../middleware/busy.js';
import type { DuplicateOf, ExactCopyFinder } from './exact-copy.js';

export { DocumentRecord, DocumentStatus };

export class DocumentService {
  private readonly confirms = new Gate();

  constructor(
    private readonly storageProvider: StorageProvider,
    private readonly docRepository: DocumentRepository,
    private readonly exactCopies?: ExactCopyFinder,
    /** How long a repeated confirm waits for the one that is still running (T14-07). */
    private readonly confirmWaitMs = 10_000,
  ) {}

  /** The patient's own saved record that already holds these exact bytes, if any (S-RX-02 section 7). Never blocks. */
  async findExactCopy(patientProfileId: string, doc: DocumentRecord): Promise<DuplicateOf | null> {
    if (!this.exactCopies || doc.kind === 'REPORT') return null;
    return this.exactCopies.find(patientProfileId, doc);
  }

  /**
   * Initializes a private pre-signed upload intent.
   * Derives storageKey safely server-side: documents/<patientProfileId>/<uuid>
   */
  async initializeUpload(
    patientProfileId: string,
    filename: string,
    mimeType: string,
    fileSizeBytes: number
  ): Promise<UploadIntentResponse> {
    return this.storageProvider.createUploadIntent({
      patientProfileId,
      filename,
      mimeType,
      fileSizeBytes,
    });
  }

  /**
   * The document an earlier confirm of this key stored, or null when there is none yet. A repeat that claims a
   * different type or checksum is not the same upload and is refused; a page of a deleted record stays hidden.
   */
  private async storedUpload(
    patientProfileId: string,
    storageKey: string,
    claimedMimeType?: string,
    clientChecksum?: string
  ): Promise<DocumentRecord | null> {
    const doc = await this.docRepository.findByStorageKey(storageKey);
    if (!doc || doc.patientProfileId !== patientProfileId || doc.kind === 'REPORT') return null;
    if (await this.docRepository.isPageOfDeletedRecord(doc.id)) throw new StorageKeyError('Upload not found');
    if (claimedMimeType && claimedMimeType !== doc.mimeType) {
      throw new Error('File type mismatch: the claimed MIME type is not the stored one');
    }
    if (clientChecksum && clientChecksum.toLowerCase() !== doc.sha256Checksum.toLowerCase()) {
      throw new Error('Integrity check failed: Client checksum does not match server-calculated SHA-256');
    }
    return doc;
  }

  /**
   * Confirms upload after client completes transmission to the pre-signed storage URL.
   * Retrieves the actual uploaded object server-side.
   * Performs magic bytes, parser-based validation, and SHA-256 verification.
   * Fails closed if object does not exist or is empty.
   * Persists an immutable DocumentRecord in the database.
   *
   * Idempotent (T14-07): a repeat by the same patient returns the stored document. The database decides the
   * race: one confirm takes the intent (conditional update), and documents.storage_key is unique.
   */
  async confirmUpload(
    patientProfileId: string,
    storageKey: string,
    claimedMimeType: string,
    clientChecksum?: string
  ): Promise<DocumentRecord> {
    validateStorageKey(storageKey, patientProfileId);
    const deadline = Date.now() + this.confirmWaitMs;
    let metadata: StorageObjectMetadata;

    // 1. Retrieve, parse, and verify actual object from private storage (a few at a time per task, T7-01)
    for (;;) {
      const stored = await this.storedUpload(patientProfileId, storageKey, claimedMimeType, clientChecksum);
      if (stored) return stored;
      try {
        metadata = await this.confirms.run(() =>
          this.storageProvider.verifyAndFinalizeUpload(storageKey, patientProfileId, claimedMimeType, clientChecksum)
        );
        break;
      } catch (err) {
        if (!(err instanceof UploadAlreadyClaimedError)) throw err;
        if (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        const late = await this.storedUpload(patientProfileId, storageKey, claimedMimeType, clientChecksum);
        if (late) return late;
        if (err.state === 'IN_PROGRESS') throw new ServiceBusyError('This upload is still being checked');
        // Verified, but its document is gone: there is nothing to return.
        throw new StorageKeyError('Upload not found');
      }
    }

    // 2. Persist in authoritative database repository
    try {
      const record = await this.docRepository.create({
        patientProfileId,
        storageKey: metadata.storageKey,
        originalFilename: metadata.originalFilename,
        mimeType: metadata.mimeType,
        fileSizeBytes: metadata.fileSizeBytes,
        sha256Checksum: metadata.sha256Checksum,
        status: 'UPLOADED',
        pageCount: metadata.validationDetails?.pageCount,
        imageWidth: metadata.validationDetails?.imageDimensions?.width,
        imageHeight: metadata.validationDetails?.imageDimensions?.height,
      });

      return record;
    } catch (createErr) {
      // If a concurrent request created the document in the database, return it
      const concurrent = await this.docRepository.findByStorageKey(storageKey);
      if (concurrent) {
        return concurrent;
      }
      throw createErr;
    }
  }

  /**
   * Saves a server-generated document (such as a medical PDF export report)
   * into private storage and records it in the document repository.
   */
  async saveGeneratedDocument(
    patientProfileId: string,
    filename: string,
    mimeType: string,
    buffer: Buffer,
    pageCount?: number
  ): Promise<DocumentRecord> {
    const storageKey = `documents/${patientProfileId}/${crypto.randomUUID()}`;
    await this.storageProvider.putObject(storageKey, patientProfileId, buffer, mimeType);
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    return this.docRepository.create({
      patientProfileId,
      storageKey,
      originalFilename: filename,
      mimeType,
      fileSizeBytes: buffer.length,
      sha256Checksum: checksum,
      status: 'CONFIRMED',
      kind: 'REPORT',
      pageCount: pageCount !== undefined ? pageCount : undefined,
    });
  }

  /**
   * Retrieves a document record with strict patient ownership check.
   * Throws Error if not found or unauthorized (safe 404 behavior).
   */
  async getDocument(patientProfileId: string, documentId: string): Promise<DocumentRecord> {
    const doc = await this.docRepository.findById(documentId);
    if (!doc || doc.patientProfileId !== patientProfileId) {
      throw new Error('Document not found');
    }
    // A page of a deleted health record is hidden everywhere, though its file is kept (Phase 4 D3).
    if (await this.docRepository.isPageOfDeletedRecord(documentId)) {
      throw new Error('Document not found');
    }
    return doc;
  }

  /**
   * Generates a short-lived preview URL (15-min TTL) for the document with ownership verification.
   */
  async getSignedPreviewUrl(patientProfileId: string, documentId: string): Promise<string> {
    const doc = await this.getDocument(patientProfileId, documentId);
    // The whole upload of a split PDF is nobody's original once one part is restricted: each part serves its own pages.
    if (await this.docRepository.holdsRestrictedPart(documentId)) {
      throw new Error('Document not found');
    }
    return this.storageProvider.getDownloadSignedUrl(doc.storageKey, patientProfileId, doc.mimeType);
  }

  /**
   * Retrieves raw document buffer for backend processing (e.g. AI extraction).
   */
  async getDocumentBuffer(patientProfileId: string, documentId: string): Promise<{ buffer: Buffer; doc: DocumentRecord }> {
    const doc = await this.getDocument(patientProfileId, documentId);
    const buffer = await this.storageProvider.getObjectBuffer(doc.storageKey, patientProfileId);
    return { buffer, doc };
  }

  /**
   * Updates document status during pipeline lifecycle.
   */
  async updateStatus(patientProfileId: string, documentId: string, status: DocumentStatus): Promise<DocumentRecord> {
    await this.getDocument(patientProfileId, documentId);
    return this.docRepository.updateStatus(documentId, status);
  }

  /**
   * Lists all documents belonging to the authenticated patient.
   */
  async listDocuments(patientProfileId: string): Promise<DocumentRecord[]> {
    return this.docRepository.listByPatient(patientProfileId);
  }

  /**
   * Hard-deletes every document belonging to the patient profile AND purges all
   * associated S3 objects under "documents/<profileId>/". Used by G1 account deletion.
   * Does not touch other tenants' data (defense-in-depth through storage key validation).
   */
  async purgeByPatientProfile(patientProfileId: string): Promise<number> {
    const docs = await this.docRepository.listByPatient(patientProfileId);

    // Always purge the whole prefix, not just keys that have a document row: abandoned or
    // rejected upload-intent objects live under the same prefix and are patient data too.
    await this.storageProvider.deleteByPrefix(`documents/${patientProfileId}/`, patientProfileId);

    await Promise.all(
      docs.map((doc) => this.docRepository.delete(doc.id))
    );

    return docs.length;
  }

  /**
   * Hard-deletes a document and deletes the underlying object in storage.
   */
  /** EG-02: deletes one stored object of the patient (the retention sweep). The provider refuses any key that isn't documents/<this patient>/<uuid>. */
  async deleteStoredObject(patientProfileId: string, storageKey: string): Promise<void> {
    await this.storageProvider.deleteObject(storageKey, patientProfileId);
  }

  async deleteDocument(patientProfileId: string, documentId: string): Promise<void> {
    const doc = await this.getDocument(patientProfileId, documentId);
    await this.storageProvider.deleteObject(doc.storageKey, patientProfileId);
    await this.docRepository.delete(documentId);
  }
}
