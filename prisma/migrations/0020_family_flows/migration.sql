-- Plan v2 Phase 12 (B2): flows for profiles managed by another user. ADDITIVE ONLY: one defaulted column, and the
-- notification type check widened (no existing type is removed).

-- A dependent has no login, so there is no account whose AI-reading choice applies. Its guardian sets this switch;
-- off by default. Unused for a profile with a login (that person's own consent decides).
ALTER TABLE "patient_profiles" ADD COLUMN "ai_reading_enabled" BOOLEAN NOT NULL DEFAULT false;

-- Bell items of the family flows. Params hold ids and plain names only, never health data.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_check" CHECK ("type" IN ('record_ready', 'record_check_reminder', 'reading_failed', 'reading_nothing_to_check', 'course_ended', 'new_phone', 'recovery_code_used', 'schedule_back', 'account_restored', 'phone_changed', 'download_ready', 'family_request', 'family_access_removed', 'family_turns_18', 'family_claimed', 'family_not_confirmed'));
