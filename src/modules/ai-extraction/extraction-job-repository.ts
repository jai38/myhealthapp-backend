import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';

export type JobStatus = 'QUEUED' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

export interface ExtractionJobRecord {
  id: string;
  patientProfileId: string;
  documentId: string;
  idempotencyKey: string;
  status: JobStatus;
  retryCount: number;
  maxRetries: number;
  providerName: string;
  extractedPayload?: any;
  errorMessage?: string;
  startedAt?: Date;
  completedAt?: Date;
  confirmedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExtractionJobRepository {
  create(data: Omit<ExtractionJobRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<ExtractionJobRecord>;
  findById(id: string): Promise<ExtractionJobRecord | null>;
  findByPatientAndIdempotencyKey(patientProfileId: string, idempotencyKey: string): Promise<ExtractionJobRecord | null>;
  claimJobForProcessing(id: string): Promise<ExtractionJobRecord | null>;
  completeProcessing(
    id: string,
    extractedPayload: any,
    status: 'SUCCEEDED' | 'FAILED',
    errorMessage?: string
  ): Promise<ExtractionJobRecord | null>;
  cancelJob(id: string, patientProfileId: string): Promise<ExtractionJobRecord>;
  recordRetry(id: string, errorMessage: string, maxRetries: number): Promise<ExtractionJobRecord>;
  recoverStaleProcessingJobs(staleThresholdMs: number): Promise<ExtractionJobRecord[]>;
}

export class PrismaExtractionJobRepository implements ExtractionJobRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async create(data: Omit<ExtractionJobRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<ExtractionJobRecord> {
    const job = await this.prisma.extractionJob.create({
      data: {
        id: data.id || crypto.randomUUID(),
        patientProfileId: data.patientProfileId,
        documentId: data.documentId,
        idempotencyKey: data.idempotencyKey,
        status: data.status,
        retryCount: data.retryCount,
        maxRetries: data.maxRetries,
        providerName: data.providerName,
        extractedPayload: data.extractedPayload,
        errorMessage: data.errorMessage,
        startedAt: data.startedAt,
        completedAt: data.completedAt,
        confirmedAt: data.confirmedAt,
      },
    });

    return {
      ...job,
      startedAt: job.startedAt ?? undefined,
      completedAt: job.completedAt ?? undefined,
      confirmedAt: job.confirmedAt ?? undefined,
      errorMessage: job.errorMessage ?? undefined,
      extractedPayload: job.extractedPayload ?? undefined,
    };
  }

  async findById(id: string): Promise<ExtractionJobRecord | null> {
    const job = await this.prisma.extractionJob.findUnique({ where: { id } });
    if (!job) return null;
    return {
      ...job,
      startedAt: job.startedAt ?? undefined,
      completedAt: job.completedAt ?? undefined,
      confirmedAt: job.confirmedAt ?? undefined,
      errorMessage: job.errorMessage ?? undefined,
      extractedPayload: job.extractedPayload ?? undefined,
    };
  }

  async findByPatientAndIdempotencyKey(patientProfileId: string, idempotencyKey: string): Promise<ExtractionJobRecord | null> {
    const job = await this.prisma.extractionJob.findUnique({
      where: {
        patientProfileId_idempotencyKey: {
          patientProfileId,
          idempotencyKey,
        },
      },
    });
    if (!job) return null;
    return {
      ...job,
      startedAt: job.startedAt ?? undefined,
      completedAt: job.completedAt ?? undefined,
      confirmedAt: job.confirmedAt ?? undefined,
      errorMessage: job.errorMessage ?? undefined,
      extractedPayload: job.extractedPayload ?? undefined,
    };
  }

  /**
   * Concurrency-safe atomic job claim.
   * Only transitions if status is currently QUEUED.
   */
  async claimJobForProcessing(id: string): Promise<ExtractionJobRecord | null> {
    const now = new Date();
    // Prisma atomic updateMany with condition ensures concurrency safety
    const updated = await this.prisma.extractionJob.updateMany({
      where: {
        id,
        status: 'QUEUED',
      },
      data: {
        status: 'PROCESSING',
        startedAt: now,
      },
    });

    if (updated.count === 0) {
      return null; // Already claimed or not queued
    }

    return this.findById(id);
  }

  /**
   * Concurrency-safe status completion.
   * Only updates if status is currently PROCESSING.
   * Prevents late provider response from overwriting a CANCELLED job.
   */
  async completeProcessing(
    id: string,
    extractedPayload: any,
    status: 'SUCCEEDED' | 'FAILED',
    errorMessage?: string
  ): Promise<ExtractionJobRecord | null> {
    const now = new Date();
    const updated = await this.prisma.extractionJob.updateMany({
      where: {
        id,
        status: 'PROCESSING',
      },
      data: {
        status,
        extractedPayload,
        errorMessage,
        completedAt: now,
      },
    });

    if (updated.count === 0) {
      return null; // Job was cancelled or already in terminal state!
    }

    return this.findById(id);
  }

  async cancelJob(id: string, patientProfileId: string): Promise<ExtractionJobRecord> {
    const job = await this.findById(id);
    if (!job || job.patientProfileId !== patientProfileId) {
      throw new Error('Extraction job not found');
    }

    if (job.status === 'SUCCEEDED' || job.confirmedAt) {
      throw new Error('Cannot cancel a completed or confirmed job');
    }

    const updated = await this.prisma.extractionJob.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        completedAt: new Date(),
      },
    });

    return {
      ...updated,
      startedAt: updated.startedAt ?? undefined,
      completedAt: updated.completedAt ?? undefined,
      confirmedAt: updated.confirmedAt ?? undefined,
      errorMessage: updated.errorMessage ?? undefined,
      extractedPayload: updated.extractedPayload ?? undefined,
    };
  }

  async recordRetry(id: string, errorMessage: string, maxRetries: number): Promise<ExtractionJobRecord> {
    const job = await this.findById(id);
    if (!job) throw new Error('Job not found');

    const newRetryCount = job.retryCount + 1;
    const isExhausted = newRetryCount >= maxRetries;
    const newStatus: JobStatus = isExhausted ? 'FAILED' : 'QUEUED';

    const updated = await this.prisma.extractionJob.update({
      where: { id },
      data: {
        retryCount: newRetryCount,
        status: newStatus,
        errorMessage,
        completedAt: isExhausted ? new Date() : undefined,
      },
    });

    return {
      ...updated,
      startedAt: updated.startedAt ?? undefined,
      completedAt: updated.completedAt ?? undefined,
      confirmedAt: updated.confirmedAt ?? undefined,
      errorMessage: updated.errorMessage ?? undefined,
      extractedPayload: updated.extractedPayload ?? undefined,
    };
  }

  async recoverStaleProcessingJobs(staleThresholdMs: number): Promise<ExtractionJobRecord[]> {
    const thresholdDate = new Date(Date.now() - staleThresholdMs);

    // Find stale processing jobs
    const staleJobs = await this.prisma.extractionJob.findMany({
      where: {
        status: 'PROCESSING',
        startedAt: { lt: thresholdDate },
      },
    });

    const recovered: ExtractionJobRecord[] = [];

    for (const job of staleJobs) {
      const newRetryCount = job.retryCount + 1;
      const newStatus = newRetryCount >= job.maxRetries ? 'FAILED' : 'QUEUED';

      const updated = await this.prisma.extractionJob.update({
        where: { id: job.id },
        data: {
          retryCount: newRetryCount,
          status: newStatus,
          errorMessage: 'Worker timeout or unexpected crash during processing',
          completedAt: newStatus === 'FAILED' ? new Date() : undefined,
        },
      });

      recovered.push({
        ...updated,
        startedAt: updated.startedAt ?? undefined,
        completedAt: updated.completedAt ?? undefined,
        confirmedAt: updated.confirmedAt ?? undefined,
        errorMessage: updated.errorMessage ?? undefined,
        extractedPayload: updated.extractedPayload ?? undefined,
      });
    }

    return recovered;
  }
}
