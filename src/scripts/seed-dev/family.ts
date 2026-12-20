/**
 * Plan v2 Phase 12: synthetic family data for testing profiles managed by another person (dev only). Pure: rows are
 * added to the World, nothing is written here. Everything is synthetic ("Kamala Test", "Testmed ..." medicines).
 *
 * - Kamala Test (+91 99999 00002): Asha's mother, about 68, with her own login and record. Asha manages her
 *   (MANAGER, FULL, alerts ALL), with a consent receipt as if Kamala had agreed by one-time code. Kamala can open
 *   "Who can see my profile" and remove Asha.
 * - Riya Test: Asha's daughter, about 9, a dependent with no login. Asha is her guardian.
 * - Arjun Test: a dependent who turned 18 recently, no login. Asha is his guardian. No handover is started: the owner
 *   starts it in the app (which shows the one-time code) and claims it from +91 99999 00003.
 * - One pending invite from Asha to a number nobody has signed up with.
 *
 * Doses follow rules 14 and 15: an explicit "taken" entry, or no entry (Not confirmed). Reminders are on no device.
 * The consent receipts record an OTP method marker and a seeded time: no code value exists anywhere in the seed.
 */
import crypto from 'node:crypto';
import type { CatalogMedicine } from './catalog.js';
import type { WorldBuilder } from './builder.js';
import { ASHA_TEST_PHONE, addCondition, addMeasurement, addRecord, checked, unchecked } from './asha-timeline.js';
import { DAY, HOUR, MINUTE, startOfUtcDay } from './time.js';

export const KAMALA_TEST_PHONE = '+919999900002';
/** The number the owner uses to claim Arjun's profile. No account exists on it until then. */
export const ARJUN_HANDOVER_PHONE = '+919999900003';
/** A synthetic number with no account: the pending invite points here. */
export const PENDING_INVITE_PHONE = '+919999900099';
/** The consent notice version the receipts carry. */
export const SEED_NOTICE_VERSION = 'family-v1';

const testMed = (key: string, written: string, generic: string, strength: string, form: CatalogMedicine['form']): CatalogMedicine => ({
  key, written, generic, strength, form, route: 'ORAL', frequencies: [], durations: [], instructions: [],
});

export function buildFamily(b: WorldBuilder): void {
  const now = b.now;
  const w = b.world;
  const at = (days: number, hours = 0) => new Date(now.getTime() + days * DAY + hours * HOUR);
  const iso = (days: number, hours = 0) => at(days, hours).toISOString();
  const day = (days: number) => at(days).toISOString().slice(0, 10);
  const today = startOfUtcDay(now);
  const yearsAgo = (years: number, extraDays = 0) => new Date(Date.UTC(today.getUTCFullYear() - years, today.getUTCMonth(), today.getUTCDate() - extraDays));

  const ashaUser = w.users.find((u) => u.phoneE164 === ASHA_TEST_PHONE);
  if (!ashaUser?.id) throw new Error('buildFamily needs Asha Test (buildAshaTimeline runs first)');
  const ashaId = ashaUser.id;

  // Kamala Test: her own account, recently active so sign-in from a new phone works.
  const kamala = b.addUser({
    slug: 'kamala-test',
    persona: 'Asha\'s mother, 68, managed by Asha (FULL manager, alerts ALL); her own login',
    covers: ['Who can see my profile, and Remove', 'Asha switching to Kamala\'s profile', 'A record with a verified document and one needing a check'],
    fullName: 'Kamala Test',
    dob: new Date(Date.UTC(today.getUTCFullYear() - 68, 8, 14)),
    gender: 'Female',
    createdAt: at(-300),
    adherence: 'recorded-some',
  });
  const kamalaUser = w.users.find((u) => u.id === kamala.info.userId);
  if (kamalaUser) {
    kamalaUser.phoneE164 = KAMALA_TEST_PHONE;
    kamalaUser.phoneVerifiedAt = at(-300);
    kamalaUser.lastActiveAt = at(-1);
  }
  const kpid = kamala.info.profileId;
  const kuid = kamala.info.userId;

  // Medicines: active, scheduled, no reminders on any device (a seeded account has no device).
  const start = at(-60);
  kamala.addManualMedication({ med: testMed('k1', 'Testmed H 40 mg', 'Testmed H', '40 mg', 'TABLET'), frequency: '1-0-0', instructions: 'Morning, after food', start, status: 'ACTIVE', reminderTimes: ['08:00'] });
  kamala.addManualMedication({ med: testMed('k2', 'Testmed M 500 mg', 'Testmed M', '500 mg', 'TABLET'), frequency: '1-0-1', instructions: 'With meals', start, status: 'ACTIVE', reminderTimes: ['08:30', '20:00'] });
  kamala.addManualMedication({ med: testMed('k3', 'Testmed S 10 mg', 'Testmed S', '10 mg', 'TABLET'), frequency: '0-0-1', instructions: 'At night', start: at(-45), status: 'ACTIVE', reminderTimes: ['21:30'] });

  // Documents: two checked, one needing a check.
  addRecord(b, kpid, kuid, {
    type: 'consultation', title: 'Blood pressure review', uploadedAt: iso(-50),
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: day(-51), nameOnDocument: 'Kamala Test' }),
      checked('diagnosis', 'diagnosis', { text: 'Hypertension, follow-up' }),
      checked('medicines', 'medicine', { medicineName: 'Testmed H 40 mg', strength: '40 mg', frequency: '1-0-0', duration: 'continue' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'bp-review.pdf' },
  });
  addRecord(b, kpid, kuid, {
    type: 'laboratory_report', title: 'Sugar and HbA1c', uploadedAt: iso(-30),
    items: [
      checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Kamala Test', collectedDate: day(-31), reportedDate: day(-30) }),
      checked('results', 'result', { testName: 'HbA1c', result: '7.1', unit: '%', referenceRange: '4.0 - 5.6' }),
      checked('results', 'result', { testName: 'Fasting glucose', result: '126', unit: 'mg/dL', referenceRange: '70 - 99' }),
    ],
    file: { kind: 'pdf', heading: 'Testlab', name: 'lab-hba1c.pdf' },
  });
  addRecord(b, kpid, kuid, {
    type: 'consultation', title: null, uploadedAt: iso(-3),
    items: [
      unchecked('details', 'details', { doctorName: 'Dr. B. Test', clinicName: 'Testmed Clinic', visitDate: day(-4), nameOnDocument: 'Kamala Test' }),
      unchecked('diagnosis', 'diagnosis', { text: 'Knee pain, review in 2 weeks' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_knee_visit.png' },
  });

  addCondition(b, kpid, { name: 'Hypertension', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: today.getUTCFullYear() - 14 });
  addCondition(b, kpid, { name: 'Type 2 diabetes', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: today.getUTCFullYear() - 8, sinceMonth: 5 });

  [[-28, '142', '88', '76'], [-21, '138', '86', '74'], [-14, '136', '84', '72'], [-7, '134', '82', '74'], [-2, '132', '80', '70']].forEach(([d, sys, dia, pulse]) => {
    addMeasurement(b, kpid, { type: 'BLOOD_PRESSURE', valueText: `${sys}/${dia}`, valueNum: sys as string, valueNum2: dia as string, pulseText: pulse as string, pulseNum: pulse as string, unit: 'mmHg', takenAt: at(d as number, 0.5), context: 'SITTING' });
  });

  w.healthProfiles.push({ patientProfileId: kpid, heightCm: '154', heightUnit: 'cm', bloodGroup: 'O_POS', allergyStatus: 'HAS_ALLERGIES' });
  const allergyId = b.rng.uuid();
  w.allergies.push({ id: allergyId, patientProfileId: kpid, allergenAsTyped: 'Sulfa drugs', matchedName: 'Sulfa drugs', category: 'MEDICINE', kind: 'ALLERGY', certainty: 'CONFIRMED', certaintySet: true, severity: 'MODERATE', source: 'ADDED_BY_YOU', createdAt: at(-200), updatedAt: at(-200) });
  w.allergyReactions.push({ id: b.rng.uuid(), allergyId, patientProfileId: kpid, whatHappened: 'Skin rash', severity: 'MODERATE', whenYear: today.getUTCFullYear() - 10, whatWasDone: 'STOPPED_IT', createdAt: at(-200) });
  w.emergencyCardSettings.push({ patientProfileId: kpid, showGender: true, includeNotSureConditions: false });
  w.emergencyContacts.push({ patientProfileId: kpid, name: 'Asha Test', relationship: 'Daughter', phoneE164: ASHA_TEST_PHONE });

  // Asha manages Kamala: Asha asked, Kamala agreed (an OTP to her own number, seeded as already done).
  const kamalaGrant = b.rng.uuid();
  const requestedAt = at(-40);
  const consentedAt = at(-40, 0.25);
  w.grants.push({
    id: kamalaGrant, patientProfileId: kpid, granteeUserId: ashaId, role: 'MANAGER', accessLevel: 'FULL', alertLevel: 'ALL', status: 'ACTIVE',
    consentMethod: 'ADULT_OTP', consentOtpVerifiedAt: consentedAt, consentNoticeVersion: SEED_NOTICE_VERSION, consentedByUserId: kuid, grantedByUserId: ashaId,
    requestedAt, consentedAt, createdAt: requestedAt, updatedAt: consentedAt,
  });
  w.grantEvents.push(
    { id: b.rng.uuid(), grantId: kamalaGrant, patientProfileId: kpid, actorUserId: ashaId, event: 'REQUESTED', accessLevel: 'FULL', createdAt: requestedAt },
    { id: b.rng.uuid(), grantId: kamalaGrant, patientProfileId: kpid, actorUserId: kuid, event: 'CONSENTED', accessLevel: 'FULL', noticeVersion: SEED_NOTICE_VERSION, otpVerifiedAt: consentedAt, createdAt: consentedAt },
  );
  w.audits.push({ id: b.rng.uuid(), userId: kuid, action: 'FAMILY_GRANT_CONSENTED', resourceType: 'PROFILE_GRANT', resourceId: kamalaGrant, createdAt: consentedAt });

  // Riya Test: 9, a dependent. Asha is her guardian.
  const riyaCreated = at(-200);
  const riya = b.addDependent({
    slug: 'riya-test',
    persona: 'Asha\'s daughter, 9, a dependent with no login (Asha is guardian, alerts ALL)',
    covers: ['A child profile switched to from Asha\'s account', 'Syrup twice a day, vaccinations, height and weight'],
    fullName: 'Riya Test', dob: yearsAgo(9, 190), gender: 'Female', createdAt: riyaCreated, guardianUserId: ashaId,
  });
  const rpid = riya.info.profileId;
  riya.addManualMedication({ med: testMed('r1', 'Testmed Z syrup', 'Testmed Z', '5 mg/5 ml', 'SYRUP'), frequency: '1-0-1', instructions: '5 ml, after food', start: at(-12), status: 'ACTIVE', reminderTimes: ['08:00', '20:00'] });
  addRecord(b, rpid, ashaId, {
    type: 'vaccination', title: 'Vaccination card', uploadedAt: iso(-150),
    items: [
      checked('details', 'details', { nameOnDocument: 'Riya Test', issuer: 'Testmed Clinic', documentDate: day(-151), certificateType: 'Vaccination card' }),
      checked('doses', 'dose', { vaccineName: 'MMR', dateGiven: day(-2400), doseLabel: 'Dose 1' }),
      checked('doses', 'dose', { vaccineName: 'DTP booster', dateGiven: day(-1500), doseLabel: 'Booster 1' }),
      checked('doses', 'dose', { vaccineName: 'Typhoid conjugate', dateGiven: day(-151), doseLabel: 'Single dose' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'riya-vaccination-card.pdf' },
  });
  w.healthProfiles.push({ patientProfileId: rpid, heightCm: '132', heightUnit: 'cm', bloodGroup: 'B_POS', allergyStatus: 'NONE_KNOWN', unitWeight: 'kg' });
  [[-360, '27.0'], [-180, '29.4'], [-14, '31.2']].forEach(([d, kg]) => addMeasurement(b, rpid, { type: 'WEIGHT', valueText: kg as string, valueNum: kg as string, unit: 'kg', takenAt: at(d as number, 4) }));
  [[-360, '124'], [-180, '128'], [-14, '132']].forEach(([d, cm]) => addMeasurement(b, rpid, { type: 'OTHER', otherName: 'Height', valueText: cm as string, valueNum: cm as string, unit: 'cm', takenAt: at(d as number, 4) }));
  const riyaGrant = b.rng.uuid();
  const riyaOtp = new Date(riyaCreated.getTime() - 5 * MINUTE);
  w.grants.push({
    id: riyaGrant, patientProfileId: rpid, granteeUserId: ashaId, role: 'GUARDIAN', accessLevel: 'FULL', alertLevel: 'ALL', status: 'ACTIVE',
    consentMethod: 'GUARDIAN_DECLARATION_OTP', consentOtpVerifiedAt: riyaOtp, consentNoticeVersion: SEED_NOTICE_VERSION, consentedByUserId: ashaId, grantedByUserId: ashaId,
    requestedAt: riyaOtp, consentedAt: riyaCreated, createdAt: riyaCreated, updatedAt: riyaCreated,
  });
  w.grantEvents.push({ id: b.rng.uuid(), grantId: riyaGrant, patientProfileId: rpid, actorUserId: ashaId, event: 'CONSENTED', accessLevel: 'FULL', noticeVersion: SEED_NOTICE_VERSION, otpVerifiedAt: riyaOtp, createdAt: riyaCreated });
  w.audits.push({ id: b.rng.uuid(), userId: ashaId, action: 'CHILD_PROFILE_CREATED', resourceType: 'PROFILE_GRANT', resourceId: riyaGrant, createdAt: riyaCreated });

  // Arjun Test: turned 18 about three weeks ago. Asha is guardian. No claim row: the owner starts the handover.
  const arjunCreated = at(-400);
  const arjun = b.addDependent({
    slug: 'arjun-test',
    persona: 'A dependent who turned 18 recently, no login: for trying the handover on +91 99999 00003',
    covers: ['Start handover shows the one-time code', 'Claiming from the young adult\'s own number', 'Guardian access ends at the handover'],
    fullName: 'Arjun Test', dob: yearsAgo(18, 24), gender: 'Male', createdAt: arjunCreated, guardianUserId: ashaId,
  });
  const apid = arjun.info.profileId;
  addRecord(b, apid, ashaId, {
    type: 'consultation', title: 'School check-up', uploadedAt: iso(-90),
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: day(-91), nameOnDocument: 'Arjun Test' }),
      checked('diagnosis', 'diagnosis', { text: 'Routine check-up, no concerns' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'arjun-checkup.pdf' },
  });
  w.healthProfiles.push({ patientProfileId: apid, heightCm: '176', heightUnit: 'cm', bloodGroup: 'A_POS', allergyStatus: 'NONE_KNOWN', unitWeight: 'kg' });
  addMeasurement(b, apid, { type: 'WEIGHT', valueText: '66.0', valueNum: '66.0', unit: 'kg', takenAt: at(-90, 4) });
  const arjunGrant = b.rng.uuid();
  const arjunOtp = new Date(arjunCreated.getTime() - 5 * MINUTE);
  w.grants.push({
    id: arjunGrant, patientProfileId: apid, granteeUserId: ashaId, role: 'GUARDIAN', accessLevel: 'FULL', alertLevel: 'CRITICAL_ONLY', status: 'ACTIVE',
    consentMethod: 'GUARDIAN_DECLARATION_OTP', consentOtpVerifiedAt: arjunOtp, consentNoticeVersion: SEED_NOTICE_VERSION, consentedByUserId: ashaId, grantedByUserId: ashaId,
    requestedAt: arjunOtp, consentedAt: arjunCreated, createdAt: arjunCreated, updatedAt: arjunCreated,
  });
  w.grantEvents.push({ id: b.rng.uuid(), grantId: arjunGrant, patientProfileId: apid, actorUserId: ashaId, event: 'CONSENTED', accessLevel: 'FULL', noticeVersion: SEED_NOTICE_VERSION, otpVerifiedAt: arjunOtp, createdAt: arjunCreated });
  w.audits.push({ id: b.rng.uuid(), userId: ashaId, action: 'CHILD_PROFILE_CREATED', resourceType: 'PROFILE_GRANT', resourceId: arjunGrant, createdAt: arjunCreated });

  // A request waiting for an unregistered number. Only a keyed hash and the masked form are stored; this hash is a
  // seed placeholder (not the app's key), so the invite shows as pending but never converts if that number signs up.
  w.profileInvites.push({
    id: b.rng.uuid(), kind: 'ADULT_MANAGE', inviterUserId: ashaId, patientProfileId: null,
    phoneHmac: crypto.createHash('sha256').update(`seed-invite:${PENDING_INVITE_PHONE}`).digest('hex'),
    phoneMasked: `${PENDING_INVITE_PHONE.slice(0, 3)} •••••${PENDING_INVITE_PHONE.slice(-4)}`,
    accessLevel: 'FULL', status: 'PENDING', grantId: null, expiresAt: at(6), createdAt: at(-1), updatedAt: at(-1),
  });
}
