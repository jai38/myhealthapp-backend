-- Row-level security (Phase 6 task 3, decision R1): a second lock behind the access guard.
--
-- The API tells Postgres, per query, which patient the request is for (app.patient_id) or that it is
-- trusted system code such as sign-in and background jobs (app.rls_bypass = 'on'). The policies
-- below return and accept only that patient's rows. FORCE makes them apply to the table owner too,
-- so the API's own database user (which owns these tables) can't skip them.
--
-- Fail closed: a connection that sets neither sees and writes no patient rows. Code that must reach
-- every patient sets the bypass explicitly: the API's system paths, the dev seed, and any later SQL
-- migration that reads or writes these tables (SELECT set_config('app.rls_bypass', 'on', true) first).
-- Superusers skip RLS by Postgres design; the API refuses to start as one in production.

CREATE OR REPLACE FUNCTION app_rls_allows(row_patient uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT
    COALESCE(current_setting('app.rls_bypass', true), '') = 'on'
    OR row_patient::text = NULLIF(current_setting('app.patient_id', true), '')
$$;

-- Tables keyed by patient_profile_id.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'documents', 'upload_intents', 'extraction_jobs', 'prescriptions', 'timeline_events',
    'medications', 'dose_logs', 'user_preferences', 'patient_access'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS patient_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY patient_isolation ON %I USING (app_rls_allows(patient_profile_id)) WITH CHECK (app_rls_allows(patient_profile_id))',
      t
    );
  END LOOP;
END $$;

-- The patient row itself.
ALTER TABLE "patient_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "patient_profiles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_isolation ON "patient_profiles";
CREATE POLICY patient_isolation ON "patient_profiles" USING (app_rls_allows("id")) WITH CHECK (app_rls_allows("id"));

-- Prescription items belong to a patient through their prescription.
ALTER TABLE "prescription_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "prescription_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_isolation ON "prescription_items";
CREATE POLICY patient_isolation ON "prescription_items"
  USING (app_rls_allows((SELECT p."patient_profile_id" FROM "prescriptions" p WHERE p."id" = "prescription_id")))
  WITH CHECK (app_rls_allows((SELECT p."patient_profile_id" FROM "prescriptions" p WHERE p."id" = "prescription_id")));
