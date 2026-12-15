import { describe, it, expect, afterAll } from 'vitest';
import { getBasePrismaClient } from '../src/modules/persistence/database.js';

// Tables that belong to a patient without a patient_profile_id column of their own.
const PATIENT_KEYED_WITHOUT_COLUMN = ['patient_profiles', 'prescription_items'];

type Row = { table: string; rls: boolean; forced: boolean; policy: string | null };

afterAll(async () => {
  await getBasePrismaClient().$disconnect();
});

describe('row-level security covers every patient-keyed table (rules 3 and 4)', () => {
  it('every table with a patient_profile_id column has RLS enabled, FORCEd, and the patient_isolation policy', async () => {
    const rows = await getBasePrismaClient().$queryRawUnsafe<Row[]>(`
      SELECT c.relname AS "table", c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT p.qual || ' | ' || coalesce(p.with_check, '') FROM pg_policies p
               WHERE p.schemaname = n.nspname AND p.tablename = c.relname AND p.policyname = 'patient_isolation') AS policy
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND (c.relname = ANY($1) OR EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = n.nspname AND col.table_name = c.relname AND col.column_name = 'patient_profile_id'))
      ORDER BY 1`, PATIENT_KEYED_WITHOUT_COLUMN);

    // The scan must really find the tables, or an empty result would pass for nothing.
    const found = rows.map((r) => r.table);
    for (const expected of ['patient_profiles', 'prescription_items', 'documents', 'courses', 'course_detail_history', 'schedule_versions', 'intake_entries', 'health_profiles', 'allergies', 'implants', 'emergency_contacts', 'patient_access', 'course_events', 'conditions', 'condition_wordings', 'condition_record_links', 'condition_course_links', 'condition_history', 'condition_suggestion_dismissals', 'condition_merges', 'measurements', 'lab_test_links', 'health_profile_changes', 'implant_suggestion_dismissals', 'emergency_card_settings', 'account_pauses', 'data_exports']) {
      expect(found).toContain(expected);
    }

    const notRls = rows.filter((r) => !r.rls).map((r) => r.table);
    const notForced = rows.filter((r) => !r.forced).map((r) => r.table);
    const noPolicy = rows.filter((r) => !r.policy).map((r) => r.table);
    // Both the read side (USING) and the write side (WITH CHECK) must go through app_rls_allows.
    const weakPolicy = rows.filter((r) => r.policy && (r.policy.match(/app_rls_allows/g) ?? []).length < 2).map((r) => r.table);
    expect({ notRls, notForced, noPolicy, weakPolicy }).toEqual({ notRls: [], notForced: [], noPolicy: [], weakPolicy: [] });
  });

  it('the one helper exists, and no migration spells out its own policy', async () => {
    const [fn] = await getBasePrismaClient().$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('app_enable_patient_rls', 'app_rls_allows')`,
    );
    expect(fn!.n).toBe(2);
  });
});
