-- Plan v2 Phase 8 T1: the notification feed (NB-01), push tokens, "reminders on this phone", the every-few-hours
-- reminder choice and the record checking reminder. ADDITIVE ONLY: nothing is dropped, rewritten or deleted.
-- Existing rows keep their values; every new column defaults to the honest "off" or the earlier behaviour.

-- 1. D7: reminders on this phone, off unless the person turns it on (or it is the first phone to ask).
ALTER TABLE "devices" ADD COLUMN "reminders_enabled" BOOLEAN NOT NULL DEFAULT false;

-- 2. D6: every few hours, remind at every dose (the earlier behaviour) or only the first of the day.
ALTER TABLE "schedule_versions"
  ADD COLUMN "every_hours_reminder" TEXT NOT NULL DEFAULT 'every_dose',
  ADD CONSTRAINT "schedule_versions_every_hours_reminder_check" CHECK ("every_hours_reminder" IN ('every_dose', 'first_dose'));

-- 3. D13: the optional "finish checking" reminder on a record, set by hand, off by default.
ALTER TABLE "health_records" ADD COLUMN "check_reminder_at" TIMESTAMP(3);

-- 4. D9: one Expo push token per signed-in phone. Used only for the generic new-phone alert.
CREATE TABLE "device_push_tokens" (
    "id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_push_tokens_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "device_push_tokens_device_id_key" ON "device_push_tokens"("device_id");
CREATE INDEX "device_push_tokens_user_id_idx" ON "device_push_tokens"("user_id");
CREATE INDEX "device_push_tokens_token_idx" ON "device_push_tokens"("token");
ALTER TABLE "device_push_tokens" ADD CONSTRAINT "device_push_tokens_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. D10, D11: the notification feed. Patient-scoped; the text is written from type and ids when the feed is read.
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "group_kind" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "record_id" UUID,
    "course_id" UUID,
    "device_id" UUID,
    "dedupe_key" TEXT NOT NULL,
    "read_at" TIMESTAMP(3),
    "done_at" TIMESTAMP(3),
    "done_reason" TEXT,
    "dismissed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_type_check" CHECK ("type" IN ('record_ready', 'record_check_reminder', 'reading_failed', 'reading_nothing_to_check', 'course_ended', 'new_phone', 'recovery_code_used', 'schedule_back', 'account_restored', 'phone_changed')),
    CONSTRAINT "notifications_group_kind_check" CHECK ("group_kind" IN ('attention', 'updates'))
);
CREATE UNIQUE INDEX "notifications_patient_profile_id_dedupe_key_key" ON "notifications"("patient_profile_id", "dedupe_key");
CREATE INDEX "notifications_patient_profile_id_created_at_idx" ON "notifications"("patient_profile_id", "created_at");
CREATE INDEX "notifications_record_id_idx" ON "notifications"("record_id");
CREATE INDEX "notifications_course_id_idx" ON "notifications"("course_id");
CREATE INDEX "notifications_device_id_idx" ON "notifications"("device_id");
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('notifications');
