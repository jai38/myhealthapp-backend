-- Plan v2 Phase 10 T3 (D8, D9): "Download my data". One row per export request. ADDITIVE ONLY: a new table, a
-- wider check on notifications.type for the download_ready item, and nothing dropped or rewritten.
CREATE TABLE "data_exports" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "include_genetic" BOOLEAN NOT NULL DEFAULT false,
    "for_deletion" BOOLEAN NOT NULL DEFAULT false,
    "storage_key" TEXT,
    "size_bytes" BIGINT,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "ready_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "downloaded_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_exports_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "data_exports_status_check" CHECK ("status" IN ('queued', 'building', 'ready', 'failed', 'expired')),
    -- D9: exports/<patientProfileId>/<exportId>, both lowercase UUIDs, nothing else.
    CONSTRAINT "data_exports_storage_key_check" CHECK (
      "storage_key" IS NULL OR "storage_key" = 'exports/' || "patient_profile_id"::text || '/' || "id"::text
    )
);
CREATE INDEX "data_exports_patient_profile_id_requested_at_idx" ON "data_exports"("patient_profile_id", "requested_at");
CREATE INDEX "data_exports_status_expires_at_idx" ON "data_exports"("status", "expires_at");
-- At most one export queued or building per patient (D8: a second request is 409 EXPORT_IN_PROGRESS).
CREATE UNIQUE INDEX "data_exports_one_running_key" ON "data_exports"("patient_profile_id") WHERE "status" IN ('queued', 'building');
ALTER TABLE "data_exports" ADD CONSTRAINT "data_exports_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "data_exports" ADD CONSTRAINT "data_exports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('data_exports');

-- D8: the "Your Ayoreni file is ready" bell item.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_check" CHECK ("type" IN ('record_ready', 'record_check_reminder', 'reading_failed', 'reading_nothing_to_check', 'course_ended', 'new_phone', 'recovery_code_used', 'schedule_back', 'account_restored', 'phone_changed', 'download_ready'));
