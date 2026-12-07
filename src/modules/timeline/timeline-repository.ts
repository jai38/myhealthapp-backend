import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';
import type { PrescriptionItemRecord } from '../prescriptions/prescription-repository.js';

export interface TimelineEventRecord {
  id: string;
  patientProfileId: string;
  eventType: string;
  eventDate: string;
  dateIsUncertain?: boolean;
  datePrecision?: string;
  title: string;
  summary: string;
  sourceDocumentId: string;
  sourcePrescriptionId?: string;
  isVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TimelineFilterOptions {
  search?: string;
  year?: number;
  category?: string;
  limit?: number;
  offset?: number;
}

export interface TimelineEventDetailRecord extends TimelineEventRecord {
  sourceDocument?: {
    id: string;
    originalFilename: string;
    mimeType: string;
    fileSizeBytes: number;
    pageCount?: number | null;
    uploadedAt: Date;
  };
  prescription?: {
    id: string;
    prescriptionDate?: string;
    dateIsUncertain: boolean;
    doctorName?: string;
    clinicHospitalName?: string;
    diagnosis?: string;
    reviewStatus?: string;
    confirmedAt?: Date | string | null;
    confirmedByUserId?: string | null;
    items: PrescriptionItemRecord[];
  };
}

export interface TimelineRepository {
  listTimelineEvents(
    patientProfileId: string,
    options?: TimelineFilterOptions
  ): Promise<{ events: TimelineEventDetailRecord[]; totalCount: number }>;
  getTimelineEventById(
    id: string,
    patientProfileId: string
  ): Promise<TimelineEventDetailRecord | null>;
}

export class PrismaTimelineRepository implements TimelineRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async listTimelineEvents(
    patientProfileId: string,
    options?: TimelineFilterOptions
  ): Promise<{ events: TimelineEventDetailRecord[]; totalCount: number }> {
    const where: any = {
      patientProfileId,
      isVerified: true,
    };

    if (options?.category && options.category !== 'ALL') {
      if (options.category === 'PRESCRIPTION') {
        where.eventType = { in: ['PRESCRIPTION', 'PRESCRIPTION_RECORDED'] };
      } else {
        where.eventType = options.category;
      }
    }

    if (options?.year) {
      const startOfYear = new Date(Date.UTC(options.year, 0, 1));
      const endOfYear = new Date(Date.UTC(options.year + 1, 0, 1));
      where.eventDate = {
        gte: startOfYear,
        lt: endOfYear,
      };
    }

    if (options?.search && options.search.trim()) {
      const q = options.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { summary: { contains: q, mode: 'insensitive' } },
        {
          sourcePrescription: {
            OR: [
              { doctorName: { contains: q, mode: 'insensitive' } },
              { clinicHospitalName: { contains: q, mode: 'insensitive' } },
              { diagnosis: { contains: q, mode: 'insensitive' } },
              {
                items: {
                  some: {
                    OR: [
                      { nameAsWritten: { contains: q, mode: 'insensitive' } },
                      { normalizedMedicineName: { contains: q, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          },
        },
      ];
    }

    const totalCount = await this.prisma.timelineEvent.count({ where });

    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 50);
    const offset = Math.max(options?.offset ?? 0, 0);

    const rows = await this.prisma.timelineEvent.findMany({
      where,
      include: {
        sourceDocument: true,
        sourcePrescription: {
          include: {
            items: true,
          },
        },
      },
      orderBy: [{ eventDate: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      skip: offset,
    });

    const events: TimelineEventDetailRecord[] = rows.map((ev) => ({
      id: ev.id,
      patientProfileId: ev.patientProfileId,
      eventType: ev.eventType,
      eventDate: ev.eventDate.toISOString().split('T')[0] as string,
      dateIsUncertain: ev.dateIsUncertain,
      datePrecision: ev.datePrecision,
      title: ev.title,
      summary: ev.summary,
      sourceDocumentId: ev.sourceDocumentId,
      sourcePrescriptionId: ev.sourcePrescriptionId ?? undefined,
      isVerified: ev.isVerified,
      createdAt: ev.createdAt,
      updatedAt: ev.updatedAt,
      sourceDocument: ev.sourceDocument
        ? {
            id: ev.sourceDocument.id,
            originalFilename: ev.sourceDocument.originalFilename,
            mimeType: ev.sourceDocument.mimeType,
            fileSizeBytes: ev.sourceDocument.fileSizeBytes,
            pageCount: ev.sourceDocument.pageCount,
            uploadedAt: ev.sourceDocument.uploadedAt,
          }
        : undefined,
      prescription: ev.sourcePrescription
        ? {
            id: ev.sourcePrescription.id,
            prescriptionDate: ev.sourcePrescription.prescriptionDate
              ? ev.sourcePrescription.prescriptionDate.toISOString().split('T')[0]
              : undefined,
            dateIsUncertain: ev.sourcePrescription.dateIsUncertain,
            doctorName: ev.sourcePrescription.doctorName ?? undefined,
            clinicHospitalName: ev.sourcePrescription.clinicHospitalName ?? undefined,
            diagnosis: ev.sourcePrescription.diagnosis ?? undefined,
            confirmedAt: ev.sourcePrescription.confirmedAt,
            items: ev.sourcePrescription.items.map((it) => ({
              id: it.id,
              prescriptionId: it.prescriptionId,
              nameAsWritten: it.nameAsWritten,
              normalizedMedicineName: it.normalizedMedicineName ?? undefined,
              strength: it.strength ?? undefined,
              dosageForm: it.dosageForm,
              frequencyText: it.frequencyText ?? undefined,
              durationText: it.durationText ?? undefined,
              route: it.route,
              instructions: it.instructions ?? undefined,
              isActiveMedication: it.isActiveMedication,
              sourceDocumentId: it.sourceDocumentId,
              createdAt: it.createdAt,
              updatedAt: it.updatedAt,
            })),
          }
        : undefined,
    }));

    return { events, totalCount };
  }

  async getTimelineEventById(
    id: string,
    patientProfileId: string
  ): Promise<TimelineEventDetailRecord | null> {
    const ev = await this.prisma.timelineEvent.findFirst({
      where: { id, patientProfileId },
      include: {
        sourceDocument: true,
        sourcePrescription: {
          include: {
            items: true,
          },
        },
      },
    });

    if (!ev) return null;

    return {
      id: ev.id,
      patientProfileId: ev.patientProfileId,
      eventType: ev.eventType,
      eventDate: ev.eventDate.toISOString().split('T')[0] as string,
      dateIsUncertain: ev.dateIsUncertain,
      datePrecision: ev.datePrecision,
      title: ev.title,
      summary: ev.summary,
      sourceDocumentId: ev.sourceDocumentId,
      sourcePrescriptionId: ev.sourcePrescriptionId ?? undefined,
      isVerified: ev.isVerified,
      createdAt: ev.createdAt,
      updatedAt: ev.updatedAt,
      sourceDocument: ev.sourceDocument
        ? {
            id: ev.sourceDocument.id,
            originalFilename: ev.sourceDocument.originalFilename,
            mimeType: ev.sourceDocument.mimeType,
            fileSizeBytes: ev.sourceDocument.fileSizeBytes,
            pageCount: ev.sourceDocument.pageCount,
            uploadedAt: ev.sourceDocument.uploadedAt,
          }
        : undefined,
      prescription: ev.sourcePrescription
        ? {
            id: ev.sourcePrescription.id,
            prescriptionDate: ev.sourcePrescription.prescriptionDate
              ? ev.sourcePrescription.prescriptionDate.toISOString().split('T')[0]
              : undefined,
            dateIsUncertain: ev.sourcePrescription.dateIsUncertain,
            doctorName: ev.sourcePrescription.doctorName ?? undefined,
            clinicHospitalName: ev.sourcePrescription.clinicHospitalName ?? undefined,
            diagnosis: ev.sourcePrescription.diagnosis ?? undefined,
            reviewStatus: ev.sourcePrescription.reviewStatus,
            confirmedAt: ev.sourcePrescription.confirmedAt,
            confirmedByUserId: ev.sourcePrescription.confirmedByUserId ?? undefined,
            items: ev.sourcePrescription.items.map((it) => ({
              id: it.id,
              prescriptionId: it.prescriptionId,
              nameAsWritten: it.nameAsWritten,
              normalizedMedicineName: it.normalizedMedicineName ?? undefined,
              strength: it.strength ?? undefined,
              dosageForm: it.dosageForm,
              frequencyText: it.frequencyText ?? undefined,
              durationText: it.durationText ?? undefined,
              route: it.route,
              instructions: it.instructions ?? undefined,
              isActiveMedication: it.isActiveMedication,
              sourceDocumentId: it.sourceDocumentId,
              createdAt: it.createdAt,
              updatedAt: it.updatedAt,
            })),
          }
        : undefined,
    };
  }
}
