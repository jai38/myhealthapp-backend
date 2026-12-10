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
import { runAsPatient, runAsSystem } from '../src/modules/persistence/patient-context.js';

const ADMIN_URL = process.env.TEST_RLS_DATABASE_URL;
const ROLE = 'ayoreni_rls_test_app';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const TABLES = [
  'patient_profiles', 'documents', 'upload_intents', 'prescriptions', 'prescription_items',
  'timeline_events', 'medications', 'dose_logs', 'patient_access',
  'health_records', 'health_record_pages', 'record_readings', 'record_reading_items', 'record_reading_fields',
];

describe.skipIf(!ADMIN_URL)('row-level security on Postgres', () => {
  let admin: PrismaClient;
  let appBase: PrismaClient;
  let app: PrismaClient;
  const A = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID(), record: crypto.randomUUID(), reading: crypto.randomUUID(), item: crypto.randomUUID() };
  const B = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID(), record: crypto.randomUUID(), reading: crypto.randomUUID(), item: crypto.randomUUID() };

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
      await admin.healthRecord.create({ data: { id: p.record, patientProfileId: p.patient } });
      await admin.recordReading.create({ data: { id: p.reading, recordId: p.record, patientProfileId: p.patient, requestedByUserId: p.user } });
      await admin.recordReadingItem.create({ data: { id: p.item, readingId: p.reading, recordId: p.record, patientProfileId: p.patient, groupKey: 'details', kind: 'details', position: 0 } });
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

  it('fails closed: a connection that sets nothing sees and writes no patient rows', async () => {
    const seen = await appBase.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM medications WHERE id IN ('${A.med}', '${B.med}')`);
    expect(seen).toEqual([]);
    const profiles = await appBase.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM patient_profiles WHERE id IN ('${A.patient}', '${B.patient}')`);
    expect(profiles).toEqual([]);
    // The base client (no scoping wrapper) is refused too.
    expect(await appBase.medication.findMany({ where: { id: { in: [A.med, B.med] } } })).toEqual([]);
    await expect(appBase.medication.create({ data: { patientProfileId: A.patient, nameAsWritten: 'x', dosageForm: 'TABLET' } })).rejects.toThrow();
  });

  it('every patient table has row-level security on and forced', async () => {
    const rows = await admin.$queryRawUnsafe<Array<{ table: string; rls: boolean; forced: boolean }>>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'r'
        AND (c.relname = 'prescription_items' OR c.relname = 'patient_profiles' OR EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = n.nspname AND col.table_name = c.relname AND col.column_name = 'patient_profile_id'))`);
    expect(rows.length).toBeGreaterThanOrEqual(11);
    expect(rows.filter((r) => !r.rls || !r.forced).map((r) => r.table)).toEqual([]);
  });

  it('no context means no access: a query outside any scope reads nothing and writes nothing', async () => {
    expect(await app.medication.findMany({ where: { id: { in: [A.med, B.med] } } })).toEqual([]);
    expect(await app.patientProfile.findMany({ where: { id: { in: [A.patient, B.patient] } } })).toEqual([]);
    await expect(app.medication.create({ data: { patientProfileId: A.patient, nameAsWritten: 'x', dosageForm: 'TABLET' } })).rejects.toThrow();
  });

  it('runAsSystem sees every patient, as sign-in and background jobs need', async () => {
    const meds = await runAsSystem(async () => await app.medication.findMany({ where: { id: { in: [A.med, B.med] } } }));
    expect(meds.map((m) => m.id).sort()).toEqual([A.med, B.med].sort());
  });

  // Phase 5: health records and their readings are patient rows too.
  it("health records, readings and reading items: scoped to A, none of B's are visible", async () => {
    const [records, readings, items] = await runAsPatient(A.patient, async () => [
      (await app.healthRecord.findMany({ where: { id: { in: [A.record, B.record] } } })).map((r) => r.id),
      (await app.recordReading.findMany({ where: { id: { in: [A.reading, B.reading] } } })).map((r) => r.id),
      (await app.recordReadingItem.findMany({ where: { id: { in: [A.item, B.item] } } })).map((r) => r.id),
    ]);
    expect(records).toEqual([A.record]);
    expect(readings).toEqual([A.reading]);
    expect(items).toEqual([A.item]);
  });

  it("can't add a reading or item to another patient's record while scoped to A", async () => {
    await expect(runAsPatient(A.patient, async () =>
      await app.recordReading.create({ data: { recordId: B.record, patientProfileId: B.patient, requestedByUserId: A.user } }))).rejects.toThrow();
    await expect(runAsPatient(A.patient, async () =>
      await app.recordReadingItem.create({ data: { readingId: B.reading, recordId: B.record, patientProfileId: B.patient, groupKey: 'details', kind: 'details', position: 1 } }))).rejects.toThrow();
  });

  it("can't change or delete another patient's record or reading while scoped to A", async () => {
    const updated = await runAsPatient(A.patient, async () => await app.healthRecord.updateMany({ where: { id: B.record }, data: { title: 'x' } }));
    expect(updated.count).toBe(0);
    const deleted = await runAsPatient(A.patient, async () => await app.recordReadingItem.deleteMany({ where: { id: B.item } }));
    expect(deleted.count).toBe(0);
    expect(await runAsPatient(A.patient, async () => await app.recordReading.findUnique({ where: { id: B.reading } }))).toBeNull();
  });

  it('fails closed for records: a connection that sets nothing sees no health records or readings', async () => {
    expect(await appBase.$queryRawUnsafe(`SELECT id FROM health_records WHERE id IN ('${A.record}', '${B.record}')`)).toEqual([]);
    expect(await appBase.$queryRawUnsafe(`SELECT id FROM record_readings WHERE id IN ('${A.reading}', '${B.reading}')`)).toEqual([]);
  });
});
