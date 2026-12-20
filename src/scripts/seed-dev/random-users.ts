/**
 * Dev data tool: random synthetic sign-in accounts on free test numbers, and the one-account reset.
 * Pure: rows are built in memory, nothing is written here.
 *
 * Numbers: +91 99999 0xxxx (the dev OTP block). 00001 to 00099 belong to the seeded people and personas; 00100 to 09999 are
 * free. A random account takes the lowest free number from 00100 up, skipping any that already has a user.
 *
 * Each account is built from its own random stream (seed + number), so the same seed always gives the same person on the
 * same number, whatever else exists. Everything is synthetic: "X Test" names, "Testmed A 500 mg" medicines, "Testlab",
 * @seed.ayoreni.test emails. Doses follow rules 14 and 15: only what the person recorded has a row (taken, skipped or
 * missed, each an explicit action); a past dose with no row is "Not confirmed". Consent: terms and health-data granted at
 * the registry's current versions; AI reading is NOT granted (default off, no row of that kind).
 */
import { Rng } from './rng.js';
import { WorldBuilder, type World, type DocFile } from './builder.js';
import type { CatalogMedicine } from './catalog.js';
import { addCondition, addMeasurement, addRecord, checked, unchecked } from './asha-timeline.js';
import { DAY, HOUR } from './time.js';
import { NOTICE_VERSIONS } from '../../modules/legal/notices.js';

export const RANDOM_FIRST_NUMBER = 100;
export const RANDOM_LAST_NUMBER = 9999;
/** Most accounts one run may add (the free block holds 9,900). */
export const RANDOM_MAX_COUNT = RANDOM_LAST_NUMBER - RANDOM_FIRST_NUMBER + 1;
/** The reserved block: +91 99999 0xxxx. */
const RESERVED_RE = /^\+91999990\d{4}$/;

export const isReservedNumber = (phone: string): boolean => RESERVED_RE.test(phone);
export const phoneForNumber = (n: number): string => `+9199999${String(n).padStart(5, '0')}`;

/** The lowest `count` numbers from 00100 up that are not in `taken` (E.164 strings). Throws when the block is full. */
export function allocateFreeNumbers(count: number, taken: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let n = RANDOM_FIRST_NUMBER; n <= RANDOM_LAST_NUMBER && out.length < count; n++) {
    const phone = phoneForNumber(n);
    if (!taken.has(phone)) out.push(phone);
  }
  if (out.length < count) throw new Error(`Only ${out.length} free numbers are left from 00100 to 09999; asked for ${count}.`);
  return out;
}

const FIRST_NAMES = ['Asha', 'Ravi', 'Kiran', 'Latha', 'Mohan', 'Nandini', 'Omar', 'Priya', 'Qasim', 'Rekha', 'Suresh', 'Tara', 'Uma', 'Varun', 'Zoya', 'Anil', 'Bela', 'Chitra', 'Dev', 'Esha'];
const GENDERS = ['Female', 'Male', 'Other'] as const;
const CONDITIONS = ['Hypertension', 'Type 2 diabetes', 'Asthma', 'Hypothyroidism', 'Migraine', 'Anaemia', 'Back pain'];
const ALLERGENS: Array<{ name: string; category: 'MEDICINE' | 'FOOD' }> = [
  { name: 'Testmed X', category: 'MEDICINE' }, { name: 'Testmed Y', category: 'MEDICINE' }, { name: 'Peanut', category: 'FOOD' }, { name: 'Lactose', category: 'FOOD' },
];
const MEDS: Array<{ written: string; generic: string; strength: string; frequency: string; times: string[]; instructions: string }> = [
  { written: 'Testmed A 500 mg', generic: 'Testmed A', strength: '500 mg', frequency: '1-0-1', times: ['08:00', '20:00'], instructions: 'With food' },
  { written: 'Testmed B 5 mg', generic: 'Testmed B', strength: '5 mg', frequency: '1-0-0', times: ['08:00'], instructions: 'Morning' },
  { written: 'Testmed C 20 mg', generic: 'Testmed C', strength: '20 mg', frequency: '0-0-1', times: ['21:00'], instructions: 'At night' },
  { written: 'Testmed D 75 mg', generic: 'Testmed D', strength: '75 mg', frequency: '0-1-0', times: ['14:00'], instructions: 'After lunch' },
  { written: 'Testmed E 40 mg', generic: 'Testmed E', strength: '40 mg', frequency: '1-0-0', times: ['07:30'], instructions: 'Before breakfast' },
  { written: 'Testmed F 1 mg', generic: 'Testmed F', strength: '1 mg', frequency: '1-1-1', times: ['08:00', '14:00', '20:00'], instructions: 'After food' },
];

const mix32 = (seed: number, n: number): number => (Math.imul(seed >>> 0, 2654435761) ^ Math.imul(n + 1, 40503) ^ 0x9e3779b9) >>> 0 || 1;

export interface RandomOptions {
  seed: number;
  now: Date;
  doseHistoryDays: number;
}

const emptyWorld = (): World => new WorldBuilder(new Rng(1), { seed: 1, bulkUsers: 0, maxRxPerUser: 0, now: new Date(0), doseHistoryDays: 0 }).world;

/** One random account on `phone`. */
export function buildRandomUser(opts: RandomOptions, phone: string): World {
  const n = Number(phone.slice(-5));
  const b = new WorldBuilder(new Rng(mix32(opts.seed, n)), { seed: opts.seed, bulkUsers: 0, maxRxPerUser: 0, now: opts.now, doseHistoryDays: opts.doseHistoryDays });
  const { rng, world: w, now } = b;
  const at = (days: number, hours = 0) => new Date(now.getTime() + days * DAY + hours * HOUR);
  const iso = (days: number, hours = 0) => at(days, hours).toISOString();
  const day = (days: number) => at(days).toISOString().slice(0, 10);

  const fullName = `${rng.pick(FIRST_NAMES)} Test`;
  const age = rng.int(18, 85);
  const dob = new Date(Date.UTC(now.getUTCFullYear() - age, now.getUTCMonth(), now.getUTCDate() - rng.int(0, 300)));
  const createdDays = -rng.int(20, 300);
  const p = b.addUser({
    slug: `rand-${String(n).padStart(5, '0')}`, persona: `Random account ${phone}`, covers: ['Random synthetic data'],
    fullName, dob, gender: rng.pick(GENDERS), createdAt: at(createdDays), adherence: 'recorded-some',
  });
  const user = w.users.find((u) => u.id === p.info.userId)!;
  user.phoneE164 = phone;
  user.phoneVerifiedAt = at(createdDays);
  user.lastActiveAt = at(-rng.int(0, 2));
  const pid = p.info.profileId;
  const uid = p.info.userId;

  // Consent: terms and health data granted at the current registry versions. AI reading is not granted: no row.
  for (const kind of ['TERMS', 'HEALTH_DATA'] as const) {
    const notice = NOTICE_VERSIONS.find((v) => v.kind === kind && v.current && v.language === 'en');
    if (!notice) throw new Error(`No current ${kind} notice in the registry`);
    w.consents.push({ id: rng.uuid(), userId: uid, kind, version: notice.version, action: 'GRANTED', acceptedAt: at(createdDays, 0.1), textSha256: notice.textSha256, language: notice.language });
  }

  // Medicines with times; the doses are only what the person recorded (rules 14 and 15).
  const medCount = rng.int(0, 5);
  for (const m of rng.pickN(MEDS, medCount)) {
    const med: CatalogMedicine = { key: m.generic, written: m.written, generic: m.generic, strength: m.strength, form: 'TABLET', route: 'ORAL', frequencies: [], durations: [], instructions: [] };
    const id = p.addManualMedication({ med, frequency: m.frequency, instructions: m.instructions, start: at(-rng.int(5, 120)), status: 'ACTIVE', reminderTimes: m.times });
    const sched = w.schedules.find((s) => s.courseId === id);
    if (sched) sched.remindersOn = rng.bool(0.6);
  }

  // Measurements.
  const readings = rng.int(0, 8);
  for (let i = 0; i < readings; i++) {
    const d = -rng.int(1, 90);
    const kind = rng.int(0, 2);
    if (kind === 0) {
      const sys = rng.int(104, 158); const dia = rng.int(66, 98);
      addMeasurement(b, pid, { type: 'BLOOD_PRESSURE', valueText: `${sys}/${dia}`, valueNum: String(sys), valueNum2: String(dia), unit: 'mmHg', takenAt: at(d, 0.5), context: 'Home' });
    } else if (kind === 1) {
      const v = rng.int(78, 210);
      addMeasurement(b, pid, { type: 'BLOOD_SUGAR', valueText: String(v), valueNum: String(v), unit: 'mg/dL', context: rng.pick(['Fasting', 'After meal', 'Random']), takenAt: at(d, 0.2) });
    } else {
      const v = (rng.int(450, 900) / 10).toFixed(1);
      addMeasurement(b, pid, { type: 'WEIGHT', valueText: v, valueNum: v, unit: 'kg', takenAt: at(d, 0.1) });
    }
  }

  // Allergies and conditions.
  const allergyCount = rng.int(0, 2);
  for (const a of rng.pickN(ALLERGENS, allergyCount)) {
    const id = rng.uuid();
    const when = at(-rng.int(10, 200));
    const severity = rng.pick(['MILD', 'MODERATE', 'SEVERE'] as const);
    w.allergies.push({ id, patientProfileId: pid, allergenAsTyped: a.name, matchedName: a.name, category: a.category, kind: 'ALLERGY', certainty: 'CONFIRMED', certaintySet: true, severity, source: 'ADDED_BY_YOU', createdAt: when, updatedAt: when });
    w.allergyReactions.push({ id: rng.uuid(), allergyId: id, patientProfileId: pid, whatHappened: 'Rash and itching', severity, whenYear: now.getUTCFullYear() - rng.int(1, 8), whatWasDone: 'STOPPED_IT', createdAt: when });
  }
  w.healthProfiles.push({ patientProfileId: pid, allergyStatus: allergyCount > 0 ? 'HAS_ALLERGIES' : 'NONE_KNOWN' });
  for (const c of rng.pickN(CONDITIONS, rng.int(0, 2))) {
    addCondition(b, pid, { name: c, status: 'CURRENT', certainty: rng.pick(['CONFIRMED', 'SUSPECTED'] as const), sinceYear: now.getUTCFullYear() - rng.int(0, 10) });
  }

  // Records in varied review states: unread, read but unchecked, partly checked, verified.
  const states = rng.pickN(['unread', 'unchecked', 'partly', 'verified'] as const, rng.int(0, 4));
  for (const state of states) {
    const upDays = -rng.int(1, 80);
    if (state === 'unread') {
      const docId = rng.uuid();
      const t = at(upDays);
      w.documents.push({ id: docId, patientProfileId: pid, storageKey: `documents/${pid}/${rng.uuid()}`, originalFilename: 'IMG_unread_scan.png', mimeType: 'image/png', fileSizeBytes: 0, sha256Checksum: '', status: 'CONFIRMED', pageCount: null, imageWidth: 0, imageHeight: 0, uploadedAt: t, updatedAt: t });
      const file: DocFile = { kind: 'png', heading: 'Testmed Clinic', lines: ['Uploaded, not read yet'], pages: 1 };
      w.files.set(docId, file);
      const recordId = rng.uuid();
      w.healthRecords.push({ id: recordId, patientProfileId: pid, verificationStatus: 'unverified', createdByUserId: uid, createdAt: t, updatedAt: t });
      w.healthRecordPages.push({ id: rng.uuid(), recordId, patientProfileId: pid, documentId: docId, position: 1, isSplitCopy: false, createdAt: t });
    } else if (state === 'unchecked') {
      addRecord(b, pid, uid, {
        type: 'consultation', title: null, uploadedAt: iso(upDays),
        items: [
          unchecked('details', 'details', { doctorName: 'Dr. B. Test', clinicName: 'Testmed Clinic', visitDate: day(upDays - 1), nameOnDocument: fullName }),
          unchecked('diagnosis', 'diagnosis', { text: 'Seasonal allergy, review if not better' }),
        ],
        file: { kind: 'png', heading: 'Testmed Clinic', name: 'IMG_unchecked_visit.png' },
      });
    } else if (state === 'partly') {
      addRecord(b, pid, uid, {
        type: 'laboratory_report', title: 'Thyroid panel', uploadedAt: iso(upDays),
        items: [
          checked('details', 'details', { labName: 'Testlab', nameOnDocument: fullName, collectedDate: day(upDays - 1), reportedDate: day(upDays) }),
          checked('results', 'result', { testName: 'TSH', result: '5.8', unit: 'mIU/L', referenceRange: '0.4 - 4.0', flag: 'H' }),
          unchecked('results', 'result', { testName: 'Free T4', result: '1.1', unit: 'ng/dL', referenceRange: '0.8 - 1.8' }),
        ],
        file: { kind: 'pdf', heading: 'Testlab', name: 'thyroid-panel.pdf' },
      });
    } else {
      addRecord(b, pid, uid, {
        type: 'consultation', title: 'Follow-up visit', uploadedAt: iso(upDays),
        items: [
          checked('details', 'details', { doctorName: 'Dr. A. Test', clinicName: 'Testmed Clinic', visitDate: day(upDays - 1), nameOnDocument: fullName }),
          checked('diagnosis', 'diagnosis', { text: 'Review in four weeks' }),
        ],
        file: { kind: 'pdf', heading: 'Testmed Clinic', name: 'follow-up.pdf' },
      });
    }
  }
  return b.world;
}

/** Merges worlds built by separate builders into one (every list is concatenated; file specs are merged). */
export function mergeWorlds(worlds: World[]): World {
  const out = emptyWorld();
  const target = out as unknown as Record<string, unknown>;
  for (const w of worlds) {
    for (const [key, value] of Object.entries(w)) {
      if (Array.isArray(value)) (target[key] as unknown[]).push(...value);
      else if (value instanceof Map) for (const [k, v] of value) (target[key] as Map<unknown, unknown>).set(k, v);
      else if (value && typeof value === 'object') Object.assign(target[key] as object, value);
    }
  }
  return out;
}

/** `count` random accounts on the lowest free numbers from 00100 up, skipping `taken` (E.164 numbers already in use). */
export function buildRandomUsers(opts: RandomOptions, count: number, taken: ReadonlySet<string>): { world: World; phones: string[] } {
  const phones = allocateFreeNumbers(count, taken);
  return { world: mergeWorlds(phones.map((p) => buildRandomUser(opts, p))), phones };
}

/**
 * The part of a world that belongs to the user on `phone`: the user, their profile and dependents they created, and
 * everything on those profiles. Links to people outside the set (family grants and invites to or from another
 * account) are left out, so the result inserts cleanly on its own.
 */
export function subsetWorldForPhone(world: World, phone: string): World | null {
  const user = world.users.find((u) => u.phoneE164 === phone);
  if (!user) return null;
  const userIds = new Set<string>([user.id as string]);
  const profileIds = new Set(world.profiles.filter((p) => userIds.has(p.userId as string) || userIds.has(p.createdByUserId as string)).map((p) => p.id as string));
  const own = <T extends { patientProfileId?: unknown }>(rows: T[]): T[] => rows.filter((r) => profileIds.has(r.patientProfileId as string));
  const out = emptyWorld();
  out.users.push(user);
  out.profiles.push(...world.profiles.filter((p) => profileIds.has(p.id as string)));
  const keep = (key: keyof World, rows: Array<{ patientProfileId?: unknown }>) => (out[key] as unknown[]).push(...own(rows));
  for (const key of ['documents', 'uploadIntents', 'prescriptions', 'timeline', 'courses', 'schedules', 'intakes', 'healthRecords', 'healthRecordPages', 'readings', 'readingItems',
    'readingFields', 'courseEvents', 'conditions', 'conditionRecordLinks', 'measurements', 'allergies', 'allergyReactions', 'healthProfiles', 'emergencyCardSettings',
    'accountPauses', 'dataExports', 'emergencyContacts'] as const) {
    keep(key, world[key] as Array<{ patientProfileId?: unknown }>);
  }
  const rxIds = new Set(out.prescriptions.map((r) => r.id as string));
  out.items.push(...world.items.filter((i) => rxIds.has(i.prescriptionId as string)));
  out.audits.push(...world.audits.filter((a) => userIds.has(a.userId as string)));
  out.consents.push(...world.consents.filter((c) => userIds.has(c.userId as string)));
  const grants = world.grants.filter((g) => profileIds.has(g.patientProfileId as string) && [g.granteeUserId, g.consentedByUserId, g.grantedByUserId, g.revokedByUserId].every((u) => !u || userIds.has(u as string)));
  out.grants.push(...grants);
  const grantIds = new Set(grants.map((g) => g.id as string));
  out.grantEvents.push(...world.grantEvents.filter((e) => grantIds.has(e.grantId as string) && (!e.actorUserId || userIds.has(e.actorUserId as string))));
  out.profileInvites.push(...world.profileInvites.filter((i) => profileIds.has(i.patientProfileId as string) && userIds.has(i.inviterUserId as string) && (!i.grantId || grantIds.has(i.grantId as string))));
  const docIds = new Set(out.documents.map((d) => d.id as string));
  for (const [id, spec] of world.files) if (docIds.has(id)) out.files.set(id, spec);
  out.personas.push(...world.personas);
  return out;
}
