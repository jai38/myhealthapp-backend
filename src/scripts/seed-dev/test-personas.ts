/**
 * Dev test-persona library: ready-made synthetic people on the reserved test numbers, so a tester can sign in as
 * someone with a specific shape of record. Pure: rows are added to the World, nothing is written here.
 *
 * Numbers: 00001 to 00099 are seeded people (00001 to 00007 are Asha, her family and the account states; 00010 to
 * 00016 are below). 00100 to 09999 are free for new sign-ups.
 *
 * Everything is synthetic ("X Test" names, "Testmed A 500 mg" medicines, "Testlab", "Testmed Clinic"). Doses follow
 * rules 14 and 15: only what the person recorded has an entry (taken, skipped or missed, each an explicit action); a
 * past dose with no entry is "Not confirmed", never presumed Taken or Missed. Records are seeded readings in the
 * right states, so the app opens every one of them with the AI off.
 *
 * - 00010 Neha Test: brand-new empty account, profile completed.
 * - 00011 Ramesh Test: 74, six active medicines with times, reminders on for some, a mixed last week of doses.
 * - 00012 Farida Test: type 2 diabetes, six months of sugar and BP readings, HbA1c reports with a flagged value.
 * - 00013 Vikram Test: a medicine allergy, a food intolerance and a not-sure reaction, with medicines that match.
 * - 00014 Sunita Test: records in every review state, plus a split file, restricted, bill, vaccination and hospital stay.
 * - 00015 Imran Test: guardian of Aarav (4) and Diya (12), with child medicines and vaccinations.
 * - 00016 Meera Test: a dependent of Imran turning 18 in 10 days; no account on 00016 until she claims it.
 */
import type { CatalogMedicine } from './catalog.js';
import type { DocFile, Patient, WorldBuilder } from './builder.js';
import { ASHA_TEST_PHONE, addCondition, addMeasurement, addRecord, checked, unchecked } from './asha-timeline.js';
import { SEED_NOTICE_VERSION } from './family.js';
import { DAY, HOUR, MINUTE, localDay, zonedToUtc } from './time.js';

export const TEST_PERSONA_PHONES = {
  neha: '+919999900010',
  ramesh: '+919999900011',
  farida: '+919999900012',
  vikram: '+919999900013',
  sunita: '+919999900014',
  imran: '+919999900015',
  /** The number Meera uses to claim her profile. No account exists on it until then. */
  meera: '+919999900016',
} as const;

const testMed = (key: string, written: string, generic: string, strength: string, form: CatalogMedicine['form']): CatalogMedicine => ({
  key, written, generic, strength, form, route: 'ORAL', frequencies: [], durations: [], instructions: [],
});

const TZ = 'Asia/Kolkata';

export function buildTestPersonas(b: WorldBuilder): void {
  const now = b.now;
  const w = b.world;
  const at = (days: number, hours = 0) => new Date(now.getTime() + days * DAY + hours * HOUR);
  const iso = (days: number, hours = 0) => at(days, hours).toISOString();
  const day = (days: number) => at(days).toISOString().slice(0, 10);
  const yearsAgo = (years: number, extraDays = 0) =>
    new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() - extraDays));

  /** A seeded person with a login on a test number, recently active. */
  const person = (slug: string, phone: string, fullName: string, dob: Date, gender: string, persona: string, covers: string[], createdDays = -200) => {
    const p = b.addUser({ slug, persona, covers, fullName, dob, gender, createdAt: at(createdDays), adherence: 'recorded-some' });
    const user = w.users.find((u) => u.id === p.info.userId);
    if (user) {
      user.phoneE164 = phone;
      user.phoneVerifiedAt = at(createdDays);
      user.lastActiveAt = at(-1);
    }
    return p;
  };

  // ------------------------------------------------------------------------------------------------ Neha (00010)
  person('neha-test', TEST_PERSONA_PHONES.neha, 'Neha Test', yearsAgo(27, 40), 'Female',
    'Brand-new account: profile completed, nothing else added',
    ['Every empty state on every screen', 'First medicine, first record, first reading']);

  // ------------------------------------------------------------------------------------------------ Ramesh (00011)
  const ramesh = person('ramesh-test', TEST_PERSONA_PHONES.ramesh, 'Ramesh Test', yearsAgo(74, 120), 'Male',
    '74, six active medicines with times, reminders on for some, a mixed last week of doses',
    ['Today list with many doses', 'Taken, Skipped, Missed and Not confirmed doses', 'Reminders on for some medicines and off for others'], -300);
  const rid = ramesh.info.profileId;
  const rmeds: Array<{ med: CatalogMedicine; frequency: string; times: string[]; remindersOn: boolean; instructions: string }> = [
    { med: testMed('ra', 'Testmed A 500 mg', 'Testmed A', '500 mg', 'TABLET'), frequency: '1-0-1', times: ['08:00', '20:00'], remindersOn: true, instructions: 'With food' },
    { med: testMed('rb', 'Testmed B 5 mg', 'Testmed B', '5 mg', 'TABLET'), frequency: '1-0-0', times: ['08:00'], remindersOn: true, instructions: 'Morning' },
    { med: testMed('rc', 'Testmed C 20 mg', 'Testmed C', '20 mg', 'TABLET'), frequency: '0-0-1', times: ['21:00'], remindersOn: true, instructions: 'At night' },
    { med: testMed('rd', 'Testmed D 75 mg', 'Testmed D', '75 mg', 'TABLET'), frequency: '0-1-0', times: ['14:00'], remindersOn: false, instructions: 'After lunch' },
    { med: testMed('re', 'Testmed E 40 mg', 'Testmed E', '40 mg', 'TABLET'), frequency: '1-0-0', times: ['07:30'], remindersOn: false, instructions: 'Before breakfast' },
    { med: testMed('rf', 'Testmed F 1 mg', 'Testmed F', '1 mg', 'TABLET'), frequency: '0-0-1', times: ['22:00'], remindersOn: false, instructions: 'At bedtime' },
  ];
  const courseIds: string[] = [];
  for (const m of rmeds) {
    const id = ramesh.addManualMedication({ med: m.med, frequency: m.frequency, instructions: m.instructions, start: at(-60), status: 'ACTIVE', reminderTimes: m.times });
    courseIds.push(id);
    const sched = w.schedules.find((s) => s.courseId === id);
    if (sched) sched.remindersOn = m.remindersOn;
  }
  // The builder's random doses are replaced by an exact last week: a taken, skipped or missed entry is something the
  // person did; a slot with no entry stays Not confirmed.
  const ids = new Set(courseIds);
  w.intakes = w.intakes.filter((i) => !ids.has(i.courseId as string));
  const today = localDay(now, TZ);
  rmeds.forEach((m, c) => {
    m.times.forEach((t, ti) => {
      for (let d = -7; d <= 0; d++) {
        const dayDate = new Date(today.getTime() + d * DAY);
        const scheduledAt = zonedToUtc(dayDate, t, TZ);
        if (scheduledAt.getTime() > now.getTime() - 30 * MINUTE) continue;
        const v = (((d + 7) * 3 + c * 2 + ti) % 10 + 10) % 10;
        if (v >= 8) continue; // no entry: Not confirmed
        const base = { id: b.rng.uuid(), courseId: courseIds[c]!, patientProfileId: rid, scheduledDate: dayDate, scheduledTime: t, occurredAt: scheduledAt };
        if (v <= 5) {
          const actualAt = new Date(scheduledAt.getTime() + 10 * MINUTE);
          w.intakes.push({ ...base, status: 'taken', actualAt, occurredAt: actualAt, createdAt: actualAt, updatedAt: actualAt });
        } else if (v === 6) {
          const when = new Date(scheduledAt.getTime() + 20 * MINUTE);
          w.intakes.push({ ...base, status: 'skipped', skipReason: 'FELT_UNWELL', createdAt: when, updatedAt: when });
        } else {
          const when = new Date(scheduledAt.getTime() + 4 * HOUR);
          w.intakes.push({ ...base, status: 'missed', createdAt: when <= now ? when : now, updatedAt: when <= now ? when : now });
        }
      }
    });
  });
  addCondition(b, rid, { name: 'Hypertension', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 20 });
  addCondition(b, rid, { name: 'Heart rhythm problem', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 6 });
  [[-14, '148', '92', '78'], [-10, '144', '90', '76'], [-5, '142', '88', '74'], [-1, '138', '86', '72']].forEach(([d, sys, dia, pulse]) =>
    addMeasurement(b, rid, { type: 'BLOOD_PRESSURE', valueText: `${sys}/${dia}`, valueNum: sys as string, valueNum2: dia as string, pulseText: pulse as string, pulseNum: pulse as string, unit: 'mmHg', takenAt: at(d as number, 0.5), context: 'Home' }));
  w.healthProfiles.push({ patientProfileId: rid, heightCm: '168', heightUnit: 'cm', bloodGroup: 'B_POS', allergyStatus: 'NONE_KNOWN' });

  // ------------------------------------------------------------------------------------------------ Farida (00012)
  const farida = person('farida-test', TEST_PERSONA_PHONES.farida, 'Farida Test', yearsAgo(58, 80), 'Female',
    'Type 2 diabetes: six months of sugar and BP readings, HbA1c reports with a flagged value',
    ['Blood sugar trend with Fasting and After meal timing', 'Blood pressure history', 'A flagged HbA1c result', 'Conditions list'], -400);
  const fid = farida.info.profileId;
  farida.addManualMedication({ med: testMed('fa', 'Testmed M 500 mg', 'Testmed M', '500 mg', 'TABLET'), frequency: '1-0-1', instructions: 'With meals', start: at(-180), status: 'ACTIVE', reminderTimes: ['08:30', '20:00'] });
  farida.addManualMedication({ med: testMed('fb', 'Testmed G 2 mg', 'Testmed G', '2 mg', 'TABLET'), frequency: '1-0-0', instructions: 'Before breakfast', start: at(-120), status: 'ACTIVE', reminderTimes: ['08:00'] });
  addCondition(b, fid, { name: 'Type 2 diabetes', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 9, sinceMonth: 3 });
  addCondition(b, fid, { name: 'Hypertension', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 5 });
  addCondition(b, fid, { name: 'Nerve pain in the feet', status: 'CURRENT', certainty: 'SUSPECTED', sinceYear: now.getUTCFullYear() });
  addCondition(b, fid, { name: 'Gestational diabetes', status: 'PAST', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 30, untilYear: now.getUTCFullYear() - 30 });
  for (let d = -180; d <= -1; d++) {
    const trend = Math.round(((d + 180) / 180) * 22); // slowly better over six months
    const noise = ((d * 37) % 23 + 23) % 23 - 11;
    // Fasting every morning at 06:30 India time.
    const fasting = 156 - trend + noise;
    addMeasurement(b, fid, { type: 'BLOOD_SUGAR', valueText: String(fasting), valueNum: String(fasting), unit: 'mg/dL', context: 'Fasting', takenAt: zonedToUtc(new Date(localDay(now, TZ).getTime() + d * DAY), '06:30', TZ) });
    if (d % 2 === 0) {
      const after = 214 - trend + noise * 2;
      addMeasurement(b, fid, { type: 'BLOOD_SUGAR', valueText: String(after), valueNum: String(after), unit: 'mg/dL', context: 'After meal', takenAt: zonedToUtc(new Date(localDay(now, TZ).getTime() + d * DAY), '14:30', TZ) });
    }
    if (d % 7 === 0) {
      const sys = 146 - Math.round(trend / 3) + (noise % 5);
      const dia = 92 - Math.round(trend / 6) + (noise % 3);
      addMeasurement(b, fid, { type: 'BLOOD_PRESSURE', valueText: `${sys}/${dia}`, valueNum: String(sys), valueNum2: String(dia), pulseText: '76', pulseNum: '76', unit: 'mmHg', takenAt: zonedToUtc(new Date(localDay(now, TZ).getTime() + d * DAY), '07:00', TZ), context: 'Home' });
    }
  }
  w.healthProfiles.push({ patientProfileId: fid, heightCm: '158', heightUnit: 'cm', bloodGroup: 'O_POS', allergyStatus: 'NONE_KNOWN', unitBloodSugar: 'mg/dL' });
  for (const [d, a1c, fg, prev] of [[-170, '8.9', '171', ''], [-12, '8.2', '149', '8.9']] as const) {
    addRecord(b, fid, farida.info.userId, {
      type: 'laboratory_report', title: `HbA1c report, ${day(d).slice(0, 7)}`, uploadedAt: iso(d + 1),
      items: [
        checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Farida Test', collectedDate: day(d), reportedDate: day(d + 1) }),
        checked('results', 'result', { testName: 'HbA1c', result: a1c, unit: '%', referenceRange: '4.0 - 5.6', flag: 'H', ...(prev ? { previousValue: prev } : {}) }),
        checked('results', 'result', { testName: 'Fasting glucose', result: fg, unit: 'mg/dL', referenceRange: '70 - 100', flag: 'H' }),
      ],
      file: { kind: 'pdf', heading: 'Testlab', name: `hba1c-${day(d)}.pdf` },
    });
  }

  // ------------------------------------------------------------------------------------------------ Vikram (00013)
  const vikram = person('vikram-test', TEST_PERSONA_PHONES.vikram, 'Vikram Test', yearsAgo(41, 200), 'Male',
    'Three kinds of allergy entry, with active medicines that match, so the medicine warnings fire',
    ['A confirmed severe medicine allergy matching an active medicine', 'A food intolerance', 'A not-sure reaction matching another medicine', 'Emergency card allergies'], -250);
  const vid = vikram.info.profileId;
  vikram.addManualMedication({ med: testMed('va', 'Testmed P 250 mg', 'Testmed P', '250 mg', 'CAPSULE'), frequency: '1-0-1', instructions: 'After food', start: at(-3), status: 'ACTIVE', reminderTimes: ['09:00', '21:00'] });
  vikram.addManualMedication({ med: testMed('vb', 'Testmed Q syrup', 'Testmed Q', '5 mg/5 ml', 'SYRUP'), frequency: '0-0-1', instructions: '10 ml', start: at(-2), status: 'ACTIVE', reminderTimes: ['21:30'] });
  vikram.addManualMedication({ med: testMed('vc', 'Testmed R 10 mg', 'Testmed R', '10 mg', 'TABLET'), frequency: '1-0-0', instructions: 'Morning', start: at(-90), status: 'ACTIVE', reminderTimes: ['08:00'] });
  w.healthProfiles.push({ patientProfileId: vid, heightCm: '175', heightUnit: 'cm', bloodGroup: 'A_POS', allergyStatus: 'HAS_ALLERGIES' });
  const allergy = (allergen: string, f: { category: 'MEDICINE' | 'FOOD'; kind: 'ALLERGY' | 'SIDE_EFFECT' | 'NOT_SURE'; certainty: 'CONFIRMED' | 'SUSPECTED'; certaintySet: boolean; severity: 'MILD' | 'MODERATE' | 'SEVERE' | 'NOT_SURE'; what: string; days: number }) => {
    const id = b.rng.uuid();
    w.allergies.push({ id, patientProfileId: vid, allergenAsTyped: allergen, matchedName: allergen, category: f.category, kind: f.kind, certainty: f.certainty, certaintySet: f.certaintySet, severity: f.severity, source: 'ADDED_BY_YOU', createdAt: at(f.days), updatedAt: at(f.days) });
    w.allergyReactions.push({ id: b.rng.uuid(), allergyId: id, patientProfileId: vid, whatHappened: f.what, severity: f.severity, whenYear: now.getUTCFullYear() - 6, whatWasDone: 'STOPPED_IT', createdAt: at(f.days) });
  };
  allergy('Testmed P', { category: 'MEDICINE', kind: 'ALLERGY', certainty: 'CONFIRMED', certaintySet: true, severity: 'SEVERE', what: 'Swelling of the face and hives', days: -200 });
  allergy('Lactose', { category: 'FOOD', kind: 'SIDE_EFFECT', certainty: 'CONFIRMED', certaintySet: true, severity: 'MILD', what: 'Stomach cramps after milk', days: -190 });
  allergy('Testmed Q', { category: 'MEDICINE', kind: 'NOT_SURE', certainty: 'SUSPECTED', certaintySet: false, severity: 'NOT_SURE', what: 'Felt dizzy, not sure it was the medicine', days: -180 });
  w.emergencyCardSettings.push({ patientProfileId: vid, showGender: true, includeNotSureConditions: true });
  w.emergencyContacts.push({ patientProfileId: vid, name: 'Asha Test', relationship: 'Friend', phoneE164: ASHA_TEST_PHONE });

  // ------------------------------------------------------------------------------------------------ Sunita (00014)
  const sunita = person('sunita-test', TEST_PERSONA_PHONES.sunita, 'Sunita Test', yearsAgo(46, 15), 'Female',
    'Documents in every review state: unread, read and unchecked, partly checked, verified, a split file, restricted, bill, vaccination card, hospital stay',
    ['Records to review list', 'Opening each document with the AI off', 'A mixed file already split in two', 'A restricted genetic report'], -150);
  const sid = sunita.info.profileId;
  const suid = sunita.info.userId;
  sunita.addManualMedication({ med: testMed('sa', 'Testmed T 25 mcg', 'Testmed T', '25 mcg', 'TABLET'), frequency: '1-0-0', instructions: 'Empty stomach', start: at(-100), status: 'ACTIVE', reminderTimes: ['06:30'] });

  // 1. Unread: just uploaded, no type and no reading. With the AI off the person types the details.
  const unreadDoc = b.rng.uuid();
  const unreadAt = at(0, -2);
  w.documents.push({ id: unreadDoc, patientProfileId: sid, storageKey: `documents/${sid}/${b.rng.uuid()}`, originalFilename: 'IMG_unread_scan.png', mimeType: 'image/png', fileSizeBytes: 0, sha256Checksum: '', status: 'CONFIRMED', pageCount: null, imageWidth: 0, imageHeight: 0, uploadedAt: unreadAt, updatedAt: unreadAt });
  const unreadFile: DocFile = { kind: 'png', heading: 'Testmed Clinic', lines: ['Uploaded, not read yet'], pages: 1 };
  w.files.set(unreadDoc, unreadFile);
  const unreadRecord = b.rng.uuid();
  w.healthRecords.push({ id: unreadRecord, patientProfileId: sid, verificationStatus: 'unverified', createdByUserId: suid, createdAt: unreadAt, updatedAt: unreadAt });
  w.healthRecordPages.push({ id: b.rng.uuid(), recordId: unreadRecord, patientProfileId: sid, documentId: unreadDoc, position: 1, isSplitCopy: false, createdAt: unreadAt });

  // 2. Read, nothing checked yet.
  addRecord(b, sid, suid, {
    type: 'consultation', title: null, uploadedAt: iso(-2),
    items: [
      unchecked('details', 'details', { doctorName: 'Dr. B. Test', clinicName: 'Testmed Clinic', visitDate: day(-3), nameOnDocument: 'Sunita Test' }),
      unchecked('diagnosis', 'diagnosis', { text: 'Seasonal allergy, review if not better' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_unchecked_visit.png' },
  });
  // 3. Partly checked.
  addRecord(b, sid, suid, {
    type: 'laboratory_report', title: 'Thyroid panel', uploadedAt: iso(-8),
    items: [
      checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Sunita Test', collectedDate: day(-9), reportedDate: day(-8) }),
      checked('results', 'result', { testName: 'TSH', result: '5.8', unit: 'mIU/L', referenceRange: '0.4 - 4.0', flag: 'H' }),
      unchecked('results', 'result', { testName: 'Free T4', result: '1.1', unit: 'ng/dL', referenceRange: '0.8 - 1.8' }),
      unchecked('results', 'result', { testName: 'Free T3', result: '3.0', unit: 'pg/mL', referenceRange: '2.3 - 4.2' }),
    ],
    file: { kind: 'pdf', heading: 'Testlab', name: 'thyroid-panel.pdf' },
  });
  // 4. Verified.
  addRecord(b, sid, suid, {
    type: 'consultation', title: 'Thyroid follow-up', uploadedAt: iso(-60),
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: day(-61), nameOnDocument: 'Sunita Test' }),
      checked('diagnosis', 'diagnosis', { text: 'Hypothyroidism, dose unchanged' }),
      checked('medicines', 'medicine', { medicineName: 'Testmed T 25 mcg', strength: '25 mcg', frequency: '1-0-0', duration: 'continue' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'thyroid-followup.pdf' },
  });
  // 5. A mixed file (one 3-page PDF) already split in two: pages 1 to 2 a lab report, page 3 a consultation.
  const mixedAt = iso(-20);
  const mixedParent = addRecord(b, sid, suid, {
    type: 'other_document', title: 'Mixed scan', uploadedAt: mixedAt, items: [],
    file: { kind: 'pdf', heading: 'Mixed scan', name: 'mixed-scan.pdf', pages: 3 },
  });
  const mixedDoc = w.healthRecordPages.find((p) => p.recordId === mixedParent)!.documentId as string;
  const parentRow = w.healthRecords.find((r) => r.id === mixedParent);
  if (parentRow) parentRow.deletedAt = new Date(new Date(mixedAt).getTime() + 5 * MINUTE);
  const parentReading = w.readings.find((r) => r.recordId === mixedParent);
  if (parentReading) parentReading.mixedSegments = [{ fromPage: 1, toPage: 2, type: 'laboratory_report' }, { fromPage: 3, toPage: 3, type: 'consultation' }];
  const splitFile = { kind: 'pdf' as const, heading: 'Mixed scan', name: 'mixed-scan.pdf' };
  addRecord(b, sid, suid, {
    type: 'laboratory_report', title: 'Lipid profile (from a mixed scan)', uploadedAt: mixedAt,
    splitOf: { parentRecordId: mixedParent, documentId: mixedDoc, pdfPageFrom: 1, pdfPageTo: 2 },
    items: [
      checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Sunita Test', collectedDate: day(-22), reportedDate: day(-21) }),
      checked('results', 'result', { testName: 'Total cholesterol', result: '212', unit: 'mg/dL', referenceRange: '< 200', flag: 'H' }),
    ],
    file: splitFile,
  });
  addRecord(b, sid, suid, {
    type: 'consultation', title: 'Review visit (from a mixed scan)', uploadedAt: mixedAt,
    splitOf: { parentRecordId: mixedParent, documentId: mixedDoc, pdfPageFrom: 3, pdfPageTo: 3 },
    items: [
      checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: day(-22), nameOnDocument: 'Sunita Test' }),
      unchecked('diagnosis', 'diagnosis', { text: 'Cholesterol a little high, diet advice' }),
    ],
    file: splitFile,
  });
  // 6. Restricted genetic report: typed by the person, no date, not read.
  addRecord(b, sid, suid, {
    type: 'genetic_report', title: null, uploadedAt: iso(-30), restricted: true,
    items: [{ group: 'details', kind: 'details', state: 'added_by_you', fields: { nameOnDocument: 'Sunita Test', laboratory: 'Testlab', testName: 'Synthetic panel', reportType: 'Genetic report' } }],
    file: { kind: 'pdf', heading: 'Testlab', name: 'genetic-report.pdf' },
  });
  // 7. A bill.
  addRecord(b, sid, suid, {
    type: 'medical_bill', title: 'Clinic bill', uploadedAt: iso(-25),
    items: [
      checked('details', 'details', { providerName: 'Testmed Clinic', billDate: day(-26), nameOnDocument: 'Sunita Test', billNumber: 'TB-0014' }),
      checked('amounts', 'total', { label: 'Total', amount: '1250' }),
    ],
    file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_bill.png' },
  });
  // 8. A vaccination card.
  addRecord(b, sid, suid, {
    type: 'vaccination', title: 'Vaccination card', uploadedAt: iso(-90),
    items: [
      checked('details', 'details', { nameOnDocument: 'Sunita Test', issuer: 'Testmed Clinic', documentDate: day(-91), certificateType: 'Vaccination card' }),
      checked('doses', 'dose', { vaccineName: 'Tetanus booster', dateGiven: day(-400), doseLabel: 'Booster' }),
      checked('doses', 'dose', { vaccineName: 'Influenza', dateGiven: day(-91), doseLabel: 'Annual' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'vaccination-card.pdf' },
  });
  // 9. A hospital stay.
  addRecord(b, sid, suid, {
    type: 'hospitalization', title: 'Testmed Hospital stay', uploadedAt: iso(-120),
    items: [
      checked('details', 'details', { hospitalName: 'Testmed Hospital', admissionDate: day(-130), dischargeDate: day(-126), treatingDoctor: 'Dr. A. Test', nameOnDocument: 'Sunita Test', summaryType: 'Discharge summary' }),
      checked('diagnoses', 'diagnosis', { text: 'Acute appendicitis' }),
      checked('procedures', 'procedure', { name: 'Appendectomy', date: day(-129) }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Hospital', name: 'discharge-summary.pdf', pages: 2 },
  });
  addCondition(b, sid, { name: 'Hypothyroidism', status: 'CURRENT', certainty: 'CONFIRMED', sinceYear: now.getUTCFullYear() - 7 });
  w.healthProfiles.push({ patientProfileId: sid, heightCm: '160', heightUnit: 'cm', bloodGroup: 'AB_POS', allergyStatus: 'NONE_KNOWN' });

  // ------------------------------------------------------------------------------------------------ Imran (00015) and his dependents
  const imran = person('imran-test', TEST_PERSONA_PHONES.imran, 'Imran Test', yearsAgo(39, 60), 'Male',
    'Guardian of two children (4 and 12) and of Meera, with child medicines and vaccinations',
    ['Switching between his own and his children\'s profiles', 'Child medicines and vaccination cards', 'Guardian access ending at a handover'], -300);
  const imranId = imran.info.userId;
  const guardianGrant = (pid: string, createdAt: Date, alertLevel: 'ALL' | 'CRITICAL_ONLY') => {
    const grantId = b.rng.uuid();
    const otpAt = new Date(createdAt.getTime() - 5 * MINUTE);
    w.grants.push({
      id: grantId, patientProfileId: pid, granteeUserId: imranId, role: 'GUARDIAN', accessLevel: 'FULL', alertLevel, status: 'ACTIVE',
      consentMethod: 'GUARDIAN_DECLARATION_OTP', consentOtpVerifiedAt: otpAt, consentNoticeVersion: SEED_NOTICE_VERSION, consentedByUserId: imranId, grantedByUserId: imranId,
      requestedAt: otpAt, consentedAt: createdAt, createdAt, updatedAt: createdAt,
    });
    w.grantEvents.push({ id: b.rng.uuid(), grantId, patientProfileId: pid, actorUserId: imranId, event: 'CONSENTED', accessLevel: 'FULL', noticeVersion: SEED_NOTICE_VERSION, otpVerifiedAt: otpAt, createdAt });
    w.audits.push({ id: b.rng.uuid(), userId: imranId, action: 'CHILD_PROFILE_CREATED', resourceType: 'PROFILE_GRANT', resourceId: grantId, createdAt });
  };
  const child = (slug: string, name: string, gender: string, dob: Date, persona: string, covers: string[], createdDays: number, alert: 'ALL' | 'CRITICAL_ONLY') => {
    const created = at(createdDays);
    const c = b.addDependent({ slug, persona, covers, fullName: name, dob, gender, createdAt: created, guardianUserId: imranId });
    guardianGrant(c.info.profileId, created, alert);
    return c;
  };
  const aarav = child('aarav-test', 'Aarav Test', 'Male', yearsAgo(4, 100), 'Imran\'s son, 4: drops twice a day and an early-childhood vaccination card',
    ['A toddler profile', 'Drops with reminders', 'Vaccination schedule for a young child'], -150, 'ALL');
  aarav.addManualMedication({ med: testMed('ia', 'Testmed V drops', 'Testmed V', '400 IU/ml', 'DROPS'), frequency: '1-0-1', instructions: '5 drops, after food', start: at(-20), status: 'ACTIVE', reminderTimes: ['09:00', '19:00'] });
  addRecord(b, aarav.info.profileId, imranId, {
    type: 'vaccination', title: 'Vaccination card', uploadedAt: iso(-60),
    items: [
      checked('details', 'details', { nameOnDocument: 'Aarav Test', issuer: 'Testmed Clinic', documentDate: day(-61), certificateType: 'Vaccination card' }),
      checked('doses', 'dose', { vaccineName: 'BCG', dateGiven: day(-1455), doseLabel: 'Birth dose' }),
      checked('doses', 'dose', { vaccineName: 'OPV', dateGiven: day(-1380), doseLabel: 'Dose 1' }),
      checked('doses', 'dose', { vaccineName: 'DTP', dateGiven: day(-1380), doseLabel: 'Dose 1' }),
      checked('doses', 'dose', { vaccineName: 'MMR', dateGiven: day(-1090), doseLabel: 'Dose 1' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'aarav-vaccination-card.pdf' },
  });
  w.healthProfiles.push({ patientProfileId: aarav.info.profileId, heightCm: '102', heightUnit: 'cm', bloodGroup: 'A_POS', allergyStatus: 'NONE_KNOWN', unitWeight: 'kg' });
  addMeasurement(b, aarav.info.profileId, { type: 'WEIGHT', valueText: '16.2', valueNum: '16.2', unit: 'kg', takenAt: at(-30, 4) });

  const diya = child('diya-test', 'Diya Test', 'Female', yearsAgo(12, 50), 'Imran\'s daughter, 12: a course of syrup and a school vaccination card',
    ['A pre-teen profile', 'A short medicine course', 'Booster vaccinations'], -200, 'ALL');
  diya.addManualMedication({ med: testMed('ib', 'Testmed W syrup', 'Testmed W', '125 mg/5 ml', 'SYRUP'), frequency: '1-0-1', instructions: '5 ml, after food', start: at(-3), status: 'ACTIVE', reminderTimes: ['08:00', '20:00'] });
  addRecord(b, diya.info.profileId, imranId, {
    type: 'vaccination', title: 'Vaccination card', uploadedAt: iso(-45),
    items: [
      checked('details', 'details', { nameOnDocument: 'Diya Test', issuer: 'Testmed Clinic', documentDate: day(-46), certificateType: 'Vaccination card' }),
      checked('doses', 'dose', { vaccineName: 'MMR', dateGiven: day(-3500), doseLabel: 'Dose 2' }),
      checked('doses', 'dose', { vaccineName: 'DTP booster', dateGiven: day(-2400), doseLabel: 'Booster 1' }),
      checked('doses', 'dose', { vaccineName: 'Typhoid conjugate', dateGiven: day(-46), doseLabel: 'Single dose' }),
    ],
    file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'diya-vaccination-card.pdf' },
  });
  w.healthProfiles.push({ patientProfileId: diya.info.profileId, heightCm: '149', heightUnit: 'cm', bloodGroup: 'B_POS', allergyStatus: 'NONE_KNOWN', unitWeight: 'kg' });
  addMeasurement(b, diya.info.profileId, { type: 'WEIGHT', valueText: '40.5', valueNum: '40.5', unit: 'kg', takenAt: at(-20, 4) });

  // ------------------------------------------------------------------------------------------------ Meera (00016)
  // Born 18 years ago plus 10 days: she turns 18 in 10 days, so the handover (open from 30 days before) can be started.
  const meeraDob = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate() + 10));
  const meera = child('meera-test', 'Meera Test', 'Female', meeraDob, 'Imran\'s daughter, turning 18 in 10 days: the handover window is open; claim from +91 99999 00016',
    ['Start handover shows the one-time code', 'Claiming from her own number', 'Guardian access ends at the handover'], -500, 'CRITICAL_ONLY');
  meera.addManualMedication({ med: testMed('ic', 'Testmed X 10 mg', 'Testmed X', '10 mg', 'TABLET'), frequency: '0-0-1', instructions: 'At night', start: at(-40), status: 'ACTIVE', reminderTimes: ['21:00'] });
  w.healthProfiles.push({ patientProfileId: meera.info.profileId, heightCm: '163', heightUnit: 'cm', bloodGroup: 'O_POS', allergyStatus: 'NONE_KNOWN', unitWeight: 'kg' });
}

export type { Patient };
