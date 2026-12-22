import { describe, it, expect } from 'vitest';
import { generateWorld } from '../src/scripts/seed-dev/generate.js';
import { TEST_PERSONA_PHONES } from '../src/scripts/seed-dev/test-personas.js';
import { SEED_EMAIL_DOMAIN } from '../src/scripts/seed-dev/builder.js';
import { allocateFreeNumbers, buildRandomUsers, isReservedNumber, phoneForNumber, subsetWorldForPhone } from '../src/scripts/seed-dev/random-users.js';
import { removeSeedUsers, removeUserOnPhone, writeWorld } from '../src/scripts/seed-dev/write.js';
import { findNotice } from '../src/modules/legal/notices.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sys, useDb } from './support/db.js';

// Dev data tools: random synthetic accounts and the one-number reset. Synthetic only. Doses follow rules 14 and 15.

const now = new Date('2026-12-20T06:00:00Z');
const opts = { seed: 11, now, doseHistoryDays: 30 };
const base = { seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 };

describe('random synthetic accounts', () => {
  it('takes the lowest free numbers from 00100 up and skips taken ones', () => {
    expect(allocateFreeNumbers(3, new Set())).toEqual(['+919999900100', '+919999900101', '+919999900102']);
    expect(allocateFreeNumbers(3, new Set(['+919999900100', '+919999900102']))).toEqual(['+919999900101', '+919999900103', '+919999900104']);
    // Persona numbers (below 00100) are never handed out.
    expect(allocateFreeNumbers(1, new Set(Object.values(TEST_PERSONA_PHONES)))[0]).toBe(phoneForNumber(100));
    expect(() => allocateFreeNumbers(2, new Set(Array.from({ length: 9899 }, (_, i) => phoneForNumber(100 + i))))).toThrow(/free numbers/);
  });

  it('is deterministic for a seed, and a number gets the same person whatever else exists', () => {
    const a = buildRandomUsers(opts, 4, new Set());
    const b = buildRandomUsers(opts, 4, new Set());
    expect(JSON.stringify(a.world, (_, v) => (v instanceof Map ? [...v] : v))).toEqual(JSON.stringify(b.world, (_, v) => (v instanceof Map ? [...v] : v)));
    const skipped = buildRandomUsers(opts, 2, new Set(['+919999900100']));
    expect(skipped.phones).toEqual(['+919999900101', '+919999900102']);
    const same = a.world.users.find((u) => u.phoneE164 === '+919999900101')!;
    expect(skipped.world.users.find((u) => u.phoneE164 === '+919999900101')!.id).toBe(same.id);
    expect(buildRandomUsers({ ...opts, seed: 12 }, 1, new Set()).world.users[0]!.id).not.toBe(a.world.users[0]!.id);
  });

  it('makes synthetic accounts with terms and health-data consent at registry versions, and no AI reading consent', () => {
    const { world, phones } = buildRandomUsers(opts, 25, new Set());
    expect(world.users).toHaveLength(25);
    for (const u of world.users) {
      expect(isReservedNumber(u.phoneE164 as string)).toBe(true);
      expect(Number((u.phoneE164 as string).slice(-5))).toBeGreaterThanOrEqual(100);
      expect(u.email).toMatch(new RegExp(`@${SEED_EMAIL_DOMAIN.replace(/\./g, '\\.')}$`));
      const rows = world.consents.filter((c) => c.userId === u.id);
      expect(rows.map((c) => c.kind).sort()).toEqual(['HEALTH_DATA', 'TERMS']);
      for (const r of rows) {
        expect(r.action).toBe('GRANTED');
        const notice = findNotice(r.kind as 'TERMS' | 'HEALTH_DATA', r.version);
        expect(notice?.current).toBe(true);
        expect(r.textSha256).toBe(notice?.textSha256);
      }
    }
    expect(world.consents.some((c) => c.kind === 'AI_READING')).toBe(false);
    expect(new Set(phones).size).toBe(25);
    for (const p of world.profiles) expect(p.fullName).toMatch(/ Test$/);
    // A mix: some accounts have medicines, readings, allergies, conditions and records in more than one state.
    expect(world.courses.length).toBeGreaterThan(0);
    expect(world.measurements.length).toBeGreaterThan(0);
    expect(world.allergies.length).toBeGreaterThan(0);
    expect(world.conditions.length).toBeGreaterThan(0);
    expect(new Set(world.healthRecords.map((r) => r.verificationStatus)).size).toBeGreaterThan(1);
    expect(world.courses.some((c) => /^Testmed [A-F] /.test(c.nameAsWritten as string))).toBe(true);
    expect(world.courses.every((c) => /^Testmed /.test(c.nameAsWritten as string))).toBe(true);
  });

  it('follows rules 14 and 15 for doses: only explicit entries exist, nothing is presumed Taken or Missed', () => {
    const { world } = buildRandomUsers(opts, 25, new Set());
    expect(world.intakes.length).toBeGreaterThan(0);
    for (const i of world.intakes) {
      expect(i.status).toBe('taken'); // this tool synthesizes no skipped or missed rows
      expect(i.actualAt).toBeInstanceOf(Date); // explicit action with a time
      expect((i.createdAt as Date).getTime()).toBeLessThanOrEqual(now.getTime());
    }
    // Not confirmed: recorded entries are fewer than past slots (some doses have no row).
    let pastSlots = 0;
    for (const s of world.schedules) {
      const course = world.courses.find((c) => c.id === s.courseId)!;
      const days = Math.min(30, Math.floor((now.getTime() - (course.createdAt as Date).getTime()) / 86_400_000));
      pastSlots += days * (s.timesOfDay as string[]).length;
    }
    expect(world.intakes.length).toBeLessThan(pastSlots);
    const slots = world.intakes.map((i) => `${i.courseId}|${(i.scheduledDate as Date).toISOString()}|${i.scheduledTime}`);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it('keeps the standard seed free of random accounts', () => {
    const w = generateWorld(base);
    expect(w.users.every((u) => !String(u.email).startsWith('rand-'))).toBe(true);
  });
});

describe('reset-number', () => {
  it('accepts only the reserved block', () => {
    expect(isReservedNumber('+919999900011')).toBe(true);
    expect(isReservedNumber('+919999909999')).toBe(true);
    expect(isReservedNumber('+919999910000')).toBe(false);
    expect(isReservedNumber('+919876543210')).toBe(false);
  });

  it('takes the persona and only its own people out of the seeded world', () => {
    const w = generateWorld(base);
    const imran = subsetWorldForPhone(w, TEST_PERSONA_PHONES.imran)!;
    expect(imran.users).toHaveLength(1);
    expect(imran.profiles.map((p) => p.fullName).sort()).toEqual(['Aarav Test', 'Diya Test', 'Imran Test', 'Meera Test']);
    const ids = new Set(imran.profiles.map((p) => p.id));
    expect(imran.courses.every((c) => ids.has(c.patientProfileId))).toBe(true);
    expect(imran.grants.length).toBeGreaterThan(0);
    expect(subsetWorldForPhone(w, TEST_PERSONA_PHONES.meera)).toBeNull();
    expect(subsetWorldForPhone(w, '+919999900150')).toBeNull();
  });
});

describe('dev data tools (database)', () => {
  useDb('file');
  const prisma = getPrismaClient();
  const log = () => {};
  const write = (world: ReturnType<typeof generateWorld>, o: { reset?: boolean; append?: boolean } = {}) =>
    sys(() => writeWorld(prisma, world, { passwordHash: 'x', storage: null, images: null, reset: o.reset ?? false, append: o.append, log }));

  it('adds random accounts next to the personas, then a second run takes the next free numbers; reset-number restores one persona and frees a random number', { timeout: 120_000 }, async () => {
    await write(generateWorld(base), { reset: true });
    const personasBefore = await sys(() => prisma.user.count());
    const termsCount = () => sys(() => prisma.consentRecord.count({ where: { kind: 'TERMS', action: 'GRANTED' } }));
    const termsBefore = await termsCount();

    const taken = async () => new Set((await sys(() => prisma.user.findMany({ where: { phoneE164: { not: null } }, select: { phoneE164: true } }))).map((u) => u.phoneE164 as string));
    const first = buildRandomUsers(opts, 3, await taken());
    await write(first.world, { append: true });
    const second = buildRandomUsers(opts, 2, await taken());
    expect(second.phones).toEqual(['+919999900103', '+919999900104']);
    await write(second.world, { append: true });
    expect(await sys(() => prisma.user.count())).toBe(personasBefore + 5);
    expect(await sys(() => prisma.consentRecord.count({ where: { kind: 'AI_READING' } }))).toBe(0);
    expect(await termsCount()).toBe(termsBefore + 5);

    // Reset a persona: the account is replaced (new row, same person), nothing else moves.
    const ramesh = TEST_PERSONA_PHONES.ramesh;
    const before = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: ramesh } }));
    const rameshPid = (await sys(() => prisma.patientProfile.findFirstOrThrow({ where: { userId: before.id } }))).id;
    const medsBefore = await sys(() => prisma.course.count({ where: { patientProfileId: rameshPid } }));
    await sys(() => prisma.course.deleteMany({ where: { patientProfileId: rameshPid } }));
    await sys(() => removeUserOnPhone(prisma, null, log, ramesh));
    expect(await sys(() => prisma.user.count({ where: { phoneE164: ramesh } }))).toBe(0);
    await write(subsetWorldForPhone(generateWorld(base), ramesh)!, { append: true });
    const after = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: ramesh }, include: { patientProfile: true } }));
    expect(after.patientProfile?.fullName).toBe('Ramesh Test');
    expect(await sys(() => prisma.consentRecord.count({ where: { userId: after.id, action: 'GRANTED' } }))).toBe(2);
    expect(await sys(() => prisma.course.count({ where: { patientProfileId: after.patientProfile!.id } }))).toBe(medsBefore);
    expect(await sys(() => prisma.user.count())).toBe(personasBefore + 5);

    // Reset a random number: removed, and the number is free for the next run.
    expect(await sys(() => removeUserOnPhone(prisma, null, log, '+919999900101'))).toBe(1);
    expect(await sys(() => prisma.user.count({ where: { phoneE164: '+919999900101' } }))).toBe(0);
    expect(allocateFreeNumbers(1, await taken())).toEqual(['+919999900101']);
    // A number outside the block is refused.
    await expect(removeUserOnPhone(prisma, null, log, '+919876543210')).rejects.toThrow(/reserved block/);
    await sys(() => removeSeedUsers(prisma, null, log));
  });
});
