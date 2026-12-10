/**
 * Shared fixture for the invariant kit. The real app on Postgres (memory storage only), two patients,
 * and a complete set of resources owned by Patient A (document, job, prescription, timeline event,
 * medications, dose, report) so every invariant test can aim Patient B at real identifiers.
 *
 * Tokens use the mock auth adapter format (`mock-access-jwt-<userId>`); the sign-in middleware then
 * looks the patient up from the user, exactly as for any other account.
 */
import crypto from 'crypto';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { MemoryStorageProvider } from '../../src/modules/storage/storage-provider.js';
import { MockPrescriptionExtractionProvider } from '../../src/modules/ai-extraction/provider.js';
import { createPatient, setAccessRevoked, type TestPatient } from '../support/db.js';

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
  extractionProvider?: MockPrescriptionExtractionProvider,
  /** Fixed patient ids, for suites that build key shapes at collection time. */
  ids: { A?: string; B?: string } = {},
): Promise<World> {
  const A = await createPatient({ patientProfileId: ids.A });
  const B = await createPatient({ patientProfileId: ids.B });
  const storage = new MemoryStorageProvider();
  const app = createApp({
    storageProvider: storage,
    extractionProvider: extractionProvider ?? new MockPrescriptionExtractionProvider({ mode: 'CLEAN' }),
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

export function reviewBody(overrides: Record<string, unknown> = {}, medOverrides: Record<string, unknown> = {}) {
  return {
    prescription_date: '2026-10-12',
    date_is_uncertain: false,
    doctor_name: PLANTED.doctor,
    clinic_hospital_name: PLANTED.clinic,
    documented_diagnosis: PLANTED.diagnosis,
    medicines: [
      {
        name_as_written: PLANTED.drug,
        normalized_medicine_name: 'Metformin',
        strength: '500mg',
        dosage_form: 'TABLET',
        frequency_text: 'Once daily',
        duration_text: '30 days',
        route: 'ORAL',
        instructions: PLANTED.instructions,
        is_active_medication: false,
        ...medOverrides,
      },
    ],
    ...overrides,
  };
}

export interface PatientAResources {
  documentId: string;
  storageKey: string;
  queuedJobId: string;
  jobId: string;
  prescriptionId: string;
  eventId: string;
  medicationId: string;
  manualMedicationId: string;
  doseId: string;
  allergyId: string;
  implantId: string;
  recordId: string;
  recordPageId: string;
}

/** Builds a full set of resources owned by Patient A. */
export async function seedPatientA(w: World): Promise<PatientAResources> {
  const { documentId, storageKey } = await uploadDocument(w, w.A, PLANTED.filename);
  const second = await uploadDocument(w, w.A, 'second.pdf');

  const queued = await request(w.app)
    .post(`${API}/prescriptions/extract-job`)
    .set('Authorization', w.A.token)
    .send({ documentId: second.documentId, autoProcess: false });
  if (queued.status !== 202) throw new Error(`queued job failed: ${queued.status}`);

  const job = await request(w.app)
    .post(`${API}/prescriptions/extract-job`)
    .set('Authorization', w.A.token)
    .send({ documentId });
  if (job.status !== 202) throw new Error(`job failed: ${job.status}`);
  const jobId: string = job.body.data.id;

  const rx = await request(w.app)
    .post(`${API}/prescriptions/${jobId}/confirm`)
    .set('Authorization', w.A.token)
    .send(reviewBody());
  if (rx.status !== 201) throw new Error(`confirm failed: ${rx.status} ${JSON.stringify(rx.body)}`);

  const timeline = await request(w.app).get(`${API}/timeline`).set('Authorization', w.A.token);
  const meds = await request(w.app).get(`${API}/medications`).set('Authorization', w.A.token);

  const manual = await request(w.app)
    .post(`${API}/medications`)
    .set('Authorization', w.A.token)
    .send({ nameAsWritten: 'Manual-A-Med', reminderTimes: ['08:00', '20:00'] });
  if (manual.status !== 201) throw new Error(`manual med failed: ${manual.status} ${JSON.stringify(manual.body)}`);

  const doses = await request(w.app).get(`${API}/medications/doses`).set('Authorization', w.A.token);
  if (!doses.body.data?.length) throw new Error('no doses were generated for Patient A');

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

  return {
    documentId,
    storageKey,
    queuedJobId: queued.body.data.id,
    jobId,
    prescriptionId: rx.body.data.prescription.id,
    eventId: timeline.body.data[0].id,
    medicationId: meds.body.data[0].id,
    manualMedicationId: manual.body.data.id,
    doseId: doses.body.data[0].id,
    allergyId: allergy.body.data.id,
    implantId: implant.body.data.id,
    recordId: record.body.data.id,
    recordPageId: record.body.data.pages[0].id,
  };
}
