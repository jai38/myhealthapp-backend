-- Plan v2 Phase 12 (B1): profiles managed by another user. ADDITIVE ONLY: new enums, tables and nullable or
-- defaulted columns, one relaxed NOT NULL (patient_profiles.user_id) and nothing dropped. Every existing account
-- keeps exactly its current behaviour: no grants are created, every profile is kind SELF.

-- 1. Enums. The two OtpPurpose values are not used in this migration (ADD VALUE and use can't share a transaction).
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'GRANT_CONSENT';
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'GUARDIAN_CONSENT';

CREATE TYPE "ProfileKind" AS ENUM ('SELF', 'DEPENDENT');
CREATE TYPE "GrantRole" AS ENUM ('MANAGER', 'GUARDIAN');
CREATE TYPE "AccessLevel" AS ENUM ('FULL', 'VIEW');
CREATE TYPE "GrantAlertLevel" AS ENUM ('ALL', 'CRITICAL_ONLY', 'NONE');
CREATE TYPE "GrantStatus" AS ENUM ('PENDING', 'ACTIVE', 'PENDING_OWNER_DECISION', 'REVOKED', 'EXPIRED');
CREATE TYPE "GrantConsentMethod" AS ENUM ('ADULT_OTP', 'GUARDIAN_DECLARATION_OTP', 'OWNER_KEPT_AT_CLAIM');
CREATE TYPE "ProfileGrantEventKind" AS ENUM ('REQUESTED', 'CONSENTED', 'DECLINED', 'LEVEL_CHANGED', 'ALERTS_CHANGED', 'REVOKED', 'EXPIRED', 'KEPT_AT_CLAIM', 'REMOVED_AT_CLAIM');
CREATE TYPE "ProfileInviteKind" AS ENUM ('ADULT_MANAGE', 'SECOND_GUARDIAN');
CREATE TYPE "ProfileInviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED');
CREATE TYPE "ProfileClaimStatus" AS ENUM ('PENDING', 'CLAIMED', 'CANCELLED', 'EXPIRED');

-- 2. patient_profiles: a profile may have no login (a dependent). user_id stays unique (Postgres allows many NULLs).
ALTER TABLE "patient_profiles" ALTER COLUMN "user_id" DROP NOT NULL;
ALTER TABLE "patient_profiles" ADD COLUMN "kind" "ProfileKind" NOT NULL DEFAULT 'SELF';
ALTER TABLE "patient_profiles" ADD COLUMN "created_by_user_id" UUID;
ALTER TABLE "patient_profiles" ADD COLUMN "claimed_at" TIMESTAMP(3);
ALTER TABLE "patient_profiles" ADD CONSTRAINT "patient_profiles_login_or_dependent_check" CHECK ("user_id" IS NOT NULL OR "kind" = 'DEPENDENT');
ALTER TABLE "patient_profiles" ADD CONSTRAINT "patient_profiles_dependent_dob_check" CHECK ("kind" <> 'DEPENDENT' OR "date_of_birth" IS NOT NULL);

-- 3. Small additive columns elsewhere.
ALTER TABLE "otp_requests" ADD COLUMN "subject_id" UUID;
ALTER TABLE "audit_events" ADD COLUMN "patient_profile_id" UUID;
CREATE INDEX "audit_events_patient_profile_id_created_at_idx" ON "audit_events"("patient_profile_id", "created_at");
ALTER TABLE "devices" ADD COLUMN "lock_screen_names" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "intake_entries" ADD COLUMN "recorded_by_user_id" UUID;

-- 4. profile_grants: a manager or guardian user -> a profile. Only status ACTIVE gives access.
CREATE TABLE "profile_grants" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "grantee_user_id" UUID NOT NULL,
    "role" "GrantRole" NOT NULL,
    "access_level" "AccessLevel" NOT NULL,
    "alert_level" "GrantAlertLevel" NOT NULL DEFAULT 'ALL',
    "status" "GrantStatus" NOT NULL DEFAULT 'PENDING',
    "end_reason" TEXT,
    "consent_method" "GrantConsentMethod",
    "consent_otp_verified_at" TIMESTAMP(3),
    "consent_notice_version" TEXT,
    "consented_by_user_id" UUID,
    "granted_by_user_id" UUID NOT NULL,
    "revoked_by_user_id" UUID,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consented_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_grants_pkey" PRIMARY KEY ("id"),
    -- A guardian always has full access, and critical alerts can't be switched off for a guardian.
    CONSTRAINT "profile_grants_guardian_full_check" CHECK ("role" <> 'GUARDIAN' OR "access_level" = 'FULL'),
    CONSTRAINT "profile_grants_guardian_alerts_check" CHECK ("role" <> 'GUARDIAN' OR "alert_level" <> 'NONE'),
    -- Fail closed: a grant is ACTIVE only with a recorded consent.
    CONSTRAINT "profile_grants_active_consented_check" CHECK ("status" <> 'ACTIVE' OR ("consent_method" IS NOT NULL AND "consented_at" IS NOT NULL)),
    CONSTRAINT "profile_grants_end_reason_check" CHECK ("end_reason" IS NULL OR "end_reason" IN ('DECLINED', 'REMOVED_BY_OWNER', 'STOPPED_BY_MANAGER', 'REMOVED_BY_GUARDIAN', 'REMOVED_AT_CLAIM', 'OWNER_DELETED', 'REQUEST_EXPIRED'))
);
CREATE UNIQUE INDEX "profile_grants_one_live_key" ON "profile_grants"("patient_profile_id", "grantee_user_id") WHERE "status" IN ('PENDING', 'ACTIVE', 'PENDING_OWNER_DECISION');
CREATE INDEX "profile_grants_grantee_user_id_status_idx" ON "profile_grants"("grantee_user_id", "status");
CREATE INDEX "profile_grants_patient_profile_id_status_idx" ON "profile_grants"("patient_profile_id", "status");
CREATE INDEX "profile_grants_pending_expires_at_idx" ON "profile_grants"("expires_at") WHERE "status" = 'PENDING';
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_grantee_user_id_fkey" FOREIGN KEY ("grantee_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A live GUARDIAN grant belongs on a DEPENDENT profile, and nobody holds a grant on their own profile.
CREATE OR REPLACE FUNCTION profile_grants_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p_kind "ProfileKind";
  p_owner uuid;
BEGIN
  SELECT "kind", "user_id" INTO p_kind, p_owner FROM "patient_profiles" WHERE "id" = NEW."patient_profile_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile_grants: unknown profile' USING ERRCODE = '23503';
  END IF;
  IF p_owner IS NOT NULL AND p_owner = NEW."grantee_user_id" THEN
    RAISE EXCEPTION 'profile_grants: a user cannot hold a grant on their own profile' USING ERRCODE = '23514';
  END IF;
  IF NEW."role" = 'GUARDIAN' AND NEW."status" IN ('PENDING', 'ACTIVE') AND p_kind <> 'DEPENDENT' THEN
    RAISE EXCEPTION 'profile_grants: a guardian grant needs a dependent profile' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "profile_grants_guard" BEFORE INSERT OR UPDATE OF "role", "status", "patient_profile_id", "grantee_user_id" ON "profile_grants"
  FOR EACH ROW EXECUTE FUNCTION profile_grants_guard();

-- 5. profile_grant_events: add-only consent receipts. Rows are never updated.
CREATE TABLE "profile_grant_events" (
    "id" UUID NOT NULL,
    "grant_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "event" "ProfileGrantEventKind" NOT NULL,
    "access_level" "AccessLevel",
    "notice_version" TEXT,
    "otp_verified_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_grant_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "profile_grant_events_grant_id_created_at_idx" ON "profile_grant_events"("grant_id", "created_at");
CREATE INDEX "profile_grant_events_patient_profile_id_idx" ON "profile_grant_events"("patient_profile_id");
ALTER TABLE "profile_grant_events" ADD CONSTRAINT "profile_grant_events_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "profile_grants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_grant_events" ADD CONSTRAINT "profile_grant_events_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. profile_invites: a request addressed to a phone number (only the keyed hash is stored).
CREATE TABLE "profile_invites" (
    "id" UUID NOT NULL,
    "kind" "ProfileInviteKind" NOT NULL,
    "inviter_user_id" UUID NOT NULL,
    "patient_profile_id" UUID,
    "phone_hmac" TEXT NOT NULL,
    "phone_masked" TEXT NOT NULL,
    "access_level" "AccessLevel" NOT NULL,
    "status" "ProfileInviteStatus" NOT NULL DEFAULT 'PENDING',
    "grant_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_invites_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "profile_invites_pending_phone_hmac_idx" ON "profile_invites"("phone_hmac") WHERE "status" = 'PENDING';
-- The COALESCE makes an adult invite (no profile) unique per inviter and number too: NULLs would otherwise be all distinct.
CREATE UNIQUE INDEX "profile_invites_one_pending_key" ON "profile_invites"("inviter_user_id", "phone_hmac", "kind", COALESCE("patient_profile_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "status" = 'PENDING';
CREATE INDEX "profile_invites_inviter_user_id_idx" ON "profile_invites"("inviter_user_id");
ALTER TABLE "profile_invites" ADD CONSTRAINT "profile_invites_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_invites" ADD CONSTRAINT "profile_invites_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "profile_invites" ADD CONSTRAINT "profile_invites_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "profile_grants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 7. profile_claims: the turning-18 handover.
CREATE TABLE "profile_claims" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "initiated_by_user_id" UUID NOT NULL,
    "phone_hmac" TEXT NOT NULL,
    "phone_masked" TEXT NOT NULL,
    "status" "ProfileClaimStatus" NOT NULL DEFAULT 'PENDING',
    "dob_check_attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "claimed_by_user_id" UUID,
    "claimed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_claims_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "profile_claims_attempts_check" CHECK ("dob_check_attempts" >= 0 AND "dob_check_attempts" <= 3)
);
CREATE UNIQUE INDEX "profile_claims_one_pending_key" ON "profile_claims"("patient_profile_id") WHERE "status" = 'PENDING';
CREATE INDEX "profile_claims_pending_phone_hmac_idx" ON "profile_claims"("phone_hmac") WHERE "status" = 'PENDING';
ALTER TABLE "profile_claims" ADD CONSTRAINT "profile_claims_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 8. notification_user_states: a viewer's own read and dismissed marks on someone else's bell item.
CREATE TABLE "notification_user_states" (
    "notification_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "read_at" TIMESTAMP(3),
    "dismissed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_user_states_pkey" PRIMARY KEY ("notification_id", "user_id")
);
CREATE INDEX "notification_user_states_user_id_idx" ON "notification_user_states"("user_id");
ALTER TABLE "notification_user_states" ADD CONSTRAINT "notification_user_states_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notification_user_states" ADD CONSTRAINT "notification_user_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 9. Row-level security. Patient-keyed tables go through the one helper.
SELECT app_enable_patient_rls('profile_grants');
SELECT app_enable_patient_rls('profile_grant_events');
SELECT app_enable_patient_rls(
  'notification_user_states',
  '(SELECT n."patient_profile_id" FROM "notifications" n WHERE n."id" = "notification_id")'
);

-- A manager's "profiles I manage" list has no patient scope. The user's own links are readable (read only) through
-- app.user_id, set from the verified token. A second permissive policy: it adds to patient_isolation, never replaces it.
CREATE POLICY "grantee_self" ON "profile_grants" FOR SELECT USING ("grantee_user_id"::text = NULLIF(current_setting('app.user_id', true), ''));

-- Invites and claims are read and written only by the family service running as system. A patient scope sees nothing.
ALTER TABLE "profile_invites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "profile_invites" FORCE ROW LEVEL SECURITY;
CREATE POLICY "system_only" ON "profile_invites" USING (COALESCE(current_setting('app.rls_bypass', true), '') = 'on') WITH CHECK (COALESCE(current_setting('app.rls_bypass', true), '') = 'on');
ALTER TABLE "profile_claims" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "profile_claims" FORCE ROW LEVEL SECURITY;
CREATE POLICY "system_only" ON "profile_claims" USING (COALESCE(current_setting('app.rls_bypass', true), '') = 'on') WITH CHECK (COALESCE(current_setting('app.rls_bypass', true), '') = 'on');

-- 10. The database lock. Every request's scope is set through this function, not a bare
-- set_config. With a patient AND a user, it raises unless that user holds the patient's live OWNER row or an ACTIVE grant
-- (whose owner account, if any, is ACTIVE). So a bug that set the wrong patient fails in the database, and a revoke
-- committed mid-request stops the request's next query. Trusted code with no user (system, workers) is not checked here;
-- it never carries a patient's token. The lookups run with the bypass on, then the real scope is set last.
CREATE OR REPLACE FUNCTION app_set_scope(p_patient text, p_user text, p_bypass text) RETURNS void LANGUAGE plpgsql AS $$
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

-- 11. Backfill, with the bypass on (as in 0013 and 0014). Every existing profile is kind SELF (the column default).
-- Each login profile must have an OWNER access row: any that lacks one gets it (expected zero), and the migration
-- fails if any profile is still without one. No grants are created.
SELECT set_config('app.rls_bypass', 'on', true);
INSERT INTO "patient_access" ("id", "user_id", "patient_profile_id", "role")
SELECT gen_random_uuid(), p."user_id", p."id", 'OWNER'
FROM "patient_profiles" p
WHERE p."user_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "patient_access" a WHERE a."patient_profile_id" = p."id" AND a."user_id" = p."user_id");
DO $$
DECLARE
  missing integer;
BEGIN
  SELECT count(*) INTO missing FROM "patient_profiles" p
   WHERE p."user_id" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "patient_access" a WHERE a."patient_profile_id" = p."id" AND a."user_id" = p."user_id" AND a."role" = 'OWNER');
  IF missing <> 0 THEN
    RAISE EXCEPTION '0019 backfill: % profiles still have no OWNER access row', missing;
  END IF;
END $$;
