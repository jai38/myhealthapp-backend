/**
 * Test fixture: a saved prescription with its items, inactive medicines and a verified timeline event, written
 * straight to the database. Plan v2 Phase 5 (D12) removed the old extract-job + confirm API that used to make
 * these rows; the medications and timeline routes still read them (and the dev seed still writes them), so the
 * suites for those routes build their data here. Nothing here is reachable from the app.
 */
import crypto from 'node:crypto';
import { getPrismaClient, runTransaction } from '../../src/modules/persistence/database.js';

export interface LegacyRxInput {
  patientProfileId: string;
  documentId: string;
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
  timelineEvent: { eventDate: string; title: string; summary: string };
}

/** Must run inside a patient (or system) scope, like any repository call. */
export async function createConfirmedPrescription(input: LegacyRxInput) {
  const prisma = getPrismaClient();
  const prescriptionId = crypto.randomUUID();
  const now = new Date();
  const parseDate = (d?: string) => (d ? new Date(d) : undefined);
  return runTransaction(prisma, async (tx) => {
    const rx = await tx.prescription.create({
      data: {
        id: prescriptionId,
        patientProfileId: input.patientProfileId,
        documentId: input.documentId,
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
    const rows = input.items.map((item) => ({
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
      sourceDocumentId: input.documentId,
    }));
    await tx.prescriptionItem.createMany({ data: rows });
    await tx.medication.createMany({
      data: rows.map((item) => ({
        id: crypto.randomUUID(),
        patientProfileId: input.patientProfileId,
        prescriptionItemId: item.id,
        prescriptionId,
        sourceDocumentId: input.documentId,
        nameAsWritten: item.nameAsWritten,
        normalizedMedicineName: item.normalizedMedicineName,
        strength: item.strength,
        dosageForm: item.dosageForm,
        route: item.route,
        prescribedInstructions: item.instructions || item.frequencyText,
        status: item.isActiveMedication ? ('ACTIVE' as const) : ('INACTIVE' as const),
        startDate: parseDate(input.prescription.prescriptionDate),
      })),
    });
    const event = await tx.timelineEvent.create({
      data: {
        id: crypto.randomUUID(),
        patientProfileId: input.patientProfileId,
        eventType: 'PRESCRIPTION_RECORDED',
        eventDate: parseDate(input.timelineEvent.eventDate) ?? now,
        dateIsUncertain: input.prescription.dateIsUncertain,
        datePrecision: input.prescription.dateIsUncertain ? 'UNCERTAIN' : 'EXACT',
        title: input.timelineEvent.title,
        summary: input.timelineEvent.summary,
        sourceDocumentId: input.documentId,
        sourcePrescriptionId: prescriptionId,
        isVerified: true,
      },
    });
    await tx.document.update({ where: { id: input.documentId }, data: { status: 'CONFIRMED' } });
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
        reviewStatus: 'CONFIRMED' as const,
        confirmedAt: rx.confirmedAt,
        confirmedByUserId: rx.confirmedByUserId,
        createdAt: rx.createdAt,
        updatedAt: rx.updatedAt,
      },
      items: rows,
      timelineEvent: { id: event.id, eventDate: input.timelineEvent.eventDate, title: event.title, summary: event.summary },
    };
  });
}
