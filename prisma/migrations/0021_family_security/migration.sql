-- Hardening of the turning-18 handover. ADDITIVE ONLY: three nullable columns on profile_claims.
-- code_hash: hash of a one-time code shown to the guardian who started the handover (the code itself is never stored).
-- claimable_after: the earliest time the young adult can finish the claim when the profile has a second guardian.
-- cancelled_by_user_id: who ended a pending handover (a plain id, no foreign key).
ALTER TABLE "profile_claims" ADD COLUMN "code_hash" TEXT;
ALTER TABLE "profile_claims" ADD COLUMN "claimable_after" TIMESTAMP(3);
ALTER TABLE "profile_claims" ADD COLUMN "cancelled_by_user_id" UUID;

-- At most one pending handover for a profile, enforced by the database too.
CREATE UNIQUE INDEX "profile_claims_one_pending_per_profile" ON "profile_claims" ("patient_profile_id") WHERE "status" = 'PENDING';

-- The database lock runs as its owner with a pinned search_path (as the design says), so it can't be steered through the
-- caller's search_path. Same body as 0019: its own lookups still run with the bypass on, then the real scope is set last.
CREATE OR REPLACE FUNCTION app_set_scope(p_patient text, p_user text, p_bypass text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_patient uuid;
  v_user uuid;
  v_ok boolean;
BEGIN
  IF p_bypass IS NULL OR p_bypass NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'app_set_scope_denied' USING ERRCODE = '42501';
  END IF;
  IF p_bypass = 'off' AND COALESCE(p_patient, '') <> '' AND COALESCE(p_user, '') <> '' THEN
    BEGIN
      v_patient := p_patient::uuid;
      v_user := p_user::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'app_set_scope_denied' USING ERRCODE = '42501';
    END;
    PERFORM set_config('app.rls_bypass', 'on', true);
    SELECT EXISTS (
      SELECT 1 FROM "patient_access" a
       WHERE a."user_id" = v_user AND a."patient_profile_id" = v_patient AND a."role" = 'OWNER' AND a."revoked_at" IS NULL
    ) OR EXISTS (
      SELECT 1 FROM "profile_grants" g
        JOIN "patient_profiles" p ON p."id" = g."patient_profile_id"
        LEFT JOIN "users" o ON o."id" = p."user_id"
       WHERE g."patient_profile_id" = v_patient AND g."grantee_user_id" = v_user AND g."status" = 'ACTIVE'
         AND (p."user_id" IS NULL OR o."account_state" = 'ACTIVE')
    ) INTO v_ok;
    IF NOT v_ok THEN
      RAISE EXCEPTION 'app_set_scope_denied' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM set_config('app.patient_id', COALESCE(p_patient, ''), true);
  PERFORM set_config('app.user_id', COALESCE(p_user, ''), true);
  PERFORM set_config('app.rls_bypass', p_bypass, true);
END $$;

-- The purge closes a deleted guardian's grant with its own end reason (the check is widened, nothing is removed).
ALTER TABLE "profile_grants" DROP CONSTRAINT "profile_grants_end_reason_check";
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_end_reason_check" CHECK ("end_reason" IS NULL OR "end_reason" IN ('DECLINED', 'REMOVED_BY_OWNER', 'STOPPED_BY_MANAGER', 'REMOVED_BY_GUARDIAN', 'REMOVED_AT_CLAIM', 'OWNER_DELETED', 'REQUEST_EXPIRED', 'ACCOUNT_DELETION'));
