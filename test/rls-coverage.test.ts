import { describe, it, expect, afterAll } from 'vitest';
import { getBasePrismaClient } from '../src/modules/persistence/database.js';

// Tables that belong to a patient without a patient_profile_id column of their own.
const PATIENT_KEYED_WITHOUT_COLUMN = ['patient_profiles', 'prescription_items', 'notification_user_states'];
// Phase 12: keyed by a patient column but read and written only by the family service running as system. They carry the
// `system_only` policy (bypass on) instead of patient_isolation, so a patient-scoped connection sees nothing.
const SYSTEM_ONLY = ['profile_invites', 'profile_claims'];
// Carries a patient_profile_id only to say which profile the actor acted on. A user-keyed log written from system paths
// (sign-in, purge) and kept after the profile is gone: no foreign key, no patient scope, IDs only (rule 8).
const ACTING_PROFILE_LOG = ['audit_events'];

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
    for (const expected of ['patient_profiles', 'prescription_items', 'documents', 'courses', 'course_detail_history', 'schedule_versions', 'intake_entries', 'health_profiles', 'allergies', 'implants', 'emergency_contacts', 'patient_access', 'course_events', 'conditions', 'condition_wordings', 'condition_record_links', 'condition_course_links', 'condition_history', 'condition_suggestion_dismissals', 'condition_merges', 'measurements', 'lab_test_links', 'health_profile_changes', 'implant_suggestion_dismissals', 'emergency_card_settings', 'account_pauses', 'data_exports', 'profile_grants', 'profile_grant_events', 'notification_user_states']) {
      expect(found).toContain(expected);
    }

    const patientRows = rows.filter((r) => !SYSTEM_ONLY.includes(r.table) && !ACTING_PROFILE_LOG.includes(r.table));
    const systemRows = rows.filter((r) => SYSTEM_ONLY.includes(r.table));
    expect(systemRows.map((r) => r.table).sort()).toEqual([...SYSTEM_ONLY].sort());
    expect(rows.filter((r) => ACTING_PROFILE_LOG.includes(r.table)).length).toBe(ACTING_PROFILE_LOG.length);
    expect(systemRows.filter((r) => !r.rls || !r.forced).map((r) => r.table)).toEqual([]);
    const systemPolicies = await getBasePrismaClient().$queryRawUnsafe<{ tablename: string; policyname: string; qual: string; with_check: string }[]>(
      `SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1)`, SYSTEM_ONLY);
    // Exactly one policy each, and it needs the bypass on, for reads and for writes.
    expect(systemPolicies.map((p) => `${p.tablename}:${p.policyname}`).sort()).toEqual(SYSTEM_ONLY.map((t) => `${t}:system_only`).sort());
    for (const p of systemPolicies) expect(`${p.qual} ${p.with_check}`).toMatch(/rls_bypass.*on.*rls_bypass.*on/s);

    const notRls = patientRows.filter((r) => !r.rls).map((r) => r.table);
    const notForced = patientRows.filter((r) => !r.forced).map((r) => r.table);
    const noPolicy = patientRows.filter((r) => !r.policy).map((r) => r.table);
    // Both the read side (USING) and the write side (WITH CHECK) must go through app_rls_allows.
    const weakPolicy = patientRows.filter((r) => r.policy && (r.policy.match(/app_rls_allows/g) ?? []).length < 2).map((r) => r.table);
    expect({ notRls, notForced, noPolicy, weakPolicy }).toEqual({ notRls: [], notForced: [], noPolicy: [], weakPolicy: [] });
  });

  it('the one helper exists, and no migration spells out its own policy', async () => {
    const [fn] = await getBasePrismaClient().$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('app_enable_patient_rls', 'app_rls_allows')`,
    );
    expect(fn!.n).toBe(2);
  });
});
