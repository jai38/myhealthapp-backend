/**
 * Shared fixture for the invariant kit. The real app on Postgres (memory storage only), two patients,
 * and a complete set of resources owned by Patient A (document, prescription, timeline event,
 * medications, dose, report) so every invariant test can aim Patient B at real identifiers.
 *
 * Tokens use the mock auth adapter format (`mock-access-jwt-<userId>`); the sign-in middleware then
 * looks the patient up from the user, exactly as for any other account.
 */
import crypto from 'crypto';
import { Readable } from 'node:stream';
import { exportKey, type ExportStore } from '../../src/modules/account/export/export-store.js';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp, type AppOptions } from '../../src/app.js';
import { MemoryStorageProvider } from '../../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../../src/modules/ai-extraction/mock-provider.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { asPatient, createPatient, setAccessRevoked, sys, type TestPatient } from '../support/db.js';
import { createConfirmedPrescription } from '../support/legacy-prescription.js';

export const API = '/api/v1';

/** Strings that must never leak into logs, audit rows, or another patient's responses. */
export const PLANTED = {
  drug: 'Zorbexilan-PLANTED-DRUG',
  doctor: 'Dr. Plantedname Quillfeather',
  diagnosis: 'Plantedosis-DIAGNOSIS',
  note: 'planted-private-note-xyzzy',
  instructions: 'planted-instructions-plugh',
  clinic: 'Planted Clinic of Frobnitz',
  filename: 'planted-filename-grault.pdf',
  allergen: 'Planted-Allergen-Waldo',
  reaction: 'planted-reaction-fred',
  condition: 'Plantedcondition-QUUX',
  measurement: 'Plantedmeasure-ZZZ',
} as const;

export async function makePdf(label = 'Doctor Prescription Note'): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.addPage([500, 700]).drawText(label);
  return Buffer.from(await pdf.save());
}

export interface World {
  app: Express;
  storage: MemoryStorageProvider;
  /** Two synthetic accounts, each with their own patient profile in Postgres. */
  A: TestPatient;
  B: TestPatient;
  /** The single access guard's data: revoke to prove every data route goes through it. */
  revokeAccess(p: TestPatient): Promise<void>;
  grantAccess(p: TestPatient): Promise<void>;
}

/** Needs useDb() in the calling file. The app is the real one, on Postgres; only storage is in memory. */
export async function buildWorld(
  readingProvider?: MockReadingProvider,
  /** Fixed patient ids, for suites that build key shapes at collection time. */
  ids: { A?: string; B?: string } = {},
  /** Extra app options, such as `familyProfilesEnabled`. */
  appOptions: Partial<AppOptions> = {},
): Promise<World> {
  const A = await createPatient({ patientProfileId: ids.A });
  const B = await createPatient({ patientProfileId: ids.B });
  const storage = new MemoryStorageProvider();
  const app = createApp({
    storageProvider: storage,
    readingProvider: readingProvider ?? new MockReadingProvider(),
    ...appOptions,
  });
  return {
    app,
    storage,
    A,
    B,
    revokeAccess: (p) => setAccessRevoked(p, true),
    grantAccess: (p) => setAccessRevoked(p, false),
  };
}

/** Uploads a real PDF for the given patient through the real intent/confirm endpoints. */
export async function uploadDocument(
  w: World,
  who: TestPatient,
  filename = 'rx.pdf',
): Promise<{ documentId: string; storageKey: string }> {
  const token = who.token;
  const patientProfileId = who.patientProfileId;
  const bytes = await makePdf();
  const intent = await request(w.app)
    .post(`${API}/documents/upload-intent`)
    .set('Authorization', token)
    .send({ filename, mimeType: 'application/pdf', fileSizeBytes: bytes.length });
  if (intent.status !== 200) throw new Error(`upload-intent failed: ${intent.status}`);
  const storageKey: string = intent.body.data.storageKey;
  await w.storage.putObject(storageKey, patientProfileId, bytes, 'application/pdf');
  const confirm = await request(w.app)
    .post(`${API}/documents/confirm-upload`)
    .set('Authorization', token)
    .send({ storageKey, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
  if (confirm.status !== 201) {
    throw new Error(`confirm-upload failed: ${confirm.status} ${JSON.stringify(confirm.body)}`);
  }
  return { documentId: confirm.body.data.id, storageKey };
}

export interface PatientAResources {
  documentId: string;
  storageKey: string;
  prescriptionId: string;
  eventId: string;
  /** An active course with two explicit times, and one intake entry (taken) recorded on it. */
  courseId: string;
  intakeId: string;
  allergyId: string;
  /** A planned task (Phase 7) made from A's read record. */
  taskId: string;
  implantId: string;
  recordId: string;
  recordPageId: string;
  /** A record whose reading finished (prescription), with one of its items. */
  readRecordId: string;
  readItemId: string;
  /** A group key that exists on the prescription reading. */
  readGroup: string;
  /** A feed item (Phase 8): a new-phone item for A. */
  notificationId: string;
  /** A condition of A's (Phase 9), with A's saved record and course linked. */
  conditionId: string;
  /** A reading of A's (Phase 9 T2) with a planted name, value and note. */
  measurementId: string;
  /** A medical-timeline entry of A's (Phase 9 T3): the Started event of A's course. */
  timelineEntryId: string;
  /** A ready data export of A's (Phase 10 T3), stored in the app's export store. */
  exportId: string;
}

/** Builds a full set of resources owned by Patient A. */
export async function seedPatientA(w: World): Promise<PatientAResources> {
  const { documentId, storageKey } = await uploadDocument(w, w.A, PLANTED.filename);
  const second = await uploadDocument(w, w.A, 'second.pdf');

  const rx = await asPatient(w.A, () =>
    createConfirmedPrescription({
      patientProfileId: w.A.patientProfileId,
      documentId,
      prescription: {
        prescriptionDate: '2026-10-12',
        dateIsUncertain: false,
        doctorName: PLANTED.doctor,
        clinicHospitalName: PLANTED.clinic,
        diagnosis: PLANTED.diagnosis,
        confirmedByUserId: w.A.userId,
      },
      items: [
        {
          nameAsWritten: PLANTED.drug,
          normalizedMedicineName: 'Metformin',
          strength: '500mg',
          dosageForm: 'TABLET',
          frequencyText: 'Once daily',
          durationText: '30 days',
          route: 'ORAL',
          instructions: PLANTED.instructions,
          isActiveMedication: false,
        },
      ],
      timelineEvent: { eventDate: '2026-10-12', title: 'Prescription recorded', summary: 'Testmed A 500 mg' },
    }),
  );
  void second;

  const timeline = await request(w.app).get(`${API}/timeline`).set('Authorization', w.A.token);
  const course = await request(w.app)
    .post(`${API}/courses`)
    .set('Authorization', w.A.token)
    .send({ kind: 'medicine', nameAsWritten: 'Manual-A-Med', schedule: { times: ['08:00', '20:00'] } });
  if (course.status !== 201) throw new Error(`course failed: ${course.status} ${JSON.stringify(course.body)}`);
  const intake = await request(w.app)
    .post(`${API}/courses/${course.body.data.id}/intakes`)
    .set('Authorization', w.A.token)
    .send({ status: 'taken' });
  if (intake.status !== 201) throw new Error(`intake failed: ${intake.status} ${JSON.stringify(intake.body)}`);

  const allergy = await request(w.app)
    .post(`${API}/patient/allergies`)
    .set('Authorization', w.A.token)
    .send({ allergenAsTyped: PLANTED.allergen, reaction: PLANTED.reaction, severity: 'MODERATE' });
  if (allergy.status !== 201) throw new Error(`allergy failed: ${allergy.status}`);
  const profile = await request(w.app)
    .put(`${API}/patient/health-profile`)
    .set('Authorization', w.A.token)
    .send({ height: { value: 163, unit: 'cm' }, weight: { value: 58.5, unit: 'kg' }, bloodGroup: 'B_POS' });
  if (profile.status !== 200) throw new Error(`health profile failed: ${profile.status}`);

  const implant = await request(w.app)
    .post(`${API}/patient/implants`)
    .set('Authorization', w.A.token)
    .send({ name: 'Testmed pacemaker A', kind: 'PACEMAKER', notes: 'Planted-implant-note-A' });
  if (implant.status !== 201) throw new Error(`implant failed: ${implant.status}`);
  const contact = await request(w.app)
    .put(`${API}/patient/emergency-contact`)
    .set('Authorization', w.A.token)
    .send({ name: 'Asha Test contact', relationship: 'Sister', phone: '9876543210' });
  if (contact.status !== 200) throw new Error(`emergency contact failed: ${contact.status}`);

  const recordDoc = await uploadDocument(w, w.A, 'record-page.pdf');
  const record = await request(w.app)
    .post(`${API}/records`)
    .set('Authorization', w.A.token)
    .send({ documentIds: [recordDoc.documentId] });
  if (record.status !== 201) throw new Error(`record failed: ${record.status} ${JSON.stringify(record.body)}`);

  const readDoc = await uploadDocument(w, w.A, 'read-record.pdf');
  const readRecord = await request(w.app)
    .post(`${API}/records`)
    .set('Authorization', w.A.token)
    .send({ documentIds: [readDoc.documentId] });
  if (readRecord.status !== 201) throw new Error(`read record failed: ${readRecord.status}`);
  await (w.app.locals.readingService as { idle(): Promise<void> }).idle();
  const reading = await request(w.app)
    .get(`${API}/records/${readRecord.body.data.id}/reading`)
    .set('Authorization', w.A.token);
  const firstItem = reading.body.data?.items?.[0];
  if (reading.status !== 200 || !firstItem) throw new Error(`reading not ready: ${reading.status}`);

  const task = await sys(() =>
    getPrismaClient().recordTask.create({
      data: { patientProfileId: w.A.patientProfileId, recordId: readRecord.body.data.id, kind: 'test', title: 'Testmed HbA1c test', dedupeKey: 'test:testmed hba1c test' },
    }),
  );

  const note = await sys(() =>
    getPrismaClient().notification.create({
      data: { patientProfileId: w.A.patientProfileId, type: 'recovery_code_used', groupKind: 'attention', dedupeKey: 'seed:recovery_code_used' },
    }),
  );

  const condition = await request(w.app)
    .post(`${API}/conditions`)
    .set('Authorization', w.A.token)
    .send({ nameAsTyped: PLANTED.condition, status: 'CURRENT', certainty: 'CONFIRMED', notes: PLANTED.note });
  if (condition.status !== 201) throw new Error(`condition failed: ${condition.status} ${JSON.stringify(condition.body)}`);
  await request(w.app).post(`${API}/conditions/${condition.body.data.id}/courses`).set('Authorization', w.A.token).send({ courseId: course.body.data.id });

  const measurement = await request(w.app)
    .post(`${API}/measurements`)
    .set('Authorization', w.A.token)
    .send({ type: 'OTHER', otherName: PLANTED.measurement, value: 'planted-value-8675309', unit: 'plantedunit', notes: PLANTED.note });
  if (measurement.status !== 201) throw new Error(`measurement failed: ${measurement.status} ${JSON.stringify(measurement.body)}`);

  const startedEvent = await sys(() => getPrismaClient().courseEvent.findFirstOrThrow({ where: { courseId: course.body.data.id, type: 'STARTED' } }));

  return {
    timelineEntryId: `c_${startedEvent.id}`,
    documentId,
    storageKey,
    prescriptionId: rx.prescription.id,
    eventId: timeline.body.data[0].id,
    courseId: course.body.data.id,
    intakeId: intake.body.data.entry.id,
    allergyId: allergy.body.data.id,
    taskId: task.id,
    implantId: implant.body.data.id,
    recordId: record.body.data.id,
    recordPageId: record.body.data.pages[0].id,
    readRecordId: readRecord.body.data.id,
    readItemId: firstItem.id,
    readGroup: 'details',
    notificationId: note.id,
    conditionId: condition.body.data.id,
    measurementId: measurement.body.data.id,
    exportId: await seedReadyExport(w, w.A),
  };
}

/** A ready export row and its stored ZIP bytes, as if the build had finished (Phase 10 T3). */
async function seedReadyExport(w: World, who: TestPatient): Promise<string> {
  const id = crypto.randomUUID();
  const key = exportKey(who.patientProfileId, id);
  // An hour old, so a request made in a test is always the newest.
  const now = new Date(Date.now() - 3_600_000);
  await sys(() =>
    getPrismaClient().dataExport.create({
      data: { id, patientProfileId: who.patientProfileId, userId: who.userId, status: 'ready', requestedAt: now, startedAt: now, storageKey: key, sizeBytes: BigInt(4), readyAt: now, expiresAt: new Date(now.getTime() + 7 * 86_400_000) },
    }),
  );
  await (w.app.locals.exportStore as ExportStore).put(key, who.patientProfileId, Readable.from([Buffer.from('PK..')]));
  return id;
}
