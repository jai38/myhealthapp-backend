import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { getPrismaClient, runTransaction } from '../persistence/database.js';
import type { TimelineEventRecord } from '../timeline/timeline-repository.js';

export interface PrescriptionRecord {
  id: string;
  patientProfileId: string;
  documentId: string;
  jobId: string;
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

export interface ConfirmPrescriptionTransactionInput {
  patientProfileId: string;
  documentId: string;
  jobId: string;
  tzOffsetMinutes?: number;
  prescription: {
    prescriptionDate?: string;
    dateIsUncertain: boolean;
    doctorName?: string;
    clinicHospitalName?: string;
    diagnosis?: string;
    confirmedByUserId: string;
  };
  items: Array<{
    id?: string;
    nameAsWritten: string;
    normalizedMedicineName?: string;
    strength?: string;
    dosageForm: string;
    frequencyText?: string;
    durationText?: string;
    route: string;
    instructions?: string;
    isActiveMedication: boolean;
  }>;
  timelineEvent: {
    eventDate: string;
    title: string;
    summary: string;
  };
}

export interface ConfirmedPrescriptionResult {
  prescription: PrescriptionRecord;
  items: PrescriptionItemRecord[];
  timelineEvent: TimelineEventRecord;
}

export interface PrescriptionRepository {
  confirmPrescriptionTransaction(input: ConfirmPrescriptionTransactionInput): Promise<ConfirmedPrescriptionResult>;
  findById(id: string, patientProfileId: string): Promise<{ prescription: PrescriptionRecord; items: PrescriptionItemRecord[] } | null>;
  listTimelineEvents(patientProfileId: string): Promise<TimelineEventRecord[]>;
}

export class PrismaPrescriptionRepository implements PrescriptionRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async confirmPrescriptionTransaction(
    input: ConfirmPrescriptionTransactionInput
  ): Promise<ConfirmedPrescriptionResult> {
    const prescriptionId = crypto.randomUUID();
    const timelineEventId = crypto.randomUUID();
    const now = new Date();

    // STRICT ATOMIC TRANSACTION IN POSTGRESQL
    return runTransaction(this.prisma, async (tx) => {
      // 1. Lock and verify extraction job
      const job = await tx.extractionJob.findUnique({
        where: { id: input.jobId },
      });

      if (!job || job.patientProfileId !== input.patientProfileId) {
        throw new Error('Extraction job not found');
      }

      if (job.confirmedAt) {
        throw new Error('This extraction job has already been confirmed');
      }

      if (job.status !== 'SUCCEEDED') {
        throw new Error(`Cannot confirm an unreviewed or non-succeeded extraction job (current status: ${job.status})`);
      }

      // 2. Verify source document exists
      const docId = input.documentId || job.documentId;
      const doc = await tx.document.findUnique({
        where: { id: docId },
      });

      if (!doc || doc.patientProfileId !== input.patientProfileId) {
        throw new Error('Source document not found');
      }

      // 3. Create Prescription record (DB unique constraint on jobId guarantees single confirmation)
      const parseDate = (d?: string) => (d ? new Date(d) : undefined);

      const createdRx = await tx.prescription.create({
        data: {
          id: prescriptionId,
          patientProfileId: input.patientProfileId,
          documentId: docId,
          jobId: input.jobId,
          prescriptionDate: parseDate(input.prescription.prescriptionDate),
          dateIsUncertain: input.prescription.dateIsUncertain,
          doctorName: input.prescription.doctorName,
          clinicHospitalName: input.prescription.clinicHospitalName,
          diagnosis: input.prescription.diagnosis,
          reviewStatus: 'CONFIRMED',
          confirmedAt: now,
          confirmedByUserId: input.prescription.confirmedByUserId,
        },
      });

      // 4. Create Prescription Item records
      const itemRows = input.items.map((item) => ({
        id: item.id || crypto.randomUUID(),
        prescriptionId,
        nameAsWritten: item.nameAsWritten,
        normalizedMedicineName: item.normalizedMedicineName,
        strength: item.strength,
        dosageForm: item.dosageForm,
        frequencyText: item.frequencyText,
        durationText: item.durationText,
        route: item.route,
        instructions: item.instructions,
        isActiveMedication: Boolean(item.isActiveMedication),
        sourceDocumentId: docId,
      }));

      await tx.prescriptionItem.createMany({
        data: itemRows,
      });

      // 4b. Create corresponding Medication records
      const medicationRows = itemRows.map((item) => {
        const isActive = Boolean(item.isActiveMedication);
        return {
          id: crypto.randomUUID(),
          patientProfileId: input.patientProfileId,
          prescriptionItemId: item.id,
          prescriptionId,
          sourceDocumentId: docId,
          nameAsWritten: item.nameAsWritten,
          normalizedMedicineName: item.normalizedMedicineName,
          strength: item.strength,
          dosageForm: item.dosageForm,
          route: item.route,
          prescribedInstructions: item.instructions || item.frequencyText,
          status: isActive ? ('ACTIVE' as const) : ('INACTIVE' as const),
          startDate: parseDate(input.prescription.prescriptionDate),
          reminderTimes: isActive ? ['08:00', '20:00'] : undefined,
          createdAt: now,
          updatedAt: now,
        };
      });

      await tx.medication.createMany({
        data: medicationRows,
      });

      // 4c. Generate initial 7-day dose schedule for active medications
      const activeMedications = medicationRows.filter((m) => m.status === 'ACTIVE');
      if (activeMedications.length > 0) {
        const doseLogsToCreate: Array<{
          id: string;
          medicationId: string;
          patientProfileId: string;
          scheduledTime: Date;
          status: 'PENDING';
          createdAt: Date;
          updatedAt: Date;
        }> = [];

        const defaultTimes = ['08:00', '20:00'];
        const tzOffset = input.tzOffsetMinutes ?? 0;
        for (const med of activeMedications) {
          for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
            for (const timeStr of defaultTimes) {
              const [h, m] = timeStr.split(':').map(Number);
              let target: Date;
              if (tzOffset !== 0) {
                const base = new Date(now);
                base.setDate(base.getDate() + dayOffset);
                const y = base.getUTCFullYear();
                const mon = base.getUTCMonth();
                const d = base.getUTCDate();
                const utcMs = Date.UTC(y, mon, d, h ?? 8, m ?? 0, 0, 0) + (tzOffset * 60 * 1000);
                target = new Date(utcMs);
              } else {
                target = new Date(now);
                target.setDate(target.getDate() + dayOffset);
                target.setHours(h ?? 8, m ?? 0, 0, 0);
              }
              if (target.getTime() > now.getTime()) {
                doseLogsToCreate.push({
                  id: crypto.randomUUID(),
                  medicationId: med.id,
                  patientProfileId: input.patientProfileId,
                  scheduledTime: target,
                  status: 'PENDING',
                  createdAt: now,
                  updatedAt: now,
                });
              }
            }
          }
        }

        if (doseLogsToCreate.length > 0) {
          await tx.doseLog.createMany({
            data: doseLogsToCreate,
          });
        }
      }

      // 5. Ingest into Verified Clinical Timeline
      const createdTimeline = await tx.timelineEvent.create({
        data: {
          id: timelineEventId,
          patientProfileId: input.patientProfileId,
          eventType: 'PRESCRIPTION_RECORDED',
          eventDate: parseDate(input.timelineEvent.eventDate) || now,
          dateIsUncertain: input.prescription.dateIsUncertain,
          datePrecision: input.prescription.dateIsUncertain ? 'UNCERTAIN' : 'EXACT',
          title: input.timelineEvent.title,
          summary: input.timelineEvent.summary,
          sourceDocumentId: docId,
          sourcePrescriptionId: prescriptionId,
          isVerified: true,
          createdAt: now,
        },
      });

      // 6. Atomically mark job as confirmed
      await tx.extractionJob.update({
        where: { id: input.jobId },
        data: { confirmedAt: now },
      });

      // 7. Update document status to CONFIRMED
      await tx.document.update({
        where: { id: docId },
        data: { status: 'CONFIRMED' },
      });

      const prescriptionRecord: PrescriptionRecord = {
        id: createdRx.id,
        patientProfileId: createdRx.patientProfileId,
        documentId: createdRx.documentId,
        jobId: createdRx.jobId,
        prescriptionDate: createdRx.prescriptionDate ? createdRx.prescriptionDate.toISOString().split('T')[0] : undefined,
        dateIsUncertain: createdRx.dateIsUncertain,
        doctorName: createdRx.doctorName ?? undefined,
        clinicHospitalName: createdRx.clinicHospitalName ?? undefined,
        diagnosis: createdRx.diagnosis ?? undefined,
        reviewStatus: 'CONFIRMED',
        confirmedAt: createdRx.confirmedAt,
        confirmedByUserId: createdRx.confirmedByUserId,
        createdAt: createdRx.createdAt,
        updatedAt: createdRx.updatedAt,
      };

      const itemsRecords: PrescriptionItemRecord[] = itemRows.map((r) => ({
        ...r,
        normalizedMedicineName: r.normalizedMedicineName ?? undefined,
        strength: r.strength ?? undefined,
        frequencyText: r.frequencyText ?? undefined,
        durationText: r.durationText ?? undefined,
        instructions: r.instructions ?? undefined,
        createdAt: now,
        updatedAt: now,
      }));

      const timelineRecord: TimelineEventRecord = {
        id: createdTimeline.id,
        patientProfileId: createdTimeline.patientProfileId,
        eventType: createdTimeline.eventType,
        eventDate: createdTimeline.eventDate.toISOString().split('T')[0] as string,
        title: createdTimeline.title,
        summary: createdTimeline.summary,
        sourceDocumentId: createdTimeline.sourceDocumentId,
        sourcePrescriptionId: createdTimeline.sourcePrescriptionId ?? undefined,
        isVerified: createdTimeline.isVerified,
        createdAt: createdTimeline.createdAt,
        updatedAt: createdTimeline.updatedAt,
      };

      return {
        prescription: prescriptionRecord,
        items: itemsRecords,
        timelineEvent: timelineRecord,
      };
    });
  }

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
        jobId: rx.jobId,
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
