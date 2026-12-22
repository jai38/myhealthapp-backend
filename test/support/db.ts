/**
 * Helpers for suites that touch the database. Every file that creates the app or a repository calls
 * `useDb()`, which empties every table before each test (the files in one worker share one database,
 * and other workers have their own).
 */
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { getBasePrismaClient, getPrismaClient } from '../../src/modules/persistence/database.js';
import { runAsPatient, runAsSystem } from '../../src/modules/persistence/patient-context.js';
import { ReadingService } from '../../src/modules/records/reading-service.js';
import { ExportService } from '../../src/modules/account/export/service.js';

/**
 * Readings and exports run in the background of the request that started them. A reset that deletes patients while one
 * is still writing deadlocks in Postgres (40P01), so every service that starts such work is remembered and waited for.
 */
const background = new Set<() => Promise<void>>();
const idlers = new WeakSet<object>();
function remember(service: object, idle: () => Promise<void>): void {
  if (idlers.has(service)) return;
  idlers.add(service);
  background.add(idle);
}
const kick = ReadingService.prototype.kick;
ReadingService.prototype.kick = function (this: ReadingService, ...args) {
  remember(this, () => this.idle());
  kick.apply(this, args);
};
const requestExport = ExportService.prototype.request;
ExportService.prototype.request = function (this: ExportService, ...args) {
  remember(this, () => this.whenIdle());
  return requestExport.apply(this, args);
};

/** Waits for background work, but not for ever: a test may leave a reading that is held open on purpose. */
async function settleBackground(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const giveUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 3_000);
  });
  await Promise.race([Promise.all([...background].map((idle) => idle())), giveUp]);
  clearTimeout(timer);
}

let roots: string[] | null = null;
let allTables: string[] = [];

/**
 * Empties every table. TRUNCATE costs about 130 ms across this many tables, so this deletes from the
 * tables that no foreign key points out of (users, otp_requests, audit_events) and lets the
 * ON DELETE CASCADE rules clear the rest, in a few ms. Every call then checks that nothing was left,
 * so a new table that cascades from none of them fails here instead of leaking rows between tests.
 */
export async function resetDb(): Promise<void> {
  await settleBackground();
  const prisma = getBasePrismaClient();
  const bypass = prisma.$executeRaw`SELECT set_config('app.patient_id', '', true), set_config('app.rls_bypass', 'on', true)`;
  if (!roots) {
    const rows = await prisma.$queryRaw<{ tablename: string; has_fk: boolean }[]>`
      SELECT t.tablename,
             EXISTS (SELECT 1 FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = format('%I.%I', t.schemaname, t.tablename)::regclass) AS has_fk
      FROM pg_tables t WHERE t.schemaname = 'public' AND t.tablename <> '_prisma_migrations'`;
    allTables = rows.map((r) => r.tablename);
    roots = rows.filter((r) => !r.has_fk).map((r) => r.tablename);
  }
  // Patients go first: prescriptions.confirmed_by_user_id has no cascade, so users can't go before them.
  await prisma.$transaction([bypass, prisma.$executeRawUnsafe('DELETE FROM "patient_profiles"'), ...roots.map((t) => prisma.$executeRawUnsafe(`DELETE FROM "${t}"`))]);
  // One round trip: every table must now be empty.
  const counts = allTables.map((t) => `SELECT '${t}' AS t, count(*)::int AS n FROM "${t}"`).join(' UNION ALL ');
  const [, left] = await prisma.$transaction([
    prisma.$executeRaw`SELECT set_config('app.rls_bypass', 'on', true)`,
    prisma.$queryRawUnsafe<{ t: string; n: number }[]>(counts),
  ]);
  const dirty = left.filter((r) => r.n > 0).map((r) => r.t);
  if (dirty.length > 0) throw new Error(`resetDb left rows in ${dirty.join(', ')}: make them cascade from users, or add them to the reset`);
}

/**
 * `each` (default): empty the tables before every test. `file`: once before the file's tests, for suites
 * that build one world in beforeAll and read it across tests.
 */
export function useDb(mode: 'each' | 'file' = 'each'): void {
  if (mode === 'each') {
    beforeEach(async () => {
      await resetDb();
    });
  } else {
    beforeAll(async () => {
      await resetDb();
    });
  }
  afterAll(async () => {
    await getBasePrismaClient().$disconnect();
  });
}

export interface TestPatient {
  userId: string;
  patientProfileId: string;
  /** Authorization header value for the mock auth adapter. */
  token: string;
}

/** A synthetic account with its own patient profile and an owner access row. Synthetic data only. */
export async function createPatient(opts: { fullName?: string; patientProfileId?: string; /** An older email-style account: no phone number. */ emailAccount?: boolean; /** EG-01: AI reading is opt-in. The test patient has opted in unless this is false. */ aiReading?: boolean } = {}): Promise<TestPatient> {
  const userId = crypto.randomUUID();
  const patientProfileId = opts.patientProfileId ?? crypto.randomUUID();
  const prisma: PrismaClient = getPrismaClient();
  await runAsSystem(async () => {
    await prisma.user.create({
      data: {
        id: userId,
        ...(opts.emailAccount
          ? { email: `patient-${userId}@example.com`, authProvider: 'EMAIL' as const }
          : { phoneE164: `+919${String(crypto.randomInt(0, 1e9)).padStart(9, '0')}`, authProvider: 'PHONE' as const }),
        isVerified: true,
      },
    });
    await prisma.patientProfile.create({ data: { id: patientProfileId, userId, fullName: opts.fullName ?? 'Asha Test' } });
    await prisma.patientAccess.create({ data: { userId, patientProfileId } });
    if (opts.aiReading !== false) await prisma.consentRecord.create({ data: { userId, kind: 'AI_READING', version: 'ai-reading-1', action: 'GRANTED' } });
  });
  return { userId, patientProfileId, token: `Bearer mock-access-jwt-${userId}` };
}

/** Takes the account's access to its patient away (or gives it back), as the access guard sees it. */
export async function setAccessRevoked(patient: TestPatient, revoked: boolean): Promise<void> {
  await sys(() =>
    getPrismaClient().patientAccess.updateMany({
      where: { userId: patient.userId, patientProfileId: patient.patientProfileId },
      data: { revokedAt: revoked ? new Date() : null },
    }),
  );
}

/** Run test code that reads or writes through repositories as this patient (what the access guard does). */
export function asPatient<T>(patient: TestPatient | string, fn: () => T): T {
  return runAsPatient(typeof patient === 'string' ? patient : patient.patientProfileId, fn);
}

/**
 * runAsSystem for test code that calls Prisma directly. A Prisma query is lazy, so it has to be awaited
 * inside the scope; repository methods are async and don't need this.
 */
export function sys<T>(fn: () => PromiseLike<T> | T): Promise<T> {
  return runAsSystem(async () => await fn());
}

export { runAsSystem };
