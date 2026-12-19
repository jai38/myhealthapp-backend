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
  'timeline_events', 'courses', 'course_detail_history', 'schedule_versions', 'intake_entries', 'patient_access',
  'health_records', 'health_record_pages', 'record_readings', 'record_reading_items', 'record_reading_fields',
  'allergies', 'allergy_reactions', 'record_tasks', 'reconcile_decisions', 'reconcile_requests',
  'notifications',
];

describe.skipIf(!ADMIN_URL)('row-level security on Postgres', () => {
  let admin: PrismaClient;
  let appBase: PrismaClient;
  let app: PrismaClient;
  const A = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID(), record: crypto.randomUUID(), reading: crypto.randomUUID(), item: crypto.randomUUID(), allergy: crypto.randomUUID(), reaction: crypto.randomUUID(), task: crypto.randomUUID(), decision: crypto.randomUUID(), request: crypto.randomUUID(), note: crypto.randomUUID() };
  const B = { user: crypto.randomUUID(), patient: crypto.randomUUID(), med: crypto.randomUUID(), record: crypto.randomUUID(), reading: crypto.randomUUID(), item: crypto.randomUUID(), allergy: crypto.randomUUID(), reaction: crypto.randomUUID(), task: crypto.randomUUID(), decision: crypto.randomUUID(), request: crypto.randomUUID(), note: crypto.randomUUID() };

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
      await admin.course.create({ data: { id: p.med, patientProfileId: p.patient, kind: 'medicine', nameAsWritten: 'Testmed A 500 mg' } });
      await admin.healthRecord.create({ data: { id: p.record, patientProfileId: p.patient } });
      await admin.recordReading.create({ data: { id: p.reading, recordId: p.record, patientProfileId: p.patient, requestedByUserId: p.user } });
      await admin.recordReadingItem.create({ data: { id: p.item, readingId: p.reading, recordId: p.record, patientProfileId: p.patient, groupKey: 'details', kind: 'details', position: 0 } });
      // Phase 7: allergy detail, tasks, decisions and the confirm requests.
      await admin.allergy.create({ data: { id: p.allergy, patientProfileId: p.patient, allergenAsTyped: 'Testmed A' } });
      await admin.allergyReaction.create({ data: { id: p.reaction, allergyId: p.allergy, patientProfileId: p.patient, whatHappened: 'Rash' } });
      await admin.recordTask.create({ data: { id: p.task, patientProfileId: p.patient, recordId: p.record, kind: 'test', title: 'Testmed test', dedupeKey: `test:testmed test ${p.task}` } });
      await admin.reconcileDecision.create({ data: { id: p.decision, patientProfileId: p.patient, recordId: p.record, itemId: p.item, decision: 'decide_later' } });
      await admin.notification.create({ data: { id: p.note, patientProfileId: p.patient, type: 'record_ready', groupKind: 'attention', recordId: p.record, dedupeKey: `reading_read:${p.note}` } });
      await admin.reconcileRequest.create({ data: { id: p.request, patientProfileId: p.patient, recordId: p.record, idempotencyKey: `key-${p.request}`, requestHash: 'h' } });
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
      return tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM courses WHERE id IN ('${A.med}', '${B.med}')`);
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
        await tx.course.create({ data: { patientProfileId: B.patient, kind: 'medicine', nameAsWritten: 'Testmed B' } });
      }),
    ).rejects.toThrow();
    await expect(
      appBase.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.patient_id', ${A.patient}, true), set_config('app.rls_bypass', 'off', true)`;
        const n = await tx.$executeRawUnsafe(`UPDATE courses SET notes = 'x' WHERE id = '${B.med}'`);
        if (n !== 0) throw new Error('updated another patient');
      }),
    ).resolves.toBeUndefined();
  });

  it("the API's scoped client, inside a patient request, returns only that patient's rows even with no filter", async () => {
    // Queries run when awaited, so they're awaited inside the scope, as route handlers do.
    const meds = await runAsPatient(A.patient, async () => await app.course.findMany({ where: { id: { in: [A.med, B.med] } } }));
    expect(meds.map((m) => m.id)).toEqual([A.med]);
    expect(await runAsPatient(A.patient, async () => await app.course.findUnique({ where: { id: B.med } }))).toBeNull();
    expect(await runAsPatient(A.patient, async () => await app.patientProfile.findUnique({ where: { id: B.patient } }))).toBeNull();
    const deleted = await runAsPatient(A.patient, async () => await app.course.deleteMany({ where: { id: B.med } }));
    expect(deleted.count).toBe(0);
  });

  it('a request handler awaiting a repository call stays scoped across awaits', async () => {
    const handler = async () => {
      await new Promise((r) => setTimeout(r, 5));
      const first = await app.course.findMany({ where: { id: { in: [A.med, B.med] } } });
      await new Promise((r) => setImmediate(r));
      const second = await app.course.count({ where: { id: { in: [A.med, B.med] } } });
      return { first: first.map((m) => m.id), second };
    };
    expect(await runAsPatient(A.patient, handler)).toEqual({ first: [A.med], second: 1 });
  });

  it('interactive transactions inside a patient request are scoped too', async () => {
    const ids = await runAsPatient(A.patient, async () =>
      await runTransaction(app, async (tx) => (await tx.course.findMany({ where: { id: { in: [A.med, B.med] } } })).map((m) => m.id)),
    );
    expect(ids).toEqual([A.med]);
  });

  it('fails closed: a connection that sets nothing sees and writes no patient rows', async () => {
    const seen = await appBase.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM courses WHERE id IN ('${A.med}', '${B.med}')`);
    expect(seen).toEqual([]);
    const profiles = await appBase.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM patient_profiles WHERE id IN ('${A.patient}', '${B.patient}')`);
    expect(profiles).toEqual([]);
    // The base client (no scoping wrapper) is refused too.
    expect(await appBase.course.findMany({ where: { id: { in: [A.med, B.med] } } })).toEqual([]);
    await expect(appBase.course.create({ data: { patientProfileId: A.patient, kind: 'medicine', nameAsWritten: 'x' } })).rejects.toThrow();
  });

  it('every patient table has row-level security on and forced', async () => {
    const rows = await admin.$queryRawUnsafe<Array<{ table: string; rls: boolean; forced: boolean }>>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'r'
        AND c.relname NOT IN ('audit_events', 'profile_invites', 'profile_claims') -- the acting-profile log and the two system-only tables (rls-coverage.test.ts)
        AND (c.relname IN ('prescription_items', 'patient_profiles', 'notification_user_states') OR EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = n.nspname AND col.table_name = c.relname AND col.column_name = 'patient_profile_id'))`);
    expect(rows.length).toBeGreaterThanOrEqual(11);
    expect(rows.filter((r) => !r.rls || !r.forced).map((r) => r.table)).toEqual([]);
  });

  it('no context means no access: a query outside any scope reads nothing and writes nothing', async () => {
    expect(await app.course.findMany({ where: { id: { in: [A.med, B.med] } } })).toEqual([]);
    expect(await app.patientProfile.findMany({ where: { id: { in: [A.patient, B.patient] } } })).toEqual([]);
    await expect(app.course.create({ data: { patientProfileId: A.patient, kind: 'medicine', nameAsWritten: 'x' } })).rejects.toThrow();
  });

  it('runAsSystem sees every patient, as sign-in and background jobs need', async () => {
    const meds = await runAsSystem(async () => await app.course.findMany({ where: { id: { in: [A.med, B.med] } } }));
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

  // Phase 7: allergy detail, tasks, decisions and confirm requests are patient rows too.
  it("allergies, reactions, tasks, decisions and confirm requests: scoped to A, none of B's are visible", async () => {
    const ids = async <T extends { id: string }>(q: () => Promise<T[]>) => (await runAsPatient(A.patient, async () => await q())).map((r) => r.id);
    expect(await ids(() => app.allergy.findMany({ where: { id: { in: [A.allergy, B.allergy] } } }))).toEqual([A.allergy]);
    expect(await ids(() => app.allergyReaction.findMany({ where: { id: { in: [A.reaction, B.reaction] } } }))).toEqual([A.reaction]);
    expect(await ids(() => app.recordTask.findMany({ where: { id: { in: [A.task, B.task] } } }))).toEqual([A.task]);
    expect(await ids(() => app.reconcileDecision.findMany({ where: { id: { in: [A.decision, B.decision] } } }))).toEqual([A.decision]);
    expect(await ids(() => app.reconcileRequest.findMany({ where: { id: { in: [A.request, B.request] } } }))).toEqual([A.request]);
  });

  it("can't write, change or delete another patient's allergy detail, task, decision or request while scoped to A", async () => {
    await expect(runAsPatient(A.patient, async () =>
      await app.recordTask.create({ data: { patientProfileId: B.patient, recordId: B.record, kind: 'test', title: 'x', dedupeKey: 'test:x' } }))).rejects.toThrow();
    await expect(runAsPatient(A.patient, async () =>
      await app.allergyReaction.create({ data: { allergyId: B.allergy, patientProfileId: B.patient, whatHappened: 'x' } }))).rejects.toThrow();
    await expect(runAsPatient(A.patient, async () =>
      await app.reconcileDecision.create({ data: { patientProfileId: B.patient, recordId: B.record, itemId: B.item, decision: 'track' } }))).rejects.toThrow();
    expect((await runAsPatient(A.patient, async () => await app.recordTask.updateMany({ where: { id: B.task }, data: { status: 'cancelled' } }))).count).toBe(0);
    expect((await runAsPatient(A.patient, async () => await app.allergy.updateMany({ where: { id: B.allergy }, data: { deletedAt: new Date() } }))).count).toBe(0);
    expect((await runAsPatient(A.patient, async () => await app.reconcileRequest.deleteMany({ where: { id: B.request } }))).count).toBe(0);
  });

  it('fails closed for the Phase 7 tables: a connection that sets nothing sees none of their rows', async () => {
    for (const t of ['allergies', 'allergy_reactions', 'record_tasks', 'reconcile_decisions', 'reconcile_requests']) {
      expect(await appBase.$queryRawUnsafe(`SELECT id FROM ${t}`), t).toEqual([]);
    }
  });

  // Phase 8: the notification feed is a patient table too.
  it("notifications: scoped to A, none of B's are visible, and none can be written, changed or deleted across patients", async () => {
    const ids = async <T extends { id: string }>(q: () => Promise<T[]>) => (await runAsPatient(A.patient, async () => await q())).map((r) => r.id);
    expect(await ids(() => app.notification.findMany({ where: { id: { in: [A.note, B.note] } } }))).toEqual([A.note]);
    await expect(runAsPatient(A.patient, async () =>
      await app.notification.create({ data: { patientProfileId: B.patient, type: 'new_phone', groupKind: 'attention', dedupeKey: 'x' } }))).rejects.toThrow();
    expect((await runAsPatient(A.patient, async () => await app.notification.updateMany({ where: { id: B.note }, data: { readAt: new Date() } }))).count).toBe(0);
    expect((await runAsPatient(A.patient, async () => await app.notification.deleteMany({ where: { id: B.note } }))).count).toBe(0);
  });

  it('fails closed for notifications: a connection that sets nothing sees none', async () => {
    expect(await appBase.$queryRawUnsafe(`SELECT id FROM notifications`)).toEqual([]);
  });
});
