/**
 * Row-level security on a real Postgres (Phase 6 task 3). Skipped unless TEST_RLS_DATABASE_URL points
 * at a THROWAWAY, migrated database reached as a superuser: the suite takes ownership of the patient
 * tables for a test role, so never point it at dev or prod. Synthetic rows only.
 *
 * It connects as a non-superuser role that OWNS the tables, as the API does in production, so it also
 * proves FORCE ROW LEVEL SECURITY: the owner can't skip the policies either.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { withRowLevelSecurity, runTransaction } from '../src/modules/persistence/database.js';
import { runAsPatient } from '../src/modules/persistence/patient-context.js';

const ADMIN_URL = process.env.TEST_RLS_DATABASE_URL;
const ROLE = 'ayoreni_rls_test_app';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const TABLES = [
  'patient_profiles', 'documents', 'upload_intents', 'extraction_jobs', 'prescriptions', 'prescription_items',
  'timeline_events', 'medications', 'dose_logs', 'user_preferences', 'patient_access',
];

describe.skipIf(!ADMIN_URL)('row-level security on Postgres', () => {
  let admin: PrismaClient;
  let appBase: PrismaClient;
  let app: PrismaClient;
  const A = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID() };
  const B = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID() };

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: ADMIN_URL });
    await admin.$executeRawUnsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN CREATE ROLE ${ROLE} LOGIN; END IF; END $$`);
    await admin.$executeRawUnsafe(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    await admin.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    for (const t of TABLES) await admin.$executeRawUnsafe(`ALTER TABLE "${t}" OWNER TO ${ROLE}`);

    for (const p of [A, B]) {
      await admin.user.create({ data: { id: p.user, phoneE164: `+9198765${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`, authProvider: 'PHONE', isVerified: true } });
      await admin.patientProfile.create({ data: { id: p.patient, userId: p.user, fullName: 'Asha Test' } });
      await admin.patientAccess.create({ data: { userId: p.user, patientProfileId: p.patient } });
      await admin.medication.create({ data: { id: p.med, patientProfileId: p.patient, nameAsWritten: 'Testmed A 500 mg', dosageForm: 'TABLET' } });
    }

    const url = new URL(ADMIN_URL!);
    url.username = ROLE;
    url.password = PASSWORD;
    appBase = new PrismaClient({ datasourceUrl: url.toString() });
    app = withRowLevelSecurity(appBase);
  });

  afterAll(async () => {
    await admin?.$disconnect();
    await appBase?.$disconnect();
  });

  it('raw SQL as the owning app role, scoped to A, sees none of B', async () => {
    const rows = await appBase.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.patient_id', ${A.patient}, true), set_config('app.rls_bypass', 'off', true)`;
      return tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM medications WHERE id IN ('${A.med}', '${B.med}')`);
    });
    expect(rows.map((r) => r.id)).toEqual([A.med]);

    const direct = await appBase.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.patient_id', ${A.patient}, true), set_config('app.rls_bypass', 'off', true)`;
      return tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM patient_profiles WHERE id = '${B.patient}'`);
    });
    expect(direct).toEqual([]);
  });

  it("can't write a row for another patient while scoped to A", async () => {
    await expect(
      appBase.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.patient_id', ${A.patient}, true), set_config('app.rls_bypass', 'off', true)`;
        await tx.medication.create({ data: { patientProfileId: B.patient, nameAsWritten: 'Testmed B', dosageForm: 'TABLET' } });
      }),
    ).rejects.toThrow();
    await expect(
      appBase.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.patient_id', ${A.patient}, true), set_config('app.rls_bypass', 'off', true)`;
        const n = await tx.$executeRawUnsafe(`UPDATE medications SET notes = 'x' WHERE id = '${B.med}'`);
        if (n !== 0) throw new Error('updated another patient');
      }),
    ).resolves.toBeUndefined();
  });

  it("the API's scoped client, inside a patient request, returns only that patient's rows even with no filter", async () => {
    // Queries run when awaited, so they're awaited inside the scope, as route handlers do.
    const meds = await runAsPatient(A.patient, async () => await app.medication.findMany({ where: { id: { in: [A.med, B.med] } } }));
    expect(meds.map((m) => m.id)).toEqual([A.med]);
    expect(await runAsPatient(A.patient, async () => await app.medication.findUnique({ where: { id: B.med } }))).toBeNull();
    expect(await runAsPatient(A.patient, async () => await app.patientProfile.findUnique({ where: { id: B.patient } }))).toBeNull();
    const deleted = await runAsPatient(A.patient, async () => await app.medication.deleteMany({ where: { id: B.med } }));
    expect(deleted.count).toBe(0);
  });

  it('a request handler awaiting a repository call stays scoped across awaits', async () => {
    const handler = async () => {
      await new Promise((r) => setTimeout(r, 5));
      const first = await app.medication.findMany({ where: { id: { in: [A.med, B.med] } } });
      await new Promise((r) => setImmediate(r));
      const second = await app.medication.count({ where: { id: { in: [A.med, B.med] } } });
      return { first: first.map((m) => m.id), second };
    };
    expect(await runAsPatient(A.patient, handler)).toEqual({ first: [A.med], second: 1 });
  });

  it('interactive transactions inside a patient request are scoped too', async () => {
    const ids = await runAsPatient(A.patient, async () =>
      await runTransaction(app, async (tx) => (await tx.medication.findMany({ where: { id: { in: [A.med, B.med] } } })).map((m) => m.id)),
    );
    expect(ids).toEqual([A.med]);
  });

  it('system code (no patient request) sees both, as sign-in and background jobs need', async () => {
    const meds = await app.medication.findMany({ where: { id: { in: [A.med, B.med] } } });
    expect(meds.map((m) => m.id).sort()).toEqual([A.med, B.med].sort());
  });
});
