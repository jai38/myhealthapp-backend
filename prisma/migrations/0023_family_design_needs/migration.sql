-- Plan v2 Phase 12 (B3): the backend needs of the locked family design. ADDITIVE ONLY: new nullable or defaulted columns,
-- one new table, and the notification type check widened (no existing type is removed).

-- 1. Per-link alert switches (medicine reminders, doses not confirmed yet, records to check, Emergency card review).
-- alert_level stays, and is kept in step with the switches by the service: ALL = reminders and doses on, CRITICAL_ONLY =
-- doses only, NONE = doses off. A guardian can never have doses-not-confirmed off.
ALTER TABLE "profile_grants" ADD COLUMN "alert_medicine_reminders" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "profile_grants" ADD COLUMN "alert_doses_not_confirmed" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "profile_grants" ADD COLUMN "alert_records_to_check" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "profile_grants" ADD COLUMN "alert_emergency_card_review" BOOLEAN NOT NULL DEFAULT false;
UPDATE "profile_grants" SET "alert_medicine_reminders" = ("alert_level" = 'ALL'), "alert_doses_not_confirmed" = ("alert_level" <> 'NONE');
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_guardian_doses_check" CHECK ("role" <> 'GUARDIAN' OR "alert_doses_not_confirmed");

-- 2. The owner's own label for a manager (Child, Partner, Sibling, Other). Kept on the owner's side, never returned to the manager.
ALTER TABLE "profile_grants" ADD COLUMN "owner_relationship" TEXT;
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_owner_relationship_check" CHECK ("owner_relationship" IS NULL OR "owner_relationship" IN ('CHILD', 'PARTNER', 'SIBLING', 'OTHER'));

-- 3. "Ask for Full access" from a View-only manager, and the guardian's declaration time.
ALTER TABLE "profile_grants" ADD COLUMN "full_access_requested_at" TIMESTAMP(3);
ALTER TABLE "profile_grants" ADD COLUMN "declaration_at" TIMESTAMP(3);

-- 4. Invites: when the owner was last asked (resend is available 2 days after).
ALTER TABLE "profile_invites" ADD COLUMN "last_sent_at" TIMESTAMP(3);
UPDATE "profile_invites" SET "last_sent_at" = "created_at";
ALTER TABLE "profile_invites" ALTER COLUMN "last_sent_at" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "profile_invites" ALTER COLUMN "last_sent_at" SET NOT NULL;

-- 5. Handover: why a claim ended.
ALTER TABLE "profile_claims" ADD COLUMN "end_reason" TEXT;

-- 6. Numbers an owner blocked on Decline. Only the keyed hash and a masked form are stored.
CREATE TABLE "profile_blocked_numbers" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "phone_hmac" TEXT NOT NULL,
    "phone_masked" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profile_blocked_numbers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "profile_blocked_numbers_profile_phone_key" ON "profile_blocked_numbers"("patient_profile_id", "phone_hmac");
ALTER TABLE "profile_blocked_numbers" ADD CONSTRAINT "profile_blocked_numbers_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
SELECT app_enable_patient_rls('profile_blocked_numbers');

-- 7. Attribution: who added a record or a reading, and who checked it. Plain ids (no foreign key), null for older rows.
ALTER TABLE "health_records" ADD COLUMN "created_by_user_id" UUID;
ALTER TABLE "health_records" ADD COLUMN "checked_by_user_id" UUID;
ALTER TABLE "measurements" ADD COLUMN "created_by_user_id" UUID;
ALTER TABLE "measurements" ADD COLUMN "checked_by_user_id" UUID;

-- 8. Bell items for the owner.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_check" CHECK ("type" IN ('record_ready', 'record_check_reminder', 'reading_failed', 'reading_nothing_to_check', 'course_ended', 'new_phone', 'recovery_code_used', 'schedule_back', 'account_restored', 'phone_changed', 'download_ready', 'family_request', 'family_access_removed', 'family_turns_18', 'family_claimed', 'family_not_confirmed', 'family_schedule_changed', 'family_full_access_request', 'family_emergency_shared'));
