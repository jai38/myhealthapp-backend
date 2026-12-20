-- Fix for 0021: app_set_scope was pinned to `search_path = pg_catalog, public`, so on a database whose tables live in
-- another schema (dev uses `schema=dev`) its lookups of patient_access, profile_grants, patient_profiles and users
-- missed the real tables and refused every patient-scoped request. Pin it to the schema the migration runs in instead
-- (public where the tables are in public, so prod and CI are unchanged). The body is not touched.
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION app_set_scope(text, text, text) SET search_path = pg_catalog, %I', current_schema());
END $$;
