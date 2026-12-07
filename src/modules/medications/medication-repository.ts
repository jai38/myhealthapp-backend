import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';

export type MedicationStatusType = 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'DISCONTINUED';

export type DoseStatusType = 'PENDING' | 'TAKEN' | 'SKIPPED' | 'SNOOZED' | 'MISSED';

export const SKIP_REASONS = ['FELT_UNWELL', 'DOCTOR_ADVISED', 'RAN_OUT', 'SIDE_EFFECTS', 'OTHER'] as const;

export type SkipReasonType = (typeof SKIP_REASONS)[number];

/** What a dose action writes. Fields left out are cleared, so no stale value survives a correction. */
export interface DoseActionUpdate {
  status: DoseStatusType;
  /** null for PENDING (Undo): an unrecorded dose has no action time. */
  actionTime: Date | null;
  snoozeMinutes?: number;
  skipReason?: SkipReasonType;
  notes?: string;
}

export interface MedicationRecord {
  id: string;
  patientProfileId: string;
  prescriptionItemId?: string | null;
  prescriptionId?: string | null;
  sourceDocumentId?: string | null;
  nameAsWritten: string;
  normalizedMedicineName?: string | null;
  strength?: string | null;
  dosageForm: string;
  route: string;
  prescribedInstructions?: string | null;
  status: MedicationStatusType;
  startDate?: string | null;
  endDate?: string | null;
  reminderTimes?: string[] | null;
  notes?: string | null;
  discontinuedReason?: string | null;
  discontinuedAt?: Date | null;
  completedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DoseLogRecord {
  id: string;
  medicationId: string;
  patientProfileId: string;
  scheduledTime: Date;
  status: DoseStatusType;
  actionTime?: Date | null;
  snoozeMinutes?: number | null;
  skipReason?: SkipReasonType | null;
  notes?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MedicationDetailRecord extends MedicationRecord {
  prescription?: {
    id: string;
    prescriptionDate?: string | null;
    doctorName?: string | null;
    clinicHospitalName?: string | null;
  } | null;
  sourceDocument?: {
    id: string;
    originalFilename: string;
    mimeType: string;
  } | null;
  doseLogs?: DoseLogRecord[];
}

export interface CreateMedicationInput {
  patientProfileId: string;
  nameAsWritten: string;
  normalizedMedicineName?: string;
  strength?: string;
  dosageForm: string;
  route?: string;
  prescribedInstructions?: string;
  status?: MedicationStatusType;
  startDate?: string;
  endDate?: string;
  reminderTimes?: string[];
  prescriptionItemId?: string;
  prescriptionId?: string;
  sourceDocumentId?: string;
  notes?: string;
}

export interface MedicationRepository {
  createMedication(input: CreateMedicationInput): Promise<MedicationRecord>;
  listMedications(patientProfileId: string, status?: MedicationStatusType): Promise<MedicationRecord[]>;
  getMedicationById(id: string, patientProfileId: string): Promise<MedicationDetailRecord | null>;
  updateMedicationStatus(
    id: string,
    patientProfileId: string,
    status: MedicationStatusType,
    meta?: { discontinuedReason?: string; completedAt?: Date; discontinuedAt?: Date }
  ): Promise<MedicationRecord>;
  updateReminderSchedule(
    id: string,
    patientProfileId: string,
    reminderTimes: string[],
    startDate?: string,
    endDate?: string
  ): Promise<MedicationRecord>;
  createDoseLogs(logs: Array<{ medicationId: string; patientProfileId: string; scheduledTime: Date }>): Promise<DoseLogRecord[]>;
  listDoseLogs(patientProfileId: string, from: Date, to: Date): Promise<DoseLogRecord[]>;
  getDoseLogById(id: string, patientProfileId: string): Promise<DoseLogRecord | null>;
  updateDoseAction(
    id: string,
    patientProfileId: string,
    update: DoseActionUpdate
  ): Promise<DoseLogRecord>;
  cancelPendingDosesForMedication(medicationId: string, patientProfileId: string, fromDate?: Date): Promise<number>;
}

export class PrismaMedicationRepository implements MedicationRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async createMedication(input: CreateMedicationInput): Promise<MedicationRecord> {
    const parseDate = (d?: string) => (d ? new Date(d) : undefined);
    const created = await this.prisma.medication.create({
      data: {
        patientProfileId: input.patientProfileId,
        nameAsWritten: input.nameAsWritten,
        normalizedMedicineName: input.normalizedMedicineName,
        strength: input.strength,
        dosageForm: input.dosageForm,
        route: input.route || 'ORAL',
        prescribedInstructions: input.prescribedInstructions,
        status: input.status || 'INACTIVE',
        startDate: parseDate(input.startDate),
        endDate: parseDate(input.endDate),
        reminderTimes: input.reminderTimes ?? undefined,
        prescriptionItemId: input.prescriptionItemId,
        prescriptionId: input.prescriptionId,
        sourceDocumentId: input.sourceDocumentId,
        notes: input.notes,
      },
    });

    return this.mapMedication(created);
  }

  async listMedications(
    patientProfileId: string,
    status?: MedicationStatusType
  ): Promise<MedicationRecord[]> {
    const meds = await this.prisma.medication.findMany({
      where: {
        patientProfileId,
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    return meds.map((m) => this.mapMedication(m));
  }

  async getMedicationById(
    id: string,
    patientProfileId: string
  ): Promise<MedicationDetailRecord | null> {
    const med = await this.prisma.medication.findFirst({
      where: { id, patientProfileId },
      include: {
        prescription: true,
        sourceDocument: true,
        doseLogs: {
          orderBy: { scheduledTime: 'desc' },
          take: 50,
        },
      },
    });

    if (!med) return null;

    return {
      ...this.mapMedication(med),
      prescription: med.prescription
        ? {
            id: med.prescription.id,
            prescriptionDate: med.prescription.prescriptionDate
              ? med.prescription.prescriptionDate.toISOString().split('T')[0]
              : undefined,
            doctorName: med.prescription.doctorName ?? undefined,
            clinicHospitalName: med.prescription.clinicHospitalName ?? undefined,
          }
        : undefined,
      sourceDocument: med.sourceDocument
        ? {
            id: med.sourceDocument.id,
            originalFilename: med.sourceDocument.originalFilename,
            mimeType: med.sourceDocument.mimeType,
          }
        : undefined,
      doseLogs: med.doseLogs.map((dl) => ({
        id: dl.id,
        medicationId: dl.medicationId,
        patientProfileId: dl.patientProfileId,
        scheduledTime: dl.scheduledTime,
        status: dl.status as DoseStatusType,
        actionTime: dl.actionTime ?? undefined,
        snoozeMinutes: dl.snoozeMinutes ?? undefined,
        skipReason: (dl.skipReason as SkipReasonType | null) ?? undefined,
        notes: dl.notes ?? undefined,
        createdAt: dl.createdAt,
        updatedAt: dl.updatedAt,
      })),
    };
  }

  async updateMedicationStatus(
    id: string,
    patientProfileId: string,
    status: MedicationStatusType,
    meta?: { discontinuedReason?: string; completedAt?: Date; discontinuedAt?: Date }
  ): Promise<MedicationRecord> {
    const existing = await this.prisma.medication.findFirst({
      where: { id, patientProfileId },
    });
    if (!existing) {
      throw new Error(`Medication not found or not owned by patient: ${id}`);
    }

    const updated = await this.prisma.medication.update({
      where: { id },
      data: {
        status,
        discontinuedReason: meta?.discontinuedReason,
        discontinuedAt: meta?.discontinuedAt,
        completedAt: meta?.completedAt,
      },
    });
    return this.mapMedication(updated);
  }

  async updateReminderSchedule(
    id: string,
    patientProfileId: string,
    reminderTimes: string[],
    startDate?: string,
    endDate?: string
  ): Promise<MedicationRecord> {
    const existing = await this.prisma.medication.findFirst({
      where: { id, patientProfileId },
    });
    if (!existing) {
      throw new Error(`Medication not found or not owned by patient: ${id}`);
    }

    const parseDate = (d?: string) => (d ? new Date(d) : undefined);
    const updated = await this.prisma.medication.update({
      where: { id },
      data: {
        reminderTimes,
        ...(startDate !== undefined ? { startDate: parseDate(startDate) } : {}),
        ...(endDate !== undefined ? { endDate: parseDate(endDate) } : {}),
      },
    });
    return this.mapMedication(updated);
  }

  async createDoseLogs(
    logs: Array<{ medicationId: string; patientProfileId: string; scheduledTime: Date }>
  ): Promise<DoseLogRecord[]> {
    if (logs.length === 0) return [];
    const first = logs[0];
    if (!first) return [];

    await this.prisma.doseLog.createMany({
      data: logs.map((l) => ({
        medicationId: l.medicationId,
        patientProfileId: l.patientProfileId,
        scheduledTime: l.scheduledTime,
        status: 'PENDING',
      })),
      skipDuplicates: true,
    });

    const created = await this.prisma.doseLog.findMany({
      where: {
        patientProfileId: first.patientProfileId,
        medicationId: { in: logs.map((l) => l.medicationId) },
        scheduledTime: { in: logs.map((l) => l.scheduledTime) },
      },
      orderBy: { scheduledTime: 'asc' },
    });

    return created.map((dl) => ({
      id: dl.id,
      medicationId: dl.medicationId,
      patientProfileId: dl.patientProfileId,
      scheduledTime: dl.scheduledTime,
      status: dl.status as DoseStatusType,
      actionTime: dl.actionTime ?? undefined,
      snoozeMinutes: dl.snoozeMinutes ?? undefined,
      skipReason: (dl.skipReason as SkipReasonType | null) ?? undefined,
      notes: dl.notes ?? undefined,
      createdAt: dl.createdAt,
      updatedAt: dl.updatedAt,
    }));
  }

  async listDoseLogs(patientProfileId: string, from: Date, to: Date): Promise<DoseLogRecord[]> {
    const list = await this.prisma.doseLog.findMany({
      where: {
        patientProfileId,
        scheduledTime: { gte: from, lte: to },
      },
      orderBy: { scheduledTime: 'asc' },
    });

    return list.map((dl) => ({
      id: dl.id,
      medicationId: dl.medicationId,
      patientProfileId: dl.patientProfileId,
      scheduledTime: dl.scheduledTime,
      status: dl.status as DoseStatusType,
      actionTime: dl.actionTime ?? undefined,
      snoozeMinutes: dl.snoozeMinutes ?? undefined,
      skipReason: (dl.skipReason as SkipReasonType | null) ?? undefined,
      notes: dl.notes ?? undefined,
      createdAt: dl.createdAt,
      updatedAt: dl.updatedAt,
    }));
  }

  async getDoseLogById(id: string, patientProfileId: string): Promise<DoseLogRecord | null> {
    const dl = await this.prisma.doseLog.findFirst({
      where: { id, patientProfileId },
    });
    if (!dl) return null;
    return {
      id: dl.id,
      medicationId: dl.medicationId,
      patientProfileId: dl.patientProfileId,
      scheduledTime: dl.scheduledTime,
      status: dl.status as DoseStatusType,
      actionTime: dl.actionTime ?? undefined,
      snoozeMinutes: dl.snoozeMinutes ?? undefined,
      skipReason: (dl.skipReason as SkipReasonType | null) ?? undefined,
      notes: dl.notes ?? undefined,
      createdAt: dl.createdAt,
      updatedAt: dl.updatedAt,
    };
  }

  async updateDoseAction(
    id: string,
    patientProfileId: string,
    update: DoseActionUpdate
  ): Promise<DoseLogRecord> {
    const existing = await this.prisma.doseLog.findFirst({
      where: { id, patientProfileId },
    });
    if (!existing) {
      throw new Error(`Dose log not found or not owned by patient: ${id}`);
    }

    const updated = await this.prisma.doseLog.update({
      where: { id },
      data: {
        status: update.status,
        actionTime: update.actionTime,
        snoozeMinutes: update.snoozeMinutes ?? null,
        skipReason: update.skipReason ?? null,
        notes: update.notes ?? null,
      },
    });

    return {
      id: updated.id,
      medicationId: updated.medicationId,
      patientProfileId: updated.patientProfileId,
      scheduledTime: updated.scheduledTime,
      status: updated.status as DoseStatusType,
      actionTime: updated.actionTime ?? undefined,
      snoozeMinutes: updated.snoozeMinutes ?? undefined,
      skipReason: (updated.skipReason as SkipReasonType | null) ?? undefined,
      notes: updated.notes ?? undefined,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  async cancelPendingDosesForMedication(
    medicationId: string,
    patientProfileId: string,
    fromDate: Date = new Date()
  ): Promise<number> {
    const res = await this.prisma.doseLog.deleteMany({
      where: {
        medicationId,
        patientProfileId,
        status: 'PENDING',
        scheduledTime: { gte: fromDate },
      },
    });
    return res.count;
  }

  private mapMedication(m: any): MedicationRecord {
    return {
      id: m.id,
      patientProfileId: m.patientProfileId,
      prescriptionItemId: m.prescriptionItemId ?? undefined,
      prescriptionId: m.prescriptionId ?? undefined,
      sourceDocumentId: m.sourceDocumentId ?? undefined,
      nameAsWritten: m.nameAsWritten,
      normalizedMedicineName: m.normalizedMedicineName ?? undefined,
      strength: m.strength ?? undefined,
      dosageForm: m.dosageForm,
      route: m.route,
      prescribedInstructions: m.prescribedInstructions ?? undefined,
      status: m.status as MedicationStatusType,
      startDate: m.startDate ? m.startDate.toISOString().split('T')[0] : undefined,
      endDate: m.endDate ? m.endDate.toISOString().split('T')[0] : undefined,
      reminderTimes: Array.isArray(m.reminderTimes) ? m.reminderTimes : undefined,
      notes: m.notes ?? undefined,
      discontinuedReason: m.discontinuedReason ?? undefined,
      discontinuedAt: m.discontinuedAt ?? undefined,
      completedAt: m.completedAt ?? undefined,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }
}
