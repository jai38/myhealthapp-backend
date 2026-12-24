import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { getPrismaClient, runTransaction } from '../persistence/database.js';

export type UploadIntentStatus = 'PENDING' | 'VERIFYING' | 'VERIFIED' | 'REJECTED';

export interface UploadIntentRecord {
  id: string;
  patientProfileId: string;
  storageKey: string;
  originalFilename: string;
  mimeType: string;
  declaredSizeBytes: number;
  expiresAt: Date;
  consumed: boolean;
  status: UploadIntentStatus;
  rejectionReason?: string;
  verifyingStartedAt?: Date;
  createdAt: Date;
  updatedAt?: Date;
}

export interface CreateUploadIntentInput {
  patientProfileId: string;
  storageKey: string;
  originalFilename?: string;
  mimeType: string;
  declaredSizeBytes: number;
  expiresAt: Date;
}

export interface AcquireLockResult {
  success: boolean;
  intent?: UploadIntentRecord;
  reason?: string;
  retryable?: boolean;
  /** Set when another confirm of this upload already has it: finished, or still being checked. */
  claimed?: 'VERIFIED' | 'IN_PROGRESS';
}

/** Another confirm of the same upload finished or is running (T14-07): the caller returns the stored document. */
export class UploadAlreadyClaimedError extends Error {
  constructor(message: string, readonly state: 'VERIFIED' | 'IN_PROGRESS') {
    super(message);
    this.name = 'UploadAlreadyClaimedError';
  }
}

export interface UploadIntentRepository {
  createIntent(input: CreateUploadIntentInput): Promise<UploadIntentRecord>;
  getIntent(storageKey: string): Promise<UploadIntentRecord | null>;
  acquireVerificationLock(storageKey: string, patientProfileId: string, leaseTimeoutMs?: number): Promise<AcquireLockResult>;
  releaseVerificationLock(storageKey: string, patientProfileId: string): Promise<void>;
  markVerified(storageKey: string, patientProfileId: string): Promise<UploadIntentRecord>;
  markRejected(storageKey: string, patientProfileId: string, reason: string): Promise<UploadIntentRecord>;
  consumeIntent(storageKey: string, patientProfileId: string): Promise<UploadIntentRecord | null>;
}

export class PrismaUploadIntentRepository implements UploadIntentRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async createIntent(input: CreateUploadIntentInput): Promise<UploadIntentRecord> {
    const record = await this.prisma.uploadIntent.create({
      data: {
        id: crypto.randomUUID(),
        patientProfileId: input.patientProfileId,
        storageKey: input.storageKey,
        originalFilename: input.originalFilename || `upload-${input.storageKey.split('/').pop()}`,
        mimeType: input.mimeType,
        expectedSizeBytes: input.declaredSizeBytes,
        expiresAt: input.expiresAt,
        consumed: false,
        status: 'PENDING',
      },
    });

    return {
      id: record.id,
      patientProfileId: record.patientProfileId,
      storageKey: record.storageKey,
      originalFilename: record.originalFilename,
      mimeType: record.mimeType,
      declaredSizeBytes: record.expectedSizeBytes,
      expiresAt: record.expiresAt,
      consumed: record.consumed,
      status: (record.status as UploadIntentStatus) || 'PENDING',
      rejectionReason: record.rejectionReason ?? undefined,
      verifyingStartedAt: record.verifyingStartedAt ?? undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt ?? undefined,
    };
  }

  async getIntent(storageKey: string): Promise<UploadIntentRecord | null> {
    const record = await this.prisma.uploadIntent.findUnique({
      where: { storageKey },
    });
    if (!record) return null;
    return {
      id: record.id,
      patientProfileId: record.patientProfileId,
      storageKey: record.storageKey,
      originalFilename: record.originalFilename,
      mimeType: record.mimeType,
      declaredSizeBytes: record.expectedSizeBytes,
      expiresAt: record.expiresAt,
      consumed: record.consumed,
      status: (record.status as UploadIntentStatus) || 'PENDING',
      rejectionReason: record.rejectionReason ?? undefined,
      verifyingStartedAt: record.verifyingStartedAt ?? undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt ?? undefined,
    };
  }

  async acquireVerificationLock(
    storageKey: string,
    patientProfileId: string,
    leaseTimeoutMs = 30000
  ): Promise<AcquireLockResult> {
    const now = new Date();
    const leaseCutoff = new Date(now.getTime() - leaseTimeoutMs);

    return runTransaction(this.prisma, async (tx) => {
      const existing = await tx.uploadIntent.findUnique({
        where: { storageKey },
      });

      if (!existing) {
        return { success: false, reason: 'Upload intent not found. Please initialize a new upload.', retryable: false };
      }

      if (existing.patientProfileId !== patientProfileId) {
        return { success: false, reason: 'Forbidden: Upload intent does not belong to the authenticated patient', retryable: false };
      }

      if (existing.status === 'VERIFIED') {
        return { success: false, reason: 'Upload intent has already been consumed. Duplicate confirmation rejected.', retryable: false, claimed: 'VERIFIED' };
      }

      if (existing.status === 'REJECTED') {
        return { success: false, reason: `Upload intent was rejected: ${existing.rejectionReason || 'Invalid upload'}`, retryable: false };
      }

      if (now > existing.expiresAt) {
        return { success: false, reason: 'Upload ticket has expired (exceeded 15-minute window)', retryable: false };
      }

      if (existing.status === 'VERIFYING' && existing.verifyingStartedAt && existing.verifyingStartedAt > leaseCutoff) {
        return { success: false, reason: 'Upload verification is currently in progress. Please wait.', retryable: true, claimed: 'IN_PROGRESS' };
      }

      // Atomically transition to VERIFYING
      const updateResult = await tx.uploadIntent.updateMany({
        where: {
          id: existing.id,
          OR: [
            { status: 'PENDING' },
            {
              status: 'VERIFYING',
              OR: [
                { verifyingStartedAt: null },
                { verifyingStartedAt: { lte: leaseCutoff } },
              ],
            },
          ],
        },
        data: {
          status: 'VERIFYING',
          verifyingStartedAt: now,
          updatedAt: now,
        },
      });

      if (updateResult.count === 0) {
        return { success: false, reason: 'Upload verification is currently in progress. Please wait.', retryable: true, claimed: 'IN_PROGRESS' };
      }

      const updated = await tx.uploadIntent.findUniqueOrThrow({ where: { id: existing.id } });
      return {
        success: true,
        intent: {
          id: updated.id,
          patientProfileId: updated.patientProfileId,
          storageKey: updated.storageKey,
          originalFilename: updated.originalFilename,
          mimeType: updated.mimeType,
          declaredSizeBytes: updated.expectedSizeBytes,
          expiresAt: updated.expiresAt,
          consumed: updated.consumed,
          status: (updated.status as UploadIntentStatus) || 'VERIFYING',
          rejectionReason: updated.rejectionReason ?? undefined,
          verifyingStartedAt: updated.verifyingStartedAt ?? undefined,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      };
    });
  }

  async releaseVerificationLock(storageKey: string, patientProfileId: string): Promise<void> {
    const now = new Date();
    await this.prisma.uploadIntent.updateMany({
      where: {
        storageKey,
        patientProfileId,
        status: 'VERIFYING',
      },
      data: {
        status: 'PENDING',
        verifyingStartedAt: null,
        updatedAt: now,
      },
    });
  }

  async markVerified(storageKey: string, patientProfileId: string): Promise<UploadIntentRecord> {
    const now = new Date();
    const updateResult = await this.prisma.uploadIntent.updateMany({
      where: { storageKey, patientProfileId },
      data: {
        status: 'VERIFIED',
        consumed: true,
        verifyingStartedAt: null,
        updatedAt: now,
      },
    });

    if (updateResult.count === 0) {
      throw new Error('Upload intent not found or patient profile mismatch');
    }

    const updated = await this.prisma.uploadIntent.findUniqueOrThrow({ where: { storageKey } });

    return {
      id: updated.id,
      patientProfileId: updated.patientProfileId,
      storageKey: updated.storageKey,
      originalFilename: updated.originalFilename,
      mimeType: updated.mimeType,
      declaredSizeBytes: updated.expectedSizeBytes,
      expiresAt: updated.expiresAt,
      consumed: updated.consumed,
      status: 'VERIFIED',
      rejectionReason: updated.rejectionReason ?? undefined,
      verifyingStartedAt: undefined,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async markRejected(storageKey: string, patientProfileId: string, reason: string): Promise<UploadIntentRecord> {
    const now = new Date();
    const updateResult = await this.prisma.uploadIntent.updateMany({
      where: { storageKey, patientProfileId },
      data: {
        status: 'REJECTED',
        consumed: false,
        rejectionReason: reason,
        verifyingStartedAt: null,
        updatedAt: now,
      },
    });

    if (updateResult.count === 0) {
      throw new Error('Upload intent not found or patient profile mismatch');
    }

    const updated = await this.prisma.uploadIntent.findUniqueOrThrow({ where: { storageKey } });

    return {
      id: updated.id,
      patientProfileId: updated.patientProfileId,
      storageKey: updated.storageKey,
      originalFilename: updated.originalFilename,
      mimeType: updated.mimeType,
      declaredSizeBytes: updated.expectedSizeBytes,
      expiresAt: updated.expiresAt,
      consumed: updated.consumed,
      status: 'REJECTED',
      rejectionReason: reason,
      verifyingStartedAt: undefined,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async consumeIntent(storageKey: string, patientProfileId: string): Promise<UploadIntentRecord | null> {
    const lock = await this.acquireVerificationLock(storageKey, patientProfileId);
    if (!lock.success || !lock.intent) {
      return null;
    }
    return this.markVerified(storageKey, patientProfileId);
  }
}
