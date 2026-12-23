import { describe, it, expect } from 'vitest';
import { generateWorld } from '../src/scripts/seed-dev/generate.js';
import { TEST_PERSONA_PHONES } from '../src/scripts/seed-dev/test-personas.js';
import { SEED_EMAIL_DOMAIN } from '../src/scripts/seed-dev/builder.js';
import { removeSeedUsers, writeWorld } from '../src/scripts/seed-dev/write.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { findNotice } from '../src/modules/legal/notices.js';
import { sys, useDb } from './support/db.js';

// Dev test-persona library: synthetic only. Doses follow rules 14 and 15.

const DAY = 86_400_000;
const now = new Date('2026-12-20T06:00:00Z');
const world = generateWorld({ seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 });
const userOf = (phone: string) => world.users.find((u) => u.phoneE164 === phone)!;
const profileOfUser = (phone: string) => world.profiles.find((p) => p.userId === userOf(phone).id)!;
const profileByName = (name: string) => world.profiles.find((p) => p.fullName === name)!;
const recordsOf = (pid: string) => world.healthRecords.filter((r) => r.patientProfileId === pid);

describe('dev test personas', () => {
  it('puts every persona on its own number in 00010 to 00016, recently active, profile completed', () => {
    const phones = Object.values(TEST_PERSONA_PHONES).filter((p) => p !== TEST_PERSONA_PHONES.meera);
    for (const phone of phones) {
      const u = userOf(phone);
      expect(u.email).toMatch(new RegExp(`@${SEED_EMAIL_DOMAIN.replace(/\./g, '\\.')}$`));
      expect(now.getTime() - (u.lastActiveAt as Date).getTime()).toBeLessThanOrEqual(2 * DAY);
      expect(profileOfUser(phone).profileCompletedAt).toBeInstanceOf(Date);
    }
    expect(world.users.filter((u) => u.phoneE164 === TEST_PERSONA_PHONES.meera)).toHaveLength(0);
    const all = world.users.map((u) => u.phoneE164).filter(Boolean);
    expect(new Set(all).size).toBe(all.length);
    for (const p of all) expect(p).toMatch(/^\+9199999000(0\d|[0-9]{2})$/);
    for (const p of all) expect(Number((p as string).slice(-5))).toBeLessThan(100);
  });

  it('gives every account with a completed profile current TERMS and HEALTH_DATA receipts, and never AI reading', () => {
    const complete = new Set(world.profiles.filter((p) => p.profileCompletedAt && p.userId).map((p) => p.userId));
    for (const u of world.users) {
      const rows = world.consents.filter((c) => c.userId === u.id);
      expect(rows.map((c) => c.kind).sort()).toEqual(complete.has(u.id as string) ? ['HEALTH_DATA', 'TERMS'] : []);
      for (const r of rows) {
        const notice = findNotice(r.kind as 'TERMS' | 'HEALTH_DATA', r.version);
        expect(r).toMatchObject({ action: 'GRANTED', textSha256: notice?.textSha256, language: notice?.language });
        expect(notice?.current).toBe(true);
      }
    }
    for (const phone of Object.values(TEST_PERSONA_PHONES).filter((p) => p !== TEST_PERSONA_PHONES.meera)) {
      expect(complete.has(userOf(phone).id)).toBe(true);
    }
    expect(world.consents.some((c) => c.kind === 'AI_READING')).toBe(false);
  });

  it('Neha is empty', () => {
    const pid = profileOfUser(TEST_PERSONA_PHONES.neha).id;
    expect(profileOfUser(TEST_PERSONA_PHONES.neha).fullName).toBe('Neha Test');
    expect(world.courses.filter((c) => c.patientProfileId === pid)).toHaveLength(0);
    expect(recordsOf(pid as string)).toHaveLength(0);
    expect(world.measurements.filter((m) => m.patientProfileId === pid)).toHaveLength(0);
  });

  it('Ramesh is 74 with six active medicines, reminders on for some, and rule 14/15 doses', () => {
    const p = profileOfUser(TEST_PERSONA_PHONES.ramesh);
    const age = (now.getTime() - (p.dateOfBirth as Date).getTime()) / (365.25 * DAY);
    expect(Math.floor(age)).toBe(74);
    const courses = world.courses.filter((c) => c.patientProfileId === p.id);
    expect(courses).toHaveLength(6);
    expect(courses.every((c) => c.status === 'ACTIVE')).toBe(true);
    const scheds = courses.map((c) => world.schedules.find((s) => s.courseId === c.id)!);
    expect(scheds.every((s) => (s.timesOfDay as string[]).length > 0)).toBe(true);
    const on = scheds.filter((s) => s.remindersOn).length;
    expect(on).toBeGreaterThan(0);
    expect(on).toBeLessThan(6);

    const intakes = world.intakes.filter((i) => i.patientProfileId === p.id);
    const statuses = new Set(intakes.map((i) => i.status));
    expect(statuses).toEqual(new Set(['taken', 'skipped', 'missed']));
    // Nothing is in the future, and each entry is one dose.
    expect(intakes.every((i) => (i.createdAt as Date).getTime() <= now.getTime())).toBe(true);
    const slots = intakes.map((i) => `${i.courseId}|${(i.scheduledDate as Date).toISOString()}|${i.scheduledTime}`);
    expect(new Set(slots).size).toBe(slots.length);
    // Some past slots have no entry (Not confirmed): fewer entries than past slots in the last week.
    let pastSlots = 0;
    for (const s of scheds) {
      for (const t of s.timesOfDay as string[]) {
        for (let d = -7; d <= 0; d++) {
          const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + d, Number(t.slice(0, 2)), Number(t.slice(3)))).getTime() - 330 * 60_000;
          if (at < now.getTime() - 60 * 60_000) pastSlots++;
        }
      }
    }
    expect(intakes.length).toBeLessThan(pastSlots);
    // Rule 14: a taken dose has an explicit actual time; skipped and missed carry none.
    for (const i of intakes) {
      if (i.status === 'taken') expect(i.actualAt).toBeInstanceOf(Date);
      else expect(i.actualAt ?? null).toBeNull();
    }
  });

  it('seeded people never get doses presumed Taken or Missed beyond what was recorded', () => {
    for (const phone of [TEST_PERSONA_PHONES.farida, TEST_PERSONA_PHONES.vikram, TEST_PERSONA_PHONES.sunita, TEST_PERSONA_PHONES.imran]) {
      const pid = profileOfUser(phone).id;
      const mine = world.intakes.filter((i) => i.patientProfileId === pid);
      expect(mine.every((i) => i.status === 'taken')).toBe(true);
    }
  });

  it('Farida has diabetes, six months of sugar readings with timing, BP, and a flagged HbA1c', () => {
    const p = profileOfUser(TEST_PERSONA_PHONES.farida);
    expect(world.conditions.some((c) => c.patientProfileId === p.id && /diabetes/i.test(c.nameAsTyped) && c.status === 'CURRENT')).toBe(true);
    const sugar = world.measurements.filter((m) => m.patientProfileId === p.id && m.type === 'BLOOD_SUGAR');
    const span = Math.max(...sugar.map((m) => (m.takenAt as Date).getTime())) - Math.min(...sugar.map((m) => (m.takenAt as Date).getTime()));
    expect(span).toBeGreaterThan(170 * DAY);
    expect(sugar.every((m) => m.context === 'Fasting' || m.context === 'After meal')).toBe(true);
    expect(new Set(sugar.map((m) => m.context)).size).toBe(2);
    expect(world.measurements.filter((m) => m.patientProfileId === p.id && m.type === 'BLOOD_PRESSURE').length).toBeGreaterThan(20);
    const flagged = world.readingFields.filter((f) => f.patientProfileId === p.id && f.key === 'flag' && f.readValue === 'H');
    expect(flagged.length).toBeGreaterThan(0);
    expect(world.readingFields.some((f) => f.patientProfileId === p.id && f.asWritten === 'HbA1c')).toBe(true);
  });

  it('Vikram has a medicine allergy, a food intolerance and a not-sure reaction, and matching active medicines', () => {
    const pid = profileOfUser(TEST_PERSONA_PHONES.vikram).id;
    const al = world.allergies.filter((a) => a.patientProfileId === pid);
    expect(al.some((a) => a.category === 'MEDICINE' && a.kind === 'ALLERGY' && a.certainty === 'CONFIRMED')).toBe(true);
    expect(al.some((a) => a.category === 'FOOD' && a.kind === 'SIDE_EFFECT')).toBe(true);
    expect(al.some((a) => a.kind === 'NOT_SURE' && a.certaintySet === false)).toBe(true);
    const names = world.courses.filter((c) => c.patientProfileId === pid && c.status === 'ACTIVE').map((c) => c.nameAsWritten as string);
    for (const a of al.filter((x) => x.category === 'MEDICINE')) {
      expect(names.some((n) => n.toLowerCase().includes((a.allergenAsTyped as string).toLowerCase()))).toBe(true);
    }
  });

  it('Sunita has records in every review state and each opens without the AI', () => {
    const pid = profileOfUser(TEST_PERSONA_PHONES.sunita).id as string;
    const recs = recordsOf(pid);
    const visible = recs.filter((r) => !r.deletedAt);
    // Unread: no type, no reading.
    const unread = recs.filter((r) => !r.documentType);
    expect(unread).toHaveLength(1);
    expect(world.readings.some((r) => r.recordId === unread[0].id)).toBe(false);
    expect(world.healthRecordPages.some((pg) => pg.recordId === unread[0].id)).toBe(true);
    // Read and unchecked, partly checked, verified.
    const statuses = visible.map((r) => r.verificationStatus);
    expect(statuses).toContain('partially_verified');
    expect(statuses).toContain('verified');
    expect(statuses.filter((s) => s === 'unverified').length).toBeGreaterThanOrEqual(2);
    // Every typed record has a finished seeded reading, none queued.
    for (const r of recs.filter((x) => x.documentType)) {
      const reading = world.readings.filter((x) => x.recordId === r.id);
      expect(reading).toHaveLength(1);
      expect(reading[0].status).toBe('read');
    }
    // Mixed file split in two over the same PDF, original hidden.
    const parent = recs.find((r) => r.deletedAt)!;
    const kids = recs.filter((r) => r.splitFromRecordId === parent.id);
    expect(kids).toHaveLength(2);
    const parentPage = world.healthRecordPages.find((pg) => pg.recordId === parent.id)!;
    expect(parentPage.isSplitCopy).toBe(false);
    for (const k of kids) {
      const pages = world.healthRecordPages.filter((pg) => pg.recordId === k.id);
      expect(pages).toHaveLength(1);
      expect(pages[0].isSplitCopy).toBe(true);
      expect(pages[0].documentId).toBe(parentPage.documentId);
    }
    // Restricted genetic, bill, vaccination, hospital stay.
    const types = visible.map((r) => r.documentType);
    for (const t of ['genetic_report', 'medical_bill', 'vaccination', 'hospitalization']) expect(types).toContain(t);
    expect(visible.find((r) => r.documentType === 'genetic_report')!.isRestricted).toBe(true);
    // One original document per record page that is not a split copy.
    const originals = world.healthRecordPages.filter((pg) => pg.patientProfileId === pid && !pg.isSplitCopy).map((pg) => pg.documentId);
    expect(new Set(originals).size).toBe(originals.length);
    // Every document has a file spec.
    for (const d of world.documents.filter((x) => x.patientProfileId === pid)) expect(world.files.has(d.id as string)).toBe(true);
  });

  it('Imran guards a 4-year-old and a 12-year-old, with medicines and vaccinations, and Meera turns 18 in 10 days', () => {
    const imran = userOf(TEST_PERSONA_PHONES.imran);
    const grants = world.grants.filter((g) => g.granteeUserId === imran.id && g.role === 'GUARDIAN');
    expect(grants).toHaveLength(3);
    const ageOf = (name: string) => {
      const dob = profileByName(name).dateOfBirth as Date;
      return Math.floor((now.getTime() - dob.getTime()) / (365.25 * DAY));
    };
    expect(ageOf('Aarav Test')).toBe(4);
    expect(ageOf('Diya Test')).toBe(12);
    for (const name of ['Aarav Test', 'Diya Test']) {
      const p = profileByName(name);
      expect(p.kind).toBe('DEPENDENT');
      expect(p.userId ?? null).toBeNull();
      expect(world.courses.some((c) => c.patientProfileId === p.id)).toBe(true);
      expect(world.healthRecords.some((r) => r.patientProfileId === p.id && r.documentType === 'vaccination')).toBe(true);
    }
    const meera = profileByName('Meera Test');
    expect(meera.kind).toBe('DEPENDENT');
    const eighteenth = new Date((meera.dateOfBirth as Date).getTime());
    eighteenth.setUTCFullYear(eighteenth.getUTCFullYear() + 18);
    expect(Math.round((eighteenth.getTime() - now.getTime()) / DAY)).toBe(10);
    expect(grants.some((g) => g.patientProfileId === meera.id)).toBe(true);
  });

  it('is deterministic and does not change the other seeded people', () => {
    const again = generateWorld({ seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 });
    expect(again.users.map((u) => u.id)).toEqual(world.users.map((u) => u.id));
    const without = world.users.filter((u) => u.phoneE164 && Number((u.phoneE164 as string).slice(-5)) < 10);
    expect(without.length).toBe(6); // 00003 stays unclaimed
  });
});

describe('dev test personas (database)', () => {
  useDb('file');
  const prisma = getPrismaClient();
  const log = () => {};

  it('writes every persona, and a second --reset run is idempotent and keeps sign-ups on 00100 and up', { timeout: 120_000 }, async () => {
    const write = () => sys(() => writeWorld(prisma, generateWorld({ seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 }), { passwordHash: 'x', storage: null, images: null, reset: true, log }));
    await write();
    const signUp = await sys(() => prisma.user.create({ data: { phoneE164: '+919999900100', authProvider: 'PHONE', patientProfile: { create: { fullName: 'Tester Signup' } } } as never }));
    // A tester's sign-up on a free number, with something they added, and an add-random account.
    const signUpProfile = await sys(() => prisma.patientProfile.findUniqueOrThrow({ where: { userId: signUp.id } }));
    await sys(() => prisma.allergy.create({ data: { patientProfileId: signUpProfile.id, allergenAsTyped: 'Testmed X', category: 'MEDICINE', kind: 'ALLERGY', certainty: 'CONFIRMED', source: 'ADDED_BY_YOU' } as never }));
    const random = await sys(() => prisma.user.create({ data: { email: 'rand-00151@seed.ayoreni.test', phoneE164: '+919999900151', authProvider: 'PHONE' } as never }));
    const squatter = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: TEST_PERSONA_PHONES.neha } }));
    await write();
    expect(await sys(() => prisma.user.findUnique({ where: { id: signUp.id } }))).not.toBeNull();
    expect(await sys(() => prisma.allergy.count({ where: { patientProfileId: signUpProfile.id } }))).toBe(1);
    expect(await sys(() => prisma.user.findUnique({ where: { id: random.id } }))).not.toBeNull();
    expect(await sys(() => prisma.user.count({ where: { phoneE164: squatter.phoneE164 } }))).toBe(1);
    for (const [phone, name] of [
      [TEST_PERSONA_PHONES.neha, 'Neha Test'], [TEST_PERSONA_PHONES.ramesh, 'Ramesh Test'], [TEST_PERSONA_PHONES.farida, 'Farida Test'],
      [TEST_PERSONA_PHONES.vikram, 'Vikram Test'], [TEST_PERSONA_PHONES.sunita, 'Sunita Test'], [TEST_PERSONA_PHONES.imran, 'Imran Test'],
    ]) {
      const u = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: phone }, include: { patientProfile: true } }));
      expect(u.patientProfile?.fullName).toBe(name);
      expect(u.patientProfile?.profileCompletedAt).toBeInstanceOf(Date);
      const consents = await sys(() => prisma.consentRecord.findMany({ where: { userId: u.id } }));
      expect(consents.map((c) => `${c.kind}:${c.action}`).sort()).toEqual(['HEALTH_DATA:GRANTED', 'TERMS:GRANTED']);
    }
    expect(await sys(() => prisma.healthRecord.count({ where: { splitFromRecordId: { not: null } } }))).toBe(2);
    expect(await sys(() => prisma.user.count({ where: { phoneE164: TEST_PERSONA_PHONES.meera } }))).toBe(0);
    await sys(() => removeSeedUsers(prisma, null, log));
    expect(await sys(() => prisma.user.count())).toBe(2); // the tester's sign-up and the random account
  });
});
