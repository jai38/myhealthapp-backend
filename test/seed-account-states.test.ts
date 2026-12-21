import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { generateWorld } from '../src/scripts/seed-dev/generate.js';
import { removeSeedUsers, renderFiles, writeSeedExports, writeWorld } from '../src/scripts/seed-dev/write.js';
import { ACCOUNT_STATE_PHONES } from '../src/scripts/seed-dev/account-states.js';
import { ASHA_TEST_PHONE } from '../src/scripts/seed-dev/asha-timeline.js';
import { assertDevSeedTarget } from '../src/scripts/seed-dev/guard.js';
import { SEED_EMAIL_DOMAIN } from '../src/scripts/seed-dev/builder.js';
import { MemoryExportStore } from '../src/modules/account/export/export-store.js';
import { runPurge } from '../src/modules/account/purge-runner.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sys, useDb } from './support/db.js';

// Plan v2 Phase 10 T5: seeded account states for the dev check. Synthetic data only.

const DAY = 86_400_000;
const now = new Date('2026-12-14T06:00:00Z');
const opts = { seed: 7, bulkUsers: 0, maxRxPerUser: 5, now, doseHistoryDays: 30 };

describe('dev seed account states (world)', () => {
  const world = generateWorld(opts);
  const byPhone = (phone: string) => world.users.find((u) => u.phoneE164 === phone);
  const profileOf = (userId: string | undefined) => world.profiles.find((p) => p.userId === userId);

  it('puts each account state on its own reserved dev test number', () => {
    const phones = world.users.map((u) => u.phoneE164).filter(Boolean);
    expect(new Set(phones).size).toBe(phones.length);
    for (const phone of [ASHA_TEST_PHONE, ...Object.values(ACCOUNT_STATE_PHONES)]) {
      expect(phone).toMatch(/^\+91999990000[1-9]$/);
      expect(byPhone(phone)?.email).toMatch(new RegExp(`@${SEED_EMAIL_DOMAIN.replace(/\./g, '\\.')}$`));
    }
    expect(byPhone(ACCOUNT_STATE_PHONES.nila)?.accountState ?? 'ACTIVE').toBe('ACTIVE');
    expect(byPhone(ACCOUNT_STATE_PHONES.deactivated)?.accountState).toBe('DEACTIVATED');
    const pending = byPhone(ACCOUNT_STATE_PHONES.pending);
    expect(pending?.accountState).toBe('PENDING_DELETION');
    expect((pending?.purgeAfter as Date).getTime() - now.getTime()).toBe(20 * DAY);
    const due = byPhone(ACCOUNT_STATE_PHONES.due);
    expect(due?.accountState).toBe('PENDING_DELETION');
    expect((due?.purgeAfter as Date).getTime()).toBeLessThan(now.getTime());
    expect(world.documents.filter((d) => d.patientProfileId === profileOf(due?.id)?.id)).toHaveLength(2);
  });

  it('gives each inactive account an open pause, and Asha a closed one three weeks ago', () => {
    for (const phone of [ACCOUNT_STATE_PHONES.deactivated, ACCOUNT_STATE_PHONES.pending, ACCOUNT_STATE_PHONES.due]) {
      const pid = profileOf(byPhone(phone)?.id)?.id;
      expect(world.accountPauses.filter((p) => p.patientProfileId === pid && p.endedAt === null)).toHaveLength(1);
    }
    const ashaPid = profileOf(byPhone(ASHA_TEST_PHONE)?.id)?.id;
    const closed = world.accountPauses.filter((p) => p.patientProfileId === ashaPid);
    expect(closed).toHaveLength(1);
    expect(closed[0].endedAt).toBeInstanceOf(Date);
    expect(now.getTime() - (closed[0].endedAt as Date).getTime()).toBe(21 * DAY);
  });

  it('gives Asha one ready export from yesterday, keyed exports/<patientProfileId>/<id>, without the genetic record', () => {
    const ashaPid = profileOf(byPhone(ASHA_TEST_PHONE)?.id)?.id;
    expect(world.dataExports).toHaveLength(1);
    const e = world.dataExports[0];
    expect(e.patientProfileId).toBe(ashaPid);
    expect(e.status).toBe('ready');
    expect(e.includeGenetic).toBe(false);
    expect(e.storageKey).toBe(`exports/${ashaPid}/${e.id}`);
    expect(now.getTime() - (e.readyAt as Date).getTime()).toBe(DAY);
    expect((e.expiresAt as Date).getTime()).toBeGreaterThan(now.getTime());
  });

  it('gives the active account a current medicine with reminders and recent dose entries', () => {
    const pid = profileOf(byPhone(ACCOUNT_STATE_PHONES.nila)?.id)?.id;
    expect(world.courses.some((c) => c.patientProfileId === pid)).toBe(true);
    expect(world.intakes.some((i) => i.patientProfileId === pid)).toBe(true);
  });

  it('still refuses prod', () => {
    expect(() =>
      assertDevSeedTarget({ target: 'dev', databaseUrl: 'postgresql://a:b@localhost:5433/x', nodeEnv: 'development', deploymentEnv: 'prod', storageBucket: undefined, withFiles: false }),
    ).toThrow(/Seed refused/);
  });
});

describe('dev seed account states (database)', () => {
  useDb('file');
  const prisma = getPrismaClient();
  const log = () => {};

  it('a reset removes a phone sign-up made on a dev test number, so the seed can take the number back', { timeout: 120_000 }, async () => {
    // Someone signed up on dev with the fixed-code test number the seed gives Nila Test: no seed email.
    const signUp = await sys(() => prisma.user.create({ data: { phoneE164: ACCOUNT_STATE_PHONES.nila, authProvider: 'PHONE', patientProfile: { create: { fullName: 'Tester Signup' } } } as never }));
    const world = generateWorld(opts);
    await sys(() => writeWorld(prisma, world, { passwordHash: 'x', storage: null, images: null, reset: true, log }));
    expect(await sys(() => prisma.user.findUnique({ where: { id: signUp.id } }))).toBeNull();
    const nila = await sys(() => prisma.user.findUniqueOrThrow({ where: { phoneE164: ACCOUNT_STATE_PHONES.nila }, include: { patientProfile: true } }));
    expect(nila.patientProfile?.fullName).toBe('Nila Test');
    // A real-looking number outside the test block is never touched.
    const other = await sys(() => prisma.user.create({ data: { phoneE164: '+919812300000', authProvider: 'PHONE' } as never }));
    await sys(() => writeWorld(prisma, generateWorld(opts), { passwordHash: 'x', storage: null, images: null, reset: true, log }));
    expect(await sys(() => prisma.user.findUnique({ where: { id: other.id } }))).not.toBeNull();
    await sys(() => removeSeedUsers(prisma, null, log));
    await sys(() => prisma.user.delete({ where: { id: other.id } }));
  });

  it('writes twice cleanly, builds the ready export, and one purge run removes only Due Test', { timeout: 120_000 }, async () => {
    const world = generateWorld(opts);
    await sys(() => writeWorld(prisma, world, { passwordHash: 'x', storage: null, images: null, reset: false, log }));
    const again = generateWorld(opts);
    await sys(() => writeWorld(prisma, again, { passwordHash: 'x', storage: null, images: null, reset: true, log }));
    const users = await sys(() => prisma.user.count({ where: { email: { endsWith: `@${SEED_EMAIL_DOMAIN}` } } }));
    expect(users).toBe(again.users.length);
    // --no-files: no file, so no ready export is advertised.
    expect(await sys(() => prisma.dataExport.count())).toBe(0);
    await sys(() => prisma.dataExport.createMany({ data: again.dataExports }));

    // The export file is the real ZIP the API would build, without the restricted genetic record.
    const store = new MemoryExportStore();
    const files = await renderFiles(again, null, log);
    await sys(() => writeSeedExports(prisma, again, files, log, store));
    const e = again.dataExports[0];
    const zip = new AdmZip(store.read(e.storageKey as string));
    const names = zip.getEntries().map((x) => x.entryName);
    expect(names).toContain('summary.pdf');
    expect(names.some((n) => n.startsWith('files/'))).toBe(true);
    expect(names.some((n) => n.includes('genetic'))).toBe(false);
    const row = await sys(() => prisma.dataExport.findUniqueOrThrow({ where: { id: e.id as string } }));
    expect(Number(row.sizeBytes)).toBeGreaterThan(0);
    const items = await sys(() => prisma.notification.findMany({ where: { patientProfileId: e.patientProfileId, type: 'download_ready' } }));
    expect(items).toHaveLength(1);

    const removed: string[] = [];
    const result = await runPurge({ prisma, purgeStorage: async (pid) => void removed.push(pid), deleteObject: async () => undefined, expireExports: async () => 0, now: () => now, log, emit: () => {}, environment: 'test' });
    expect(result.purged).toBe(1);
    expect(result.failures).toBe(0);
    const dueUser = again.users.find((u) => u.phoneE164 === ACCOUNT_STATE_PHONES.due);
    const dueProfile = again.profiles.find((p) => p.userId === dueUser?.id);
    expect(removed).toEqual([dueProfile?.id]);
    expect(await sys(() => prisma.user.findUnique({ where: { id: dueUser?.id as string } }))).toBeNull();
    const pending = await sys(() => prisma.user.findFirst({ where: { phoneE164: ACCOUNT_STATE_PHONES.pending } }));
    expect(pending?.accountState).toBe('PENDING_DELETION');
  });
});
