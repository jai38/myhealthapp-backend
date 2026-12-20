-- Security review December 2026 (PR A). ADDITIVE ONLY.
-- EG-04: a consent receipt binds to the text it was given for.
ALTER TABLE "consent_records" ADD COLUMN "text_sha256" TEXT;
ALTER TABLE "consent_records" ADD COLUMN "language" TEXT;

-- H1: a bell item when the recovery code is replaced.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_check" CHECK ("type" IN ('record_ready', 'record_check_reminder', 'reading_failed', 'reading_nothing_to_check', 'course_ended', 'new_phone', 'recovery_code_used', 'schedule_back', 'account_restored', 'phone_changed', 'download_ready', 'family_request', 'family_access_removed', 'family_turns_18', 'family_claimed', 'family_not_confirmed', 'family_schedule_changed', 'family_full_access_request', 'family_emergency_shared', 'recovery_code_changed'));
