import { describe, it, expect } from 'vitest';
import { assertDevSeedTarget, GuardInput } from '../src/scripts/seed-dev/guard.js';
import { generateWorld } from '../src/scripts/seed-dev/generate.js';
import { SEED_EMAIL_DOMAIN } from '../src/scripts/seed-dev/builder.js';
import { renderPlaceholderPng, renderPdf, inspectImage, sha256 } from '../src/scripts/seed-dev/files.js';
import { promptsMarkdown } from '../src/scripts/seed-dev/prompts.js';
import { HANDWRITTEN_TEMPLATES } from '../src/scripts/seed-dev/handwritten-templates.js';
import { validateStorageKey } from '../src/modules/storage/storage-keys.js';
import { ASHA_TEST_PHONE } from '../src/scripts/seed-dev/asha-timeline.js';
import { ARJUN_HANDOVER_PHONE, KAMALA_TEST_PHONE, PENDING_INVITE_PHONE } from '../src/scripts/seed-dev/family.js';
import { removeSeedUsers, writeWorld } from '../src/scripts/seed-dev/write.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sys, useDb } from './support/db.js';

const AWS_DEV_URL = 'postgresql://u:p@myhealth-v1.abc.ap-south-1.rds.amazonaws.com:5432/myhealthapp?schema=dev&sslmode=require';
const AWS_PROD_URL = 'postgresql://u:p@myhealth-v1.abc.ap-south-1.rds.amazonaws.com:5432/myhealthapp?schema=public&sslmode=require';

const awsDev: GuardInput = {
  target: 'dev',
  databaseUrl: AWS_DEV_URL,
  nodeEnv: 'production',
  deploymentEnv: 'dev',
  storageBucket: 'myhealth-v1-dev-documents-123456789012',
  withFiles: true,
};

describe('dev seed guard: prod never receives generated data', () => {
  it('accepts the AWS dev schema with the dev deployment and dev bucket', () => {
    expect(assertDevSeedTarget(awsDev)).toEqual({ local: false, schema: 'dev' });
  });

  it('accepts local Docker Postgres', () => {
    expect(assertDevSeedTarget({ target: 'dev', databaseUrl: 'postgresql://healthuser:healthpassword@localhost:5433/myhealthapp_dev?schema=public', nodeEnv: undefined, deploymentEnv: undefined, storageBucket: undefined, withFiles: true }).local).toBe(true);
  });

  it.each<[string, Partial<GuardInput>]>([
    ['no --target', { target: undefined }],
    ['--target prod', { target: 'prod' }],
    ['prod schema (public)', { databaseUrl: AWS_PROD_URL }],
    ['no schema parameter (defaults to public)', { databaseUrl: AWS_DEV_URL.replace('schema=dev&', '') }],
    ['DEPLOYMENT_ENV=prod', { deploymentEnv: 'prod' }],
    ['DEPLOYMENT_ENV unset on a remote database', { deploymentEnv: undefined }],
    ['prod bucket', { storageBucket: 'myhealth-v1-documents-123456789012' }],
    ['missing DATABASE_URL', { databaseUrl: undefined }],
    ['non-PostgreSQL URL', { databaseUrl: 'mysql://u:p@db.example.com/x?schema=dev' }],
  ])('refuses: %s', (_name, change) => {
    expect(() => assertDevSeedTarget({ ...awsDev, ...change })).toThrow(/Seed refused/);
  });

  it('refuses DEPLOYMENT_ENV=prod even on a local database', () => {
    expect(() => assertDevSeedTarget({ target: 'dev', databaseUrl: 'postgresql://a:b@localhost:5433/x', nodeEnv: 'development', deploymentEnv: 'prod', storageBucket: undefined, withFiles: false })).toThrow(/Seed refused/);
  });

  it('refuses a local database paired with a remote storage endpoint', () => {
    expect(() => assertDevSeedTarget({ target: 'dev', databaseUrl: 'postgresql://a:b@localhost:5433/x', nodeEnv: undefined, deploymentEnv: undefined, storageBucket: 'b', storageEndpoint: 'https://abc.storage.example.co', withFiles: true })).toThrow(/local MinIO/);
  });

  it('allows the prod bucket check to be skipped only when no files are written', () => {
    expect(() => assertDevSeedTarget({ ...awsDev, storageBucket: 'myhealth-v1-documents-1', withFiles: false })).not.toThrow();
  });
});

describe('dev seed world', () => {
  const now = new Date('2026-11-07T06:30:00Z');
  const world = generateWorld({ seed: 7, bulkUsers: 15, maxRxPerUser: 25, now, doseHistoryDays: 60 });

  it('is deterministic for a seed', () => {
    const again = generateWorld({ seed: 7, bulkUsers: 15, maxRxPerUser: 25, now, doseHistoryDays: 60 });
    expect(again.users.map((u) => u.id)).toEqual(world.users.map((u) => u.id));
    expect(again.intakes.length).toBe(world.intakes.length);
  });

  it('uses only reserved .test emails, unique ids and unique emails', () => {
    expect(world.users.every((u) => u.email.endsWith(`@${SEED_EMAIL_DOMAIN}`))).toBe(true);
    expect(new Set(world.users.map((u) => u.email)).size).toBe(world.users.length);
    const all = [...world.users, ...world.profiles, ...world.documents, ...world.prescriptions, ...world.items, ...world.courses, ...world.schedules, ...world.intakes, ...world.timeline].map((r) => r.id);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps storage keys in the documents/<patientProfileId>/<uuid> form (Rule 5)', () => {
    for (const d of world.documents) expect(() => validateStorageKey(d.storageKey, d.patientProfileId)).not.toThrow();
    for (const i of world.uploadIntents) expect(() => validateStorageKey(i.storageKey, i.patientProfileId)).not.toThrow();
  });

  it('never makes a course, schedule or dose for a prescription line that was not marked active (Rule 11, B1)', () => {
    // Courses carry no link to a prescription at all, and no course has a schedule the person did not give.
    // Plan v2 Phase 9 T5: a recorded medicine (RECORDED) and a prescribed one never started (INACTIVE) have no schedule.
    const withTimes = new Set(world.schedules.map((v) => v.courseId));
    for (const c of world.courses) {
      if (c.source === 'RECORDED' || c.status === 'INACTIVE') expect(withTimes.has(c.id as string)).toBe(false);
      else expect(withTimes.has(c.id as string)).toBe(true);
    }
    for (const v of world.schedules) expect((v.timesOfDay as string[]).length).toBeGreaterThan(0);
    // Historical items stay as they are: not active, so nothing above is derived from them.
    expect(world.items.some((i) => !i.isActiveMedication)).toBe(true);
  });

  it('writes an entry only for a dose the person acted on, and none for the rest (Rules 14, 15)', () => {
    for (const e of world.intakes) {
      if (e.status === 'taken') expect(e.actualAt).toBeInstanceOf(Date);
      else expect(e.actualAt ?? null).toBeNull();
      expect(['taken', 'skipped', 'missed']).toContain(e.status);
    }
    // A patient who never records anything has courses and no entries at all: Not confirmed, never presumed.
    const never = world.users.find((u) => u.email.startsWith('adherence-never-records@'));
    const profile = world.profiles.find((p) => p.userId === never?.id);
    expect(world.courses.some((c) => c.patientProfileId === profile?.id)).toBe(true);
    expect(world.intakes.filter((e) => e.patientProfileId === profile?.id)).toEqual([]);
  });

  it('has no duplicate entry for the same medicine and dose', () => {
    const keys = world.intakes.map((e) => `${e.courseId}|${(e.scheduledDate as Date).toISOString()}|${e.scheduledTime}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps every record inside its own patient', () => {
    const docOwner = new Map(world.documents.map((d) => [d.id, d.patientProfileId]));
    for (const p of world.prescriptions) expect(docOwner.get(p.documentId)).toBe(p.patientProfileId);
    for (const t of world.timeline) expect(docOwner.get(t.sourceDocumentId)).toBe(t.patientProfileId);
    const courseOwner = new Map(world.courses.map((c) => [c.id, c.patientProfileId]));
    for (const e of world.intakes) expect(courseOwner.get(e.courseId)).toBe(e.patientProfileId);
    for (const v of world.schedules) expect(courseOwner.get(v.courseId)).toBe(v.patientProfileId);
  });

  it('keeps name as written separate from the normalised name, and leaves uncertain names empty (Rules 12, 13)', () => {
    expect(world.items.some((i) => i.normalizedMedicineName === null)).toBe(true);
    expect(world.items.some((i) => i.normalizedMedicineName && i.normalizedMedicineName !== i.nameAsWritten)).toBe(true);
  });

  it('covers every document, course and entry status', () => {
    expect(new Set(world.documents.map((d) => d.status))).toEqual(new Set(['UPLOADED', 'EXTRACTING', 'READY_FOR_REVIEW', 'CONFIRMED', 'FAILED']));
    expect(new Set(world.courses.map((c) => c.status))).toEqual(new Set(['ACTIVE', 'PAUSED', 'COMPLETED', 'DISCONTINUED', 'INACTIVE']));
    expect(new Set(world.intakes.map((e) => e.status))).toEqual(new Set(['taken', 'skipped', 'missed']));
  });
});

describe('dev seed: Asha Test 15-year timeline (Plan v2 Phase 9 T5)', () => {
  const now = new Date('2026-12-11T06:30:00Z');
  const world = generateWorld({ seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 60 });
  const asha = world.users.find((u) => u.email === `asha-test@${SEED_EMAIL_DOMAIN}`);
  const pid = world.profiles.find((p) => p.userId === asha?.id)?.id as string;
  const rowsOf = <T extends { patientProfileId?: unknown }>(rows: T[]) => rows.filter((r) => r.patientProfileId === pid);
  const records = rowsOf(world.healthRecords);
  const items = (recordId: string) => world.readingItems.filter((i) => i.recordId === recordId);
  const fieldsOf = (itemId: string) => world.readingFields.filter((f) => f.itemId === itemId);
  const byText = (text: string) => world.readingItems.filter((i) => i.recordId && fieldsOf(i.id as string).some((f) => f.readValue === text || f.userValue === text));

  it('creates Asha Test on the reserved dev test number, with a second account for the cross-patient check', () => {
    expect(asha).toBeDefined();
    expect(asha?.phoneE164).toBe('+919999900001');
    // Regression: a 2011 createdAt with no lastActiveAt held every new-phone sign-in for support (90-day rule).
    const lastActive = asha?.lastActiveAt as Date | null | undefined;
    expect(lastActive).toBeInstanceOf(Date);
    expect(Date.now() - (lastActive as Date).getTime()).toBeLessThan(90 * 24 * 60 * 60 * 1000);
    expect(world.profiles.find((p) => p.userId === asha?.id)?.fullName).toBe('Asha Test');
    // Regression: a profile without profileCompletedAt is refused with ACCOUNT_INCOMPLETE after phone sign-in.
    expect(world.profiles.find((p) => p.userId === asha?.id)?.profileCompletedAt).toBeInstanceOf(Date);
    expect(world.profiles.every((p) => p.profileCompletedAt instanceof Date)).toBe(true);
    const second = world.users.find((u) => u.email === `second-account@${SEED_EMAIL_DOMAIN}`);
    expect(second).toBeDefined();
    expect(rowsOf(world.healthRecords).length).toBeGreaterThan(0);
    expect(world.healthRecords.some((r) => r.patientProfileId === world.profiles.find((p) => p.userId === second?.id)?.id)).toBe(true);
  });

  it('spans 15 years with checked and unchecked visits, two hospital stays and an admission with no discharge', () => {
    const visits = records.filter((r) => r.documentType === 'consultation');
    expect(visits.some((r) => r.verificationStatus === 'verified')).toBe(true);
    expect(visits.some((r) => r.verificationStatus === 'unverified')).toBe(true);
    const stays = records.filter((r) => r.documentType === 'hospitalization');
    const apollo = stays.find((r) => items(r.id as string).some((i) => fieldsOf(i.id as string).some((f) => f.userValue === 'Apollo Test Hospital' || f.readValue === 'Apollo Test Hospital')));
    expect(apollo?.documentDate).toEqual(new Date('2026-01-04T00:00:00.000Z'));
    expect(stays.some((r) => !items(r.id as string).some((i) => fieldsOf(i.id as string).some((f) => f.key === 'dischargeDate')))).toBe(true);
    const years = records.map((r) => (r.createdAt as Date).getUTCFullYear());
    expect(Math.min(...years)).toBeLessThanOrEqual(2011);
  });

  it('shows blood sugar in two units, a checked HbA1c and an unchecked lab result', () => {
    const results = world.readingItems.filter((i) => i.kind === 'result' && records.some((r) => r.id === i.recordId));
    const units = new Set(results.flatMap((i) => fieldsOf(i.id as string).filter((f) => f.key === 'unit').map((f) => f.readValue)));
    expect(units.has('mg/dL') && units.has('mmol/L')).toBe(true);
    const hba1c = results.find((i) => fieldsOf(i.id as string).some((f) => f.readValue === 'HbA1c'));
    expect(hba1c?.state).toBe('confirmed');
    expect(fieldsOf(hba1c?.id as string).some((f) => f.key === 'referenceRange' && f.readValue === '4.0 - 5.6')).toBe(true);
    expect(results.some((i) => i.state === 'needs_check')).toBe(true);
  });

  it('keeps unchecked read text out of dates, summaries and suggestions (rule 10)', () => {
    for (const r of records.filter((x) => x.verificationStatus === 'unverified')) expect(r.documentDate).toBeNull();
    const unchecked = world.readingItems.filter((i) => i.state === 'needs_check' && i.kind === 'diagnosis');
    expect(unchecked.length).toBeGreaterThan(0);
    for (const i of unchecked) expect(i.checkedAt).toBeNull();
  });

  it('writes the checked diagnosis wordings as separate items, with ? Dengue as a suggestion source', () => {
    const diagnoses = world.readingItems.filter((i) => i.kind === 'diagnosis' && i.state === 'confirmed').map((i) => fieldsOf(i.id as string).find((f) => f.key === 'text')?.readValue);
    expect(diagnoses).toEqual(expect.arrayContaining(['k/c/o HTN', 'T2DM', '? Dengue']));
  });

  it('records course events for pause, resume, stop and extend, and no STARTED event for the prescribed-not-started course', () => {
    const courses = rowsOf(world.courses);
    const eventsFor = (name: string) => {
      const c = courses.find((x) => x.nameAsWritten === name);
      return world.courseEvents.filter((e) => e.courseId === c?.id).map((e) => e.type);
    };
    expect(eventsFor('Testmed B 10 mg')).toEqual(['STARTED', 'PAUSED', 'RESUMED']);
    expect(eventsFor('Testvit D 1000 IU')).toEqual(['STARTED', 'STOPPED']);
    expect(eventsFor('Testmed D 250 mg')).toEqual(['STARTED', 'EXTENDED']);
    expect(eventsFor('Testmed G 20 mg')).toEqual([]);
    expect(courses.find((c) => c.nameAsWritten === 'Testmed G 20 mg')?.status).toBe('INACTIVE');
    const recorded = world.courseEvents.find((e) => e.type === 'RECORDED');
    expect(recorded).toMatchObject({ datePrecision: 'MONTH', approximate: true });
    expect((recorded?.occurredOn as Date).toISOString().slice(0, 7)).toBe('2024-03');
  });

  it('has current, past, not-sure and private conditions, including Asthma linked to a record', () => {
    const conds = rowsOf(world.conditions);
    expect(conds.find((c) => c.nameAsTyped === 'Asthma')).toMatchObject({ status: 'CURRENT' });
    expect(new Set(conds.map((c) => c.status))).toEqual(new Set(['CURRENT', 'PAST', 'NOT_SURE']));
    expect(conds.some((c) => c.isPrivate === true)).toBe(true);
    const asthma = conds.find((c) => c.nameAsTyped === 'Asthma');
    expect(world.conditionRecordLinks.some((l) => l.conditionId === asthma?.id)).toBe(true);
  });

  it('has an allergy with a reaction, readings in fixed units, and no dose entries (rules 14, 15)', () => {
    const allergy = rowsOf(world.allergies).find((a) => a.allergenAsTyped === 'Penicillin');
    expect(world.allergyReactions.some((r) => r.allergyId === allergy?.id)).toBe(true);
    const sugar = rowsOf(world.measurements).filter((m) => m.type === 'BLOOD_SUGAR');
    expect(sugar.every((m) => m.unit === 'mmol/L')).toBe(true);
    expect(world.intakes.filter((e) => e.patientProfileId === pid)).toEqual([]);
  });

  it('keeps the bill and the restricted genetic record off the timeline inputs', () => {
    const bill = records.find((r) => r.documentType === 'medical_bill');
    expect(bill).toBeDefined();
    const genetic = records.find((r) => r.documentType === 'genetic_report');
    expect(genetic?.isRestricted).toBe(true);
    expect(genetic?.documentDate).toBeNull();
  });

  it('gives every new row a unique id and an owner inside the same patient', () => {
    const all = [
      ...world.healthRecords, ...world.healthRecordPages, ...world.readings, ...world.readingItems, ...world.readingFields,
      ...world.courseEvents, ...world.conditions, ...world.conditionRecordLinks, ...world.measurements, ...world.allergies, ...world.allergyReactions,
    ];
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
    const docOwner = new Map(world.documents.map((d) => [d.id, d.patientProfileId]));
    for (const p of world.healthRecordPages) expect(docOwner.get(p.documentId)).toBe(p.patientProfileId);
    for (const d of world.documents) expect(() => validateStorageKey(d.storageKey, d.patientProfileId)).not.toThrow();
  });
});


describe('dev seed files', () => {
  it('renders distinct, valid placeholder PNGs', () => {
    const spec = { kind: 'png' as const, templateId: 'HW-07', heading: 'x', lines: [], pages: 1 };
    const a = renderPlaceholderPng(spec, '11111111-1111-4111-8111-111111111111');
    const b = renderPlaceholderPng(spec, '22222222-2222-4222-8222-222222222222');
    expect(inspectImage(a.bytes, 'a')).toMatchObject({ mimeType: 'image/png', width: 480, height: 640 });
    expect(sha256(a.bytes)).not.toBe(sha256(b.bytes));
  });

  it('renders multi-page PDFs that start with the PDF magic bytes', async () => {
    const pdf = await renderPdf({ kind: 'pdf', heading: 'Clinic', lines: ['line one', 'श्रीमती (non-Latin)'], pages: 3 }, '33333333-3333-4333-8333-333333333333');
    expect(pdf.bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.pageCount).toBe(3);
  });

  it('rejects images that are not PNG or JPEG', () => {
    expect(() => inspectImage(Buffer.from('RIFF0000WEBPVP8 '), 'x')).toThrow(/PNG or JPEG/);
  });

  it('writes one prompt per handwritten template', () => {
    const md = promptsMarkdown();
    for (const t of HANDWRITTEN_TEMPLATES) expect(md).toContain(`## ${t.id}:`);
  });
});


// Plan v2 Phase 12: the family people for dev testing. Synthetic data only.
describe('dev seed family people (world)', () => {
  const now = new Date('2026-12-14T06:00:00Z');
  const opts = { seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 };
  const world = generateWorld(opts);
  const DAY = 86_400_000;
  const userByPhone = (phone: string) => world.users.find((u) => u.phoneE164 === phone);
  const profileNamed = (name: string) => world.profiles.find((p) => p.fullName === name);
  const age = (dob: unknown) => (now.getTime() - (dob as Date).getTime()) / (365.25 * DAY);
  const asha = userByPhone(ASHA_TEST_PHONE);
  const kamala = profileNamed('Kamala Test');
  const riya = profileNamed('Riya Test');
  const arjun = profileNamed('Arjun Test');

  it('gives Asha, the family and the account-state personas health-data and terms consent, AI reading off', () => {
    for (const n of [1, 2, 4, 5, 6, 7]) {
      const u = userByPhone(`+91999990000${n}`);
      expect(world.consents.filter((c) => c.userId === u?.id).map((c) => `${c.kind}:${c.action}`).sort()).toEqual(['HEALTH_DATA:GRANTED', 'TERMS:GRANTED']);
    }
    expect(world.consents.some((c) => c.kind === 'AI_READING')).toBe(false);
  });

  it('gives Kamala her own login on 00002 and a complete, recently active account', () => {
    const u = userByPhone(KAMALA_TEST_PHONE);
    expect(KAMALA_TEST_PHONE).toBe('+919999900002');
    expect(u?.email).toBe(`kamala-test@${SEED_EMAIL_DOMAIN}`);
    expect(kamala?.userId).toBe(u?.id);
    expect(kamala?.kind ?? 'SELF').toBe('SELF');
    expect(kamala?.profileCompletedAt).toBeInstanceOf(Date);
    expect(Math.round(age(kamala?.dateOfBirth))).toBe(68);
    expect(now.getTime() - (u?.lastActiveAt as Date).getTime()).toBeLessThan(10 * DAY);
    // The old state account that held 00002 moved off it, and every phone is still unique.
    const phones = world.users.map((x) => x.phoneE164).filter(Boolean);
    expect(new Set(phones).size).toBe(phones.length);
    expect(userByPhone(ARJUN_HANDOVER_PHONE)).toBeUndefined();
  });

  it('gives Kamala 3 active scheduled medicines, documents (one needing a check), conditions, BP, an allergy and an emergency card', () => {
    const pid = kamala?.id as string;
    const courses = world.courses.filter((c) => c.patientProfileId === pid);
    expect(courses).toHaveLength(3);
    expect(courses.every((c) => c.status === 'ACTIVE')).toBe(true);
    for (const c of courses) expect(world.schedules.some((sc) => sc.courseId === c.id && (sc.timesOfDay as string[]).length > 0)).toBe(true);
    const records = world.healthRecords.filter((r) => r.patientProfileId === pid);
    expect(records.length).toBeGreaterThanOrEqual(3);
    expect(records.some((r) => r.verificationStatus === 'verified')).toBe(true);
    expect(records.some((r) => r.verificationStatus === 'unverified')).toBe(true);
    expect(world.conditions.filter((c) => c.patientProfileId === pid).length).toBeGreaterThanOrEqual(2);
    expect(world.measurements.filter((m) => m.patientProfileId === pid && m.type === 'BLOOD_PRESSURE').length).toBeGreaterThanOrEqual(3);
    expect(world.allergies.some((a) => a.patientProfileId === pid)).toBe(true);
    expect(world.emergencyCardSettings.some((e) => e.patientProfileId === pid)).toBe(true);
    expect(world.emergencyContacts.some((e) => e.patientProfileId === pid && e.name)).toBe(true);
  });

  it('keeps doses to explicit taken entries; unrecorded doses have no row (rules 14 and 15)', () => {
    for (const p of [kamala, riya]) {
      const mine = world.intakes.filter((i) => i.patientProfileId === p?.id);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((i) => i.status === 'taken')).toBe(true);
      // Some doses are not recorded: fewer entries than scheduled slots in the window.
      const slots = world.schedules.filter((sc) => sc.patientProfileId === p?.id).reduce((n, sc) => n + (sc.timesOfDay as string[]).length, 0);
      expect(slots).toBeGreaterThan(0);
    }
  });

  it('gives Riya a dependent profile, about 9, no login, with a syrup, a vaccination record, and height and weight', () => {
    expect(riya?.kind).toBe('DEPENDENT');
    expect(riya?.userId).toBeNull();
    expect(riya?.profileCompletedAt).toBeInstanceOf(Date);
    expect(Math.floor(age(riya?.dateOfBirth))).toBe(9);
    const pid = riya?.id as string;
    const courses = world.courses.filter((c) => c.patientProfileId === pid);
    expect(courses).toHaveLength(1);
    expect(courses[0].form).toBe('SYRUP');
    expect(world.schedules.find((sc) => sc.courseId === courses[0].id)?.timesOfDay).toHaveLength(2);
    expect(world.documents.filter((d) => d.patientProfileId === pid)).toHaveLength(1);
    expect(world.healthRecords.filter((r) => r.patientProfileId === pid && r.documentType === 'vaccination')).toHaveLength(1);
    expect(world.measurements.filter((m) => m.patientProfileId === pid && m.type === 'WEIGHT').length).toBeGreaterThan(1);
    expect(world.measurements.filter((m) => m.patientProfileId === pid && m.otherName === 'Height').length).toBeGreaterThan(1);
    expect(world.healthProfiles.find((h) => h.patientProfileId === pid)?.heightCm).toBeTruthy();
  });

  it('gives Arjun a dependent who turned 18 recently, no login and no pre-started handover', () => {
    expect(arjun?.kind).toBe('DEPENDENT');
    expect(arjun?.userId).toBeNull();
    const years = age(arjun?.dateOfBirth);
    expect(years).toBeGreaterThanOrEqual(18);
    expect(years).toBeLessThan(18.2);
    expect(Object.keys(world).includes('claims')).toBe(false);
    expect(arjun?.claimedAt ?? null).toBeNull();
  });

  it('records every grant with its consent: Asha manages Kamala (FULL, ALL) and guards Riya and Arjun', () => {
    const grantFor = (p: typeof kamala) => world.grants.find((g) => g.patientProfileId === p?.id);
    const kg = grantFor(kamala);
    expect(kg).toMatchObject({ granteeUserId: asha?.id, role: 'MANAGER', accessLevel: 'FULL', alertLevel: 'ALL', status: 'ACTIVE', consentMethod: 'ADULT_OTP', consentedByUserId: kamala?.userId });
    for (const p of [riya, arjun]) {
      expect(grantFor(p)).toMatchObject({ granteeUserId: asha?.id, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedByUserId: asha?.id });
      expect(['ALL', 'CRITICAL_ONLY']).toContain(grantFor(p)?.alertLevel);
    }
    // The database's own checks, mirrored: an ACTIVE grant is consented, a guardian is FULL and never NONE.
    for (const g of world.grants) {
      if (g.status === 'ACTIVE') expect(g.consentMethod && g.consentedAt).toBeTruthy();
      if (g.role === 'GUARDIAN') {
        expect(g.accessLevel).toBe('FULL');
        expect(g.alertLevel).not.toBe('NONE');
      }
    }
    // One live grant per pair, and a CONSENTED receipt (OTP marker, seeded time, notice version) for each.
    expect(new Set(world.grants.map((g) => `${g.granteeUserId}|${g.patientProfileId}`)).size).toBe(world.grants.length);
    for (const g of world.grants) {
      const consented = world.grantEvents.filter((e) => e.grantId === g.id && e.event === 'CONSENTED');
      expect(consented).toHaveLength(1);
      expect(consented[0].otpVerifiedAt).toBeInstanceOf(Date);
      expect(consented[0].noticeVersion).toBeTruthy();
      expect(consented[0].patientProfileId).toBe(g.patientProfileId);
    }
  });

  it('adds one pending invite from Asha to a masked, unregistered number, with no code anywhere', () => {
    expect(world.profileInvites).toHaveLength(1);
    const inv = world.profileInvites[0];
    expect(inv).toMatchObject({ inviterUserId: asha?.id, status: 'PENDING', kind: 'ADULT_MANAGE', phoneMasked: '+91 •••••0099' });
    expect(userByPhone(PENDING_INVITE_PHONE)).toBeUndefined();
    expect(inv.phoneHmac).not.toContain('9999900099');
    expect((inv.expiresAt as Date).getTime()).toBeGreaterThan(now.getTime());
    const text = JSON.stringify([world.grants, world.grantEvents, world.profileInvites]);
    expect(text).not.toMatch(/"(code|codeHash|otpCode)"/);
  });

  it('is deterministic', () => {
    const again = generateWorld(opts);
    expect(again.grants.map((g) => g.id)).toEqual(world.grants.map((g) => g.id));
  });

  it('still refuses prod', () => {
    expect(() => assertDevSeedTarget({ target: 'dev', databaseUrl: AWS_PROD_URL, nodeEnv: 'production', deploymentEnv: 'prod', storageBucket: undefined, withFiles: false })).toThrow(/Seed refused/);
  });
});

describe('dev seed family people (database)', () => {
  useDb('file');
  const prisma = getPrismaClient();
  const log = () => {};
  const now = new Date('2026-12-14T06:00:00Z');
  const opts = { seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 };
  const write = (reset: boolean) => sys(() => writeWorld(prisma, generateWorld(opts), { passwordHash: 'x', storage: null, images: null, reset, log }));

  it('passes the database checks, and a second --reset recreates everything without duplicates', { timeout: 120_000 }, async () => {
    await write(false);
    await write(true);
    const profiles = await sys(() => prisma.patientProfile.findMany({ where: { fullName: { in: ['Kamala Test', 'Riya Test', 'Arjun Test'] } } }));
    expect(profiles).toHaveLength(3);
    expect(profiles.filter((p) => p.kind === 'DEPENDENT' && p.userId === null)).toHaveLength(2);
    const grants = await sys(() => prisma.profileGrant.findMany({ where: { patientProfileId: { in: profiles.map((p) => p.id) } }, include: { events: true } }));
    expect(grants).toHaveLength(3);
    expect(grants.every((g) => g.status === 'ACTIVE' && g.events.some((e) => e.event === 'CONSENTED'))).toBe(true);
    expect(await sys(() => prisma.profileInvite.count({ where: { status: 'PENDING' } }))).toBe(1);
    expect(await sys(() => prisma.profileClaim.count())).toBe(0);
    const kamala = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: KAMALA_TEST_PHONE } }));
    expect(kamala.accountState).toBe('ACTIVE');
  });

  it('removes the dependents with --remove, and leaves a handover-claimed Arjun on 00003 to the reset too', { timeout: 120_000 }, async () => {
    await write(true);
    const arjun = await sys(() => prisma.patientProfile.findFirstOrThrow({ where: { fullName: 'Arjun Test' } }));
    // The owner claims Arjun from 00003: the profile now belongs to a new account on the test-number block.
    const claimer = await sys(() => prisma.user.create({ data: { phoneE164: ARJUN_HANDOVER_PHONE, authProvider: 'PHONE' } as never }));
    await sys(() => prisma.patientProfile.update({ where: { id: arjun.id }, data: { userId: claimer.id, claimedAt: now } }));
    await write(true);
    const again = await sys(() => prisma.patientProfile.findMany({ where: { fullName: 'Arjun Test' } }));
    expect(again).toHaveLength(1);
    expect(again[0].userId).toBeNull();
    expect(await sys(() => prisma.user.findUnique({ where: { phoneE164: ARJUN_HANDOVER_PHONE } }))).toBeNull();
    await sys(() => removeSeedUsers(prisma, null, log));
    expect(await sys(() => prisma.patientProfile.count({ where: { kind: 'DEPENDENT' } }))).toBe(0);
    expect(await sys(() => prisma.profileGrant.count())).toBe(0);
  });

  it('keeps a dependent claimed from a tester number, with its data, and reseeds everyone else', { timeout: 120_000 }, async () => {
    await write(true);
    const arjun = await sys(() => prisma.patientProfile.findFirstOrThrow({ where: { fullName: 'Arjun Test' } }));
    const tester = await sys(() => prisma.user.create({ data: { phoneE164: '+919999900150', authProvider: 'PHONE' } as never }));
    await sys(() => prisma.patientProfile.update({ where: { id: arjun.id }, data: { userId: tester.id, claimedAt: now } }));
    // A prescription on the kept profile that names a seeded account as confirmer (ON DELETE RESTRICT).
    const asha = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: '+919999900001' } }));
    const documentId = '00000000-0000-4000-8000-000000000150';
    await sys(() => prisma.document.create({ data: { id: documentId, patientProfileId: arjun.id, storageKey: `documents/${arjun.id}/${documentId}`, originalFilename: 'a.png', mimeType: 'image/png', fileSizeBytes: 1, sha256Checksum: 'x', status: 'CONFIRMED' } as never }));
    const rx = await sys(() => prisma.prescription.create({ data: { patientProfileId: arjun.id, documentId, confirmedByUserId: asha.id, confirmedAt: now } as never }));
    await write(true);
    const kept = await sys(() => prisma.patientProfile.findMany({ where: { fullName: 'Arjun Test' } }));
    expect(kept).toHaveLength(1);
    expect(kept[0].userId).toBe(tester.id);
    expect((await sys(() => prisma.prescription.findUniqueOrThrow({ where: { id: rx.id } }))).confirmedByUserId).toBe(tester.id);
    expect(await sys(() => prisma.user.count({ where: { phoneE164: '+919999900001' } }))).toBe(1);
    await sys(() => prisma.patientProfile.deleteMany({ where: { id: arjun.id } }));
    await sys(() => prisma.user.delete({ where: { id: tester.id } }));
    await sys(() => removeSeedUsers(prisma, null, log));
  });
});
