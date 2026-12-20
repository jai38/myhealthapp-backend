/**
 * Plan v2 Phase 9 T5: the 15-year synthetic timeline for "Asha Test" (dev only), plus a second seeded account for
 * the cross-patient check. Pure: rows are added to the World, nothing is written here.
 *
 * Every value is synthetic ("Asha Test", "Testmed ..." medicines, "Testlab", "Testmed Clinic", "Dr. A. Test").
 * Record verification and the record's document date come from the server's own rules (review-rules.ts), so the
 * seeded records read the same way as records the app saves. Unchecked read text is kept unchecked (rule 10).
 */
import type { Prisma } from '@prisma/client';
import { SEED_PROVIDER_NAME, type DocFile, type Patient, type WorldBuilder } from './builder.js';
import { TYPE_DEFS, type DocumentType } from '../../modules/ai-extraction/document-types.js';
import { computeVerification, documentDateOf, type ItemLike, type SectionsState } from '../../modules/records/review-rules.js';

/** The dev test number from the reserved +91 99999 0xxxx range (dev OTP_TEST_NUMBERS). Never a real mobile. */
export const ASHA_TEST_PHONE = '+919999900001';

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const instant = (iso: string): Date => new Date(iso);

type ItemState = 'confirmed' | 'needs_check' | 'added_by_you';

interface ItemSpec {
  group: string;
  kind: string;
  state: ItemState;
  /** Field values in order. A field a record does not give is left out, never filled in. */
  fields: Record<string, string>;
}

interface RecordSpec {
  type: DocumentType;
  title: string | null;
  uploadedAt: string;
  items: ItemSpec[];
  file: { kind: 'pdf' | 'png'; heading: string; name: string; pages?: number };
  restricted?: boolean;
  /** A record made by splitting a mixed file: shares the parent's upload and covers PDF pages from..to (no new file). */
  splitOf?: { parentRecordId: string; documentId: string; pdfPageFrom: number; pdfPageTo: number };
}

export const checked = (group: string, kind: string, fields: Record<string, string>): ItemSpec => ({ group, kind, state: 'confirmed', fields });
export const unchecked = (group: string, kind: string, fields: Record<string, string>): ItemSpec => ({ group, kind, state: 'needs_check', fields });
export const typed = (group: string, kind: string, fields: Record<string, string>): ItemSpec => ({ group, kind, state: 'added_by_you', fields });

/** Adds one health record: its document, page, reading, items and fields, with verification and date from the server rules. */
export function addRecord(b: WorldBuilder, pid: string, uid: string, spec: RecordSpec): string {
  const rng = b.rng;
  const w = b.world;
  const def = TYPE_DEFS[spec.type];
  const recordId = rng.uuid();
  const readingId = rng.uuid();
  const docId = rng.uuid();
  const uploadedAt = instant(spec.uploadedAt);
  const checkedAt = new Date(uploadedAt.getTime() + DAY_MS);

  const like: ItemLike[] = [];
  const perGroup = new Map<string, number>();
  for (const it of spec.items) {
    const position = perGroup.get(it.group) ?? 0;
    perGroup.set(it.group, position + 1);
    const itemId = rng.uuid();
    const isChecked = it.state !== 'needs_check';
    const values = Object.entries(it.fields);
    const first = values[0]?.[1] ?? null;
    w.readingItems.push({
      id: itemId,
      readingId,
      recordId,
      patientProfileId: pid,
      groupKey: it.group,
      kind: it.kind,
      position,
      sourcePage: 1,
      asWritten: first,
      state: it.state,
      origin: it.state === 'added_by_you' ? 'you' : 'read',
      checkedAt: isChecked ? checkedAt : null,
      createdAt: uploadedAt,
    });
    const fields: ItemLike['fields'] = values.map(([key, value], i) => {
      const typedByPerson = it.state === 'added_by_you';
      w.readingFields.push({
        id: rng.uuid(),
        itemId,
        recordId,
        patientProfileId: pid,
        key,
        position: i,
        asWritten: value,
        readValue: typedByPerson ? null : value,
        userValue: typedByPerson ? value : null,
        source: typedByPerson ? 'edited' : 'read',
        unclear: false,
        history: [],
      });
      return { key, readValue: typedByPerson ? null : value, userValue: typedByPerson ? value : null, source: typedByPerson ? 'edited' : 'read', unclear: false };
    });
    like.push({ group: it.group, kind: it.kind, state: it.state, fields });
  }

  // The same sections the reading writes: a group with items is found. An empty required group counts as settled only
  // when the person has checked every item (they said "none"); on an unchecked record it stays unresolved (RX-VER-01).
  const allChecked = spec.items.every((it) => it.state !== 'needs_check');
  const sections: SectionsState = {};
  for (const g of def.groups) {
    if (perGroup.has(g.group)) sections[g.group] = { found: 'found', decision: null };
    else if (g.requiredSection) sections[g.group] = { found: 'none', decision: allChecked ? 'none' : null };
  }
  const { status } = computeVerification(spec.type, like, sections);
  const documentDate = spec.restricted ? null : documentDateOf(spec.type, like, true);

  w.healthRecords.push({
    id: recordId,
    patientProfileId: pid,
    title: spec.title,
    documentType: spec.type,
    typeConfirmedAt: uploadedAt,
    savedAt: uploadedAt,
    verificationStatus: status,
    documentDate: documentDate ? day(documentDate) : null,
    isRestricted: Boolean(spec.restricted),
    splitFromRecordId: spec.splitOf?.parentRecordId ?? null,
    createdAt: uploadedAt,
    updatedAt: uploadedAt,
  });
  w.readings.push({
    id: readingId,
    recordId,
    patientProfileId: pid,
    requestedByUserId: uid,
    status: 'read',
    requestedType: spec.type,
    suggestedType: spec.type,
    typeUncertain: false,
    extractedType: spec.type,
    contentRead: def.contentRead,
    sections: sections as unknown as Prisma.InputJsonObject,
    providerName: SEED_PROVIDER_NAME,
    attempts: 1,
    startedAt: uploadedAt,
    completedAt: uploadedAt,
    createdAt: uploadedAt,
  });

  if (spec.splitOf) {
    const { documentId, pdfPageFrom, pdfPageTo } = spec.splitOf;
    w.healthRecordPages.push({ id: rng.uuid(), recordId, patientProfileId: pid, documentId, position: 1, isSplitCopy: true, pdfPageFrom, pdfPageTo, createdAt: uploadedAt });
    return recordId;
  }

  const pdf = spec.file.kind === 'pdf';
  const pages = pdf ? spec.file.pages ?? 1 : 1;
  w.documents.push({
    id: docId,
    patientProfileId: pid,
    storageKey: `documents/${pid}/${rng.uuid()}`,
    originalFilename: spec.file.name,
    mimeType: pdf ? 'application/pdf' : 'image/png',
    fileSizeBytes: 0,
    sha256Checksum: '',
    status: 'CONFIRMED',
    pageCount: pdf ? pages : null,
    imageWidth: pdf ? null : 0,
    imageHeight: pdf ? null : 0,
    uploadedAt,
    updatedAt: uploadedAt,
  });
  const lines = spec.items.map((it) => `${it.kind}: ${Object.values(it.fields).join(' | ')}`);
  const doc: DocFile = { kind: spec.file.kind, heading: spec.file.heading, lines, pages };
  w.files.set(docId, doc);
  w.healthRecordPages.push({ id: rng.uuid(), recordId, patientProfileId: pid, documentId: docId, position: 1, isSplitCopy: false, createdAt: uploadedAt });
  return recordId;
}

interface CourseSpec {
  name: string;
  strength?: string | null;
  form: string;
  amount?: string | null;
  instructions?: string | null;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'DISCONTINUED' | 'INACTIVE';
  source: 'ADDED_BY_YOU' | 'RECORDED' | 'PRESCRIBED';
  createdAt: string;
  stoppedOn?: string;
  stopReason?: string;
  completedOn?: string;
  versions?: Array<{ times: string[]; startDate: string; endDate?: string; effectiveFrom?: string; effectiveUntil?: string }>;
  events: Array<{ type: string; on: string; precision?: 'DAY' | 'MONTH'; approximate?: boolean; reason?: string; newEndDate?: string }>;
}

function addCourse(b: WorldBuilder, pid: string, c: CourseSpec): void {
  const rng = b.rng;
  const w = b.world;
  const courseId = rng.uuid();
  const createdAt = day(c.createdAt);
  w.courses.push({
    id: courseId,
    patientProfileId: pid,
    kind: 'medicine',
    nameAsWritten: c.name,
    normalizedMedicineName: null,
    strength: c.strength ?? null,
    form: c.form,
    amountPerDose: c.amount ?? null,
    instructions: c.instructions ?? null,
    status: c.status,
    pausedOn: null,
    stoppedOn: c.stoppedOn ? day(c.stoppedOn) : null,
    stopReason: c.stopReason ?? null,
    completedOn: c.completedOn ? day(c.completedOn) : null,
    source: c.source,
    createdAt,
    updatedAt: createdAt,
  });
  (c.versions ?? []).forEach((v, i) => {
    w.schedules.push({
      id: rng.uuid(),
      courseId,
      patientProfileId: pid,
      version: i + 1,
      timesOfDay: v.times,
      daysOfWeek: [],
      startDate: day(v.startDate),
      endDate: v.endDate ? day(v.endDate) : null,
      asNeeded: false,
      timeZone: 'Asia/Kolkata',
      effectiveFrom: v.effectiveFrom ? instant(`${v.effectiveFrom}T00:00:00+05:30`) : null,
      effectiveUntil: v.effectiveUntil ? instant(`${v.effectiveUntil}T23:59:00+05:30`) : null,
      createdAt,
    });
  });
  for (const e of c.events) {
    w.courseEvents.push({
      id: rng.uuid(),
      patientProfileId: pid,
      courseId,
      type: e.type,
      occurredOn: day(e.on),
      occurredTo: null,
      datePrecision: e.precision ?? 'DAY',
      approximate: e.approximate ?? false,
      reason: e.reason ?? null,
      newEndDate: e.newEndDate ? day(e.newEndDate) : null,
      source: 'APP',
      createdAt: day(e.on),
    });
  }
}

type MeasurementInput = Omit<Prisma.MeasurementCreateManyInput, 'id' | 'patientProfileId'>;

export function addMeasurement(b: WorldBuilder, pid: string, m: MeasurementInput): void {
  b.world.measurements.push({ id: b.rng.uuid(), timeKnown: true, source: 'USER', ...m, patientProfileId: pid });
}

/** Asha Test (15 years), and the second account used by the cross-patient check. */
export function buildAshaTimeline(b: WorldBuilder): void {
  const asha: Patient = b.addUser({
    slug: 'asha-test',
    persona: '15-year synthetic timeline: visits, stays, labs, imaging, vaccines, courses, conditions, readings, allergy',
    covers: [
      'Checked and unchecked visits; a stay across a year end and a stay with no discharge',
      'Lab reports in mg/dL and mmol/L, a checked HbA1c with range and flag, an unchecked result',
      'Courses with pause, resume, stop and extend; a recorded medicine; a prescribed-not-started course',
      'Conditions: current, past, not sure, private (including Asthma); suggestions from "k/c/o HTN", "T2DM", "? Dengue"',
      'Readings (BP, weight, blood sugar); allergy with a reaction; emergency card',
    ],
    fullName: 'Asha Test',
    dob: day('1992-03-12'),
    gender: 'Female',
    createdAt: instant('2011-02-01T09:00:00Z'),
  });
  const pid = asha.info.profileId;
  const uid = asha.info.userId;
  const user = b.world.users.find((u) => u.id === uid);
  if (user) {
    user.phoneE164 = ASHA_TEST_PHONE;
    user.phoneVerifiedAt = instant('2011-02-01T09:00:00Z');
    // Recently used, so a sign-in from a new phone on the dev test number is not held for support (90-day rule).
    user.lastActiveAt = new Date();
  }

  // Visits: checked and unchecked.
  addRecord(b, pid, uid, {
    type: 'consultation', title: 'Routine visit', uploadedAt: '2011-03-20T10:00:00Z',
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: '2011-03-14', nameOnDocument: 'Asha Test', visitType: 'Outpatient' }),
      checked('diagnosis', 'diagnosis', { text: 'Viral fever' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'visit-2011-03-14.pdf' },
  });
  addRecord(b, pid, uid, {
    type: 'consultation', title: null, uploadedAt: '2014-08-04T18:00:00Z',
    items: [
      unchecked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: '2014-08-02' }),
      unchecked('diagnosis', 'diagnosis', { text: 'Fever and cough' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20140804_2231.png' },
  });
  const visit2019 = addRecord(b, pid, uid, {
    type: 'consultation', title: 'Follow-up visit', uploadedAt: '2019-07-25T11:00:00Z',
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: '2019-07-22', nameOnDocument: 'Asha Test' }),
      checked('diagnosis', 'diagnosis', { text: 'k/c/o HTN' }),
      checked('diagnosis', 'diagnosis', { text: 'T2DM' }),
      unchecked('vitals', 'vital', { name: 'Pulse', value: '76', unit: '/min' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'visit-2019-07-22.pdf', pages: 2 },
  });
  addRecord(b, pid, uid, {
    type: 'consultation', title: 'Fever visit', uploadedAt: '2024-09-18T09:30:00Z',
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: '2024-09-16' }),
      checked('diagnosis', 'diagnosis', { text: '? Dengue' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20240918_0930.png' },
  });
  addRecord(b, pid, uid, {
    type: 'consultation', title: null, uploadedAt: '2026-12-10T08:15:00Z',
    items: [
      unchecked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: '2026-10-05' }),
      unchecked('diagnosis', 'diagnosis', { text: 'Asthma review' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20261210_0815.png' },
  });

  // Hospital stays: one across the year end, one with no discharge.
  addRecord(b, pid, uid, {
    type: 'hospitalization', title: 'Apollo Test Hospital stay', uploadedAt: '2026-01-12T10:00:00Z',
    items: [
      checked('details', 'details', { hospitalName: 'Apollo Test Hospital', admissionDate: '2025-12-30', dischargeDate: '2026-01-04', treatingDoctor: 'Dr. A. Test', nameOnDocument: 'Asha Test', summaryType: 'Discharge summary' }),
      checked('diagnoses', 'diagnosis', { text: 'Acute gastroenteritis' }),
      checked('procedures', 'procedure', { name: 'Abdominal ultrasound', date: '2025-12-31' }),
    ],
    file: { kind: 'pdf', heading: 'Apollo Test Hospital', name: 'discharge-summary-2026-01-04.pdf', pages: 3 },
  });
  addRecord(b, pid, uid, {
    type: 'hospitalization', title: 'Admission', uploadedAt: '2019-02-14T12:00:00Z',
    items: [
      checked('details', 'details', { hospitalName: 'Testmed Hospital', admissionDate: '2019-02-11', treatingDoctor: 'Dr. A. Test', nameOnDocument: 'Asha Test' }),
      checked('diagnoses', 'diagnosis', { text: 'Pneumonia' }),
    ],
    file: { kind: 'png', heading: 'Testmed Hospital', name: 'IMG_20190214_1200.png' },
  });

  // Lab reports: blood sugar in mg/dL (2022) and mmol/L (2024); HbA1c checked; one unchecked result.
  addRecord(b, pid, uid, {
    type: 'laboratory_report', title: 'Lab report, April 2022', uploadedAt: '2022-04-14T09:00:00Z',
    items: [
      checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Asha Test', collectedDate: '2022-04-12', reportedDate: '2022-04-13' }),
      checked('results', 'result', { testName: 'Blood sugar fasting', result: '104', unit: 'mg/dL', referenceRange: '70 - 100', flag: 'H' }),
      checked('results', 'result', { testName: 'Haemoglobin', result: '13.2', unit: 'g/dL', referenceRange: '12.0 - 15.5' }),
    ],
    file: { kind: 'pdf', heading: 'Testlab', name: 'lab-2022-04-12.pdf', pages: 2 },
  });
  addRecord(b, pid, uid, {
    type: 'laboratory_report', title: 'Lab report, October 2024', uploadedAt: '2024-10-08T20:00:00Z',
    items: [
      checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Asha Test', collectedDate: '2024-10-05', reportedDate: '2024-10-06' }),
      checked('results', 'result', { testName: 'Blood sugar random', result: '6.9', unit: 'mmol/L', referenceRange: '3.9 - 7.8' }),
      checked('results', 'result', { testName: 'HbA1c', result: '6.8', unit: '%', referenceRange: '4.0 - 5.6', flag: 'H' }),
      unchecked('results', 'result', { testName: 'Serum urea', result: '32', unit: 'mg/dL' }),
    ],
    file: { kind: 'pdf', heading: 'Testlab', name: 'lab-2024-10-05.pdf', pages: 2 },
  });

  // Imaging.
  addRecord(b, pid, uid, {
    type: 'imaging_report', title: 'Chest X-ray', uploadedAt: '2023-05-16T10:00:00Z',
    items: [
      checked('details', 'details', { testType: 'Chest X-ray', centreName: 'Testmed Diagnostics', studyDate: '2023-05-14', reportDate: '2023-05-15', nameOnDocument: 'Asha Test' }),
      checked('content', 'impression', { text: 'No active disease seen.' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Diagnostics', name: 'chest-xray-2023-05-14.pdf' },
  });
  addRecord(b, pid, uid, {
    type: 'imaging_report', title: 'MRI left knee', uploadedAt: '2025-02-06T10:00:00Z',
    items: [
      checked('details', 'details', { testType: 'MRI', bodyPart: 'Left knee', centreName: 'Testmed Diagnostics', studyDate: '2025-02-03', reportDate: '2025-02-04' }),
      checked('content', 'impression', { text: 'Mild degenerative change. No tear seen.' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Diagnostics', name: 'mri-knee-2025-02-03.pdf', pages: 2 },
  });

  // Vaccines: one dose with no date, and partial dates kept partial.
  addRecord(b, pid, uid, {
    type: 'vaccination', title: 'Vaccination card', uploadedAt: '2024-11-22T10:00:00Z',
    items: [
      checked('details', 'details', { nameOnDocument: 'Asha Test', issuer: 'Testmed Clinic', documentDate: '2024-11-20', certificateType: 'Vaccination card' }),
      checked('doses', 'dose', { vaccineName: 'Tetanus and diphtheria', dateGiven: '2019-10-02', doseLabel: 'Booster' }),
      checked('doses', 'dose', { vaccineName: 'Hepatitis B', dateGiven: '2011', doseLabel: 'Dose 1' }),
      checked('doses', 'dose', { vaccineName: 'Influenza', dateGiven: '2024-11', doseLabel: 'Annual' }),
      checked('doses', 'dose', { vaccineName: 'Typhoid', doseLabel: 'Dose 1' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'vaccination-card.pdf', pages: 2 },
  });

  // A bill: stored and searchable by the person only; it never appears on the timeline.
  addRecord(b, pid, uid, {
    type: 'medical_bill', title: 'Medical bill, August 2025', uploadedAt: '2025-08-12T10:00:00Z',
    items: [
      checked('details', 'details', { providerName: 'Testmed Hospital', billDate: '2025-08-10', nameOnDocument: 'Asha Test', billNumber: 'TB-0001' }),
      checked('amounts', 'total', { label: 'Total', amount: '4850' }),
    ],
    file: { kind: 'png', heading: 'Testmed Hospital', name: 'IMG_20250812_1000.png' },
  });

  // A genetic record: restricted, classified and typed by the person, with no date.
  addRecord(b, pid, uid, {
    type: 'genetic_report', title: null, uploadedAt: '2026-12-02T10:00:00Z', restricted: true,
    items: [typed('details', 'details', { nameOnDocument: 'Asha Test', laboratory: 'Testlab', testName: 'Synthetic panel', reportType: 'Genetic report' })],
    file: { kind: 'pdf', heading: 'Testlab', name: 'genetic-report.pdf' },
  });

  // Records with no date: an "other" document and a prescription with no written date.
  addRecord(b, pid, uid, {
    type: 'other_document', title: 'Care instructions', uploadedAt: '2023-11-01T10:00:00Z',
    items: [
      checked('details', 'details', { title: 'Care instructions', nameOnDocument: 'Asha Test', subtype: 'Care instructions' }),
      checked('content', 'content', { text: 'Drink fluids. Rest for three days.' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20231101_1000.png' },
  });
  addRecord(b, pid, uid, {
    type: 'prescription', title: 'Prescription, June 2025', uploadedAt: '2025-06-04T10:00:00Z',
    items: [
      checked('details', 'details', { nameOnDocument: 'Asha Test', doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic' }),
      checked('medicines', 'medicine', { medicineName: 'Testmed G 20 mg', strength: '20 mg', frequency: '1-0-0', duration: '30 days' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20250604_1000.png' },
  });

  // Courses (medicines), each with its course events. A prescribed medicine not yet started has no STARTED event.
  addCourse(b, pid, {
    name: 'Testmed A 500 mg', strength: '500 mg', form: 'tablet', amount: '1 tablet', status: 'ACTIVE', source: 'ADDED_BY_YOU', createdAt: '2026-10-01',
    versions: [{ times: ['08:00', '20:00'], startDate: '2026-10-01' }],
    events: [{ type: 'STARTED', on: '2026-10-01' }],
  });
  addCourse(b, pid, {
    name: 'Testmed B 10 mg', strength: '10 mg', form: 'tablet', amount: '1 tablet', status: 'ACTIVE', source: 'ADDED_BY_YOU', createdAt: '2025-03-05',
    versions: [
      { times: ['21:00'], startDate: '2025-03-05', effectiveUntil: '2025-09-14' },
      { times: ['21:00'], startDate: '2025-10-20', effectiveFrom: '2025-10-20' },
    ],
    events: [
      { type: 'STARTED', on: '2025-03-05' },
      { type: 'PAUSED', on: '2025-09-14', reason: 'Doctor asked for a break for tests' },
      { type: 'RESUMED', on: '2025-10-20' },
    ],
  });
  addCourse(b, pid, {
    name: 'Testvit D 1000 IU', strength: '1000 IU', form: 'capsule', amount: '1 capsule', status: 'DISCONTINUED', source: 'ADDED_BY_YOU', createdAt: '2024-01-10',
    stoppedOn: '2024-06-30', stopReason: 'Level checked, doctor stopped',
    versions: [{ times: ['09:00'], startDate: '2024-01-10', effectiveUntil: '2024-06-30' }],
    events: [
      { type: 'STARTED', on: '2024-01-10' },
      { type: 'STOPPED', on: '2024-06-30', reason: 'Level checked, doctor stopped' },
    ],
  });
  addCourse(b, pid, {
    name: 'Testmed D 250 mg', strength: '250 mg', form: 'tablet', amount: '1 tablet', status: 'ACTIVE', source: 'ADDED_BY_YOU', createdAt: '2026-09-01',
    versions: [{ times: ['07:30'], startDate: '2026-09-01', endDate: '2027-01-31' }],
    events: [
      { type: 'STARTED', on: '2026-09-01' },
      { type: 'EXTENDED', on: '2026-11-20', newEndDate: '2027-01-31' },
    ],
  });
  addCourse(b, pid, {
    name: 'Testmed E 5 mg', strength: '5 mg', form: 'tablet', amount: '1 tablet', status: 'COMPLETED', source: 'ADDED_BY_YOU', createdAt: '2023-02-01',
    completedOn: '2023-03-31',
    versions: [{ times: ['22:00'], startDate: '2023-02-01', endDate: '2023-03-31', effectiveUntil: '2023-03-31' }],
    events: [
      { type: 'STARTED', on: '2023-02-01' },
      { type: 'COMPLETED', on: '2023-03-31' },
    ],
  });
  // M04: a medicine recorded as taken, dated only to the month.
  addCourse(b, pid, {
    name: 'Testmed F syrup', strength: null, form: 'syrup', amount: '5 ml', status: 'COMPLETED', source: 'RECORDED', createdAt: '2024-03-01',
    events: [{ type: 'RECORDED', on: '2024-03-01', precision: 'MONTH', approximate: true }],
  });
  // Prescribed, never started: INACTIVE, no schedule, no STARTED event (rule 11).
  addCourse(b, pid, {
    name: 'Testmed G 20 mg', strength: '20 mg', form: 'tablet', status: 'INACTIVE', source: 'PRESCRIBED', createdAt: '2025-06-04',
    events: [],
  });

  // Conditions: current, past, not sure and private. Asthma is linked to the 2019 visit by the person.
  const asthma = rng(b);
  b.world.conditions.push({ id: asthma, patientProfileId: pid, nameAsTyped: 'Asthma', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: 2008, isPrivate: false, source: 'ADDED_BY_YOU', createdAt: instant('2026-10-05T09:00:00Z'), updatedAt: instant('2026-10-05T09:00:00Z') });
  b.world.conditionRecordLinks.push({ id: b.rng.uuid(), patientProfileId: pid, conditionId: asthma, recordId: visit2019 });
  addCondition(b, pid, { name: 'Seasonal allergic rhinitis', status: 'CURRENT', certainty: 'SUSPECTED', sinceYear: 2020, sinceMonth: 3 });
  addCondition(b, pid, { name: 'Lower back pain', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: 2023, isPrivate: true });
  addCondition(b, pid, { name: 'Viral fever', status: 'PAST', certainty: 'CONFIRMED', sinceYear: 2011, sinceMonth: 3, untilYear: 2011, untilMonth: 4 });
  addCondition(b, pid, { name: 'Gastritis', status: 'PAST', certainty: 'SUSPECTED', sinceYear: 2015, untilYear: 2016 });
  addCondition(b, pid, { name: 'Anxiety', status: 'PAST', certainty: 'CONFIRMED', sinceYear: 2018, untilYear: 2019, untilMonth: 6, isPrivate: true });
  addCondition(b, pid, { name: 'Thyroid problem', status: 'NOT_SURE', certainty: 'SUSPECTED', notes: 'Mentioned by family, not checked by a doctor' });

  // Allergy with a reaction.
  const allergyId = b.rng.uuid();
  b.world.allergies.push({ id: allergyId, patientProfileId: pid, allergenAsTyped: 'Penicillin', matchedName: 'Penicillin', category: 'MEDICINE', kind: 'ALLERGY', certainty: 'CONFIRMED', certaintySet: true, severity: 'MODERATE', source: 'ADDED_BY_YOU', createdAt: instant('2016-04-02T09:00:00Z'), updatedAt: instant('2016-04-02T09:00:00Z') });
  b.world.allergyReactions.push({ id: b.rng.uuid(), allergyId, patientProfileId: pid, whatHappened: 'Skin rash', severity: 'MODERATE', whenYear: 2016, whenMonth: 3, whatWasDone: 'STOPPED_IT', createdAt: instant('2016-04-02T09:00:00Z') });

  // Health profile (fixed units) and readings.
  b.world.healthProfiles.push({ patientProfileId: pid, heightCm: '162', heightUnit: 'cm', bloodGroup: 'B_POS', allergyStatus: 'HAS_ALLERGIES', unitWeight: 'kg', unitBloodSugar: 'mmol/L', unitTemperature: '°C' });
  addMeasurement(b, pid, { type: 'BLOOD_PRESSURE', valueText: '134/86', valueNum: '134', valueNum2: '86', unit: 'mmHg', takenAt: instant('2019-07-22T04:00:00Z'), context: 'Clinic' });
  addMeasurement(b, pid, { type: 'BLOOD_PRESSURE', valueText: '128/82', valueNum: '128', valueNum2: '82', pulseText: '74', pulseNum: '74', unit: 'mmHg', takenAt: instant('2024-09-16T06:30:00Z'), context: 'Home' });
  addMeasurement(b, pid, { type: 'BLOOD_PRESSURE', valueText: '124/80', valueNum: '124', valueNum2: '80', unit: 'mmHg', takenAt: instant('2026-11-22T02:15:00Z'), context: 'Home' });
  addMeasurement(b, pid, { type: 'WEIGHT', valueText: '64.0', valueNum: '64.0', unit: 'kg', takenAt: instant('2018-03-01T04:00:00Z') });
  addMeasurement(b, pid, { type: 'WEIGHT', valueText: '61.4', valueNum: '61.4', unit: 'kg', takenAt: instant('2022-06-10T04:00:00Z') });
  addMeasurement(b, pid, { type: 'WEIGHT', valueText: '58.5', valueNum: '58.5', unit: 'kg', takenAt: instant('2026-11-30T04:00:00Z') });
  addMeasurement(b, pid, { type: 'BLOOD_SUGAR', valueText: '6.9', valueNum: '6.9', unit: 'mmol/L', context: 'Random', takenAt: instant('2024-10-05T04:00:00Z') });
  addMeasurement(b, pid, { type: 'BLOOD_SUGAR', valueText: '6.1', valueNum: '6.1', unit: 'mmol/L', context: 'Fasting', takenAt: instant('2026-11-22T01:00:00Z') });

  b.world.emergencyCardSettings.push({ patientProfileId: pid, showGender: true, includeNotSureConditions: false });

  // The second account: a small set of its own, so the cross-patient check has real ids to refuse.
  const second = b.addUser({
    slug: 'second-account',
    persona: 'Second seeded account, for the cross-patient check',
    covers: ['Another patient\'s ids return 404 on every new route'],
    fullName: 'Nikhil Second',
    dob: day('1990-05-05'),
    gender: 'Male',
    createdAt: instant('2026-06-01T09:00:00Z'),
  });
  const spid = second.info.profileId;
  const suid = second.info.userId;
  addRecord(b, spid, suid, {
    type: 'consultation', title: 'Cold visit', uploadedAt: '2026-06-02T10:00:00Z',
    items: [
      checked('details', 'details', { doctorName: 'Dr. B. Test', clinicName: 'Testmed Clinic', visitDate: '2026-06-01' }),
      checked('diagnosis', 'diagnosis', { text: 'Common cold' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_20260602_1000.png' },
  });
  b.world.allergies.push({ id: b.rng.uuid(), patientProfileId: spid, allergenAsTyped: 'Testdust', kind: 'ALLERGY', certainty: 'SUSPECTED', certaintySet: false, source: 'ADDED_BY_YOU' });
  b.world.healthProfiles.push({ patientProfileId: spid, bloodGroup: 'O_POS', allergyStatus: 'NONE_KNOWN' });
  addMeasurement(b, spid, { type: 'BLOOD_PRESSURE', valueText: '118/76', valueNum: '118', valueNum2: '76', unit: 'mmHg', takenAt: instant('2026-06-01T04:00:00Z') });
}

function rng(b: WorldBuilder): string {
  return b.rng.uuid();
}

export function addCondition(
  b: WorldBuilder,
  pid: string,
  c: { name: string; status: 'CURRENT' | 'PAST' | 'NOT_SURE'; certainty: 'CONFIRMED' | 'SUSPECTED'; sinceYear?: number; sinceMonth?: number; untilYear?: number; untilMonth?: number; notes?: string; isPrivate?: boolean },
): void {
  const at = instant('2026-10-05T09:00:00Z');
  b.world.conditions.push({
    id: b.rng.uuid(),
    patientProfileId: pid,
    nameAsTyped: c.name,
    status: c.status,
    certainty: c.certainty,
    sinceYear: c.sinceYear ?? null,
    sinceMonth: c.sinceMonth ?? null,
    untilYear: c.untilYear ?? null,
    untilMonth: c.untilMonth ?? null,
    notes: c.notes ?? null,
    isPrivate: c.isPrivate ?? false,
    source: 'ADDED_BY_YOU',
    createdAt: at,
    updatedAt: at,
  });
}
