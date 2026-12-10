import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';
import type { TimelineEventRecord } from '../timeline/timeline-repository.js';

export interface PrescriptionRecord {
  id: string;
  patientProfileId: string;
  documentId: string;
  prescriptionDate?: string;
  dateIsUncertain: boolean;
  doctorName?: string;
  clinicHospitalName?: string;
  diagnosis?: string;
  reviewStatus: 'CONFIRMED';
  confirmedAt: Date;
  confirmedByUserId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrescriptionItemRecord {
  id: string;
  prescriptionId: string;
  nameAsWritten: string;
  normalizedMedicineName?: string;
  strength?: string;
  dosageForm: string;
  frequencyText?: string;
  durationText?: string;
  route: string;
  instructions?: string;
  isActiveMedication: boolean;
  sourceDocumentId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrescriptionRepository {
  findById(id: string, patientProfileId: string): Promise<{ prescription: PrescriptionRecord; items: PrescriptionItemRecord[] } | null>;
  listTimelineEvents(patientProfileId: string): Promise<TimelineEventRecord[]>;
}

export class PrismaPrescriptionRepository implements PrescriptionRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async findById(
    id: string,
    patientProfileId: string
  ): Promise<{ prescription: PrescriptionRecord; items: PrescriptionItemRecord[] } | null> {
    const rx = await this.prisma.prescription.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!rx || rx.patientProfileId !== patientProfileId) return null;

    return {
      prescription: {
        id: rx.id,
        patientProfileId: rx.patientProfileId,
        documentId: rx.documentId,
        prescriptionDate: rx.prescriptionDate ? rx.prescriptionDate.toISOString().split('T')[0] : undefined,
        dateIsUncertain: rx.dateIsUncertain,
        doctorName: rx.doctorName ?? undefined,
        clinicHospitalName: rx.clinicHospitalName ?? undefined,
        diagnosis: rx.diagnosis ?? undefined,
        reviewStatus: 'CONFIRMED',
        confirmedAt: rx.confirmedAt,
        confirmedByUserId: rx.confirmedByUserId,
        createdAt: rx.createdAt,
        updatedAt: rx.updatedAt,
      },
      items: rx.items.map((it) => ({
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
    };
  }

  async listTimelineEvents(patientProfileId: string): Promise<TimelineEventRecord[]> {
    const events = await this.prisma.timelineEvent.findMany({
      where: { patientProfileId },
      orderBy: { eventDate: 'desc' },
    });

    return events.map((ev) => ({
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
    }));
  }
}
