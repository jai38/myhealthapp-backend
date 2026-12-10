-- Plan v2 Phase 5 T1: reading on records.
-- Pre-launch (owner, 3 December 2026): the old extract-job table and prescriptions.job_id are dropped without a
-- data copy. Nothing reads them any more (D12).

-- 1. health_records: the confirmed type, the save commit, the computed verification status (never client-set).
ALTER TABLE "health_records"
  ADD COLUMN "document_type" TEXT,
  ADD COLUMN "type_confirmed_at" TIMESTAMP(3),
  ADD COLUMN "saved_at" TIMESTAMP(3),
  ADD COLUMN "verification_status" TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN "document_date" DATE,
  ADD COLUMN "is_restricted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "previous_version_id" UUID,
  ADD COLUMN "split_from_record_id" UUID,
  ADD COLUMN "name_accepted_at" TIMESTAMP(3);

ALTER TABLE "health_records" ADD CONSTRAINT "health_records_document_type_check"
  CHECK ("document_type" IS NULL OR "document_type" IN ('prescription', 'laboratory_report', 'imaging_report', 'consultation', 'hospitalization', 'vaccination', 'medical_bill', 'genetic_report', 'other_document'));
ALTER TABLE "health_records" ADD CONSTRAINT "health_records_verification_status_check"
  CHECK ("verification_status" IN ('unverified', 'partially_verified', 'verified'));
ALTER TABLE "health_records" ADD CONSTRAINT "health_records_previous_version_id_fkey" FOREIGN KEY ("previous_version_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "health_records" ADD CONSTRAINT "health_records_split_from_record_id_fkey" FOREIGN KEY ("split_from_record_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "health_records_patient_profile_id_saved_at_verification_status_idx" ON "health_records"("patient_profile_id", "saved_at", "verification_status");

-- 2. health_record_pages: a split (CLR-05) adds copy rows over the same uploads. An upload still belongs to at most
--    one original record (the partial unique index keeps the old 409 race guarantee).
DROP INDEX "health_record_pages_document_id_key";
ALTER TABLE "health_record_pages"
  ADD COLUMN "is_split_copy" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pdf_page_from" INTEGER,
  ADD COLUMN "pdf_page_to" INTEGER;
CREATE UNIQUE INDEX "health_record_pages_document_id_key" ON "health_record_pages"("document_id") WHERE "is_split_copy" = false;
CREATE INDEX "health_record_pages_document_id_idx" ON "health_record_pages"("document_id");

-- 3. record_readings: one row per reading of a record; at most one is current (superseded_at IS NULL).
CREATE TABLE "record_readings" (
    "id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "requested_type" TEXT,
    "suggested_type" TEXT,
    "type_uncertain" BOOLEAN NOT NULL DEFAULT false,
    "extracted_type" TEXT,
    "content_read" BOOLEAN NOT NULL DEFAULT false,
    "mixed_segments" JSONB,
    "sections" JSONB NOT NULL DEFAULT '{}',
    "provider_name" TEXT,
    "failure_code" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "superseded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "record_readings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "record_readings_status_check" CHECK ("status" IN ('queued', 'reading', 'read', 'failed'))
);
CREATE INDEX "record_readings_record_id_idx" ON "record_readings"("record_id");
CREATE INDEX "record_readings_status_updated_at_idx" ON "record_readings"("status", "updated_at");
CREATE UNIQUE INDEX "record_readings_one_current_key" ON "record_readings"("record_id") WHERE "superseded_at" IS NULL;

-- 4. record_reading_items
CREATE TABLE "record_reading_items" (
    "id" UUID NOT NULL,
    "reading_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "group_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "section" TEXT,
    "source_page" INTEGER,
    "crop" JSONB,
    "as_written" TEXT,
    "state" TEXT NOT NULL DEFAULT 'needs_check',
    "origin" TEXT NOT NULL DEFAULT 'read',
    "checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "record_reading_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "record_reading_items_state_check" CHECK ("state" IN ('needs_check', 'confirmed', 'edited', 'unable_to_verify', 'removed', 'added_by_you', 'not_on_document')),
    CONSTRAINT "record_reading_items_origin_check" CHECK ("origin" IN ('read', 'you'))
);
CREATE INDEX "record_reading_items_reading_id_group_key_position_idx" ON "record_reading_items"("reading_id", "group_key", "position");
CREATE INDEX "record_reading_items_record_id_idx" ON "record_reading_items"("record_id");

-- 5. record_reading_fields: no confidence column on purpose (no percentages anywhere).
CREATE TABLE "record_reading_fields" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "as_written" TEXT,
    "read_value" TEXT,
    "user_value" TEXT,
    "source" TEXT NOT NULL DEFAULT 'read',
    "unclear" BOOLEAN NOT NULL DEFAULT false,
    "history" JSONB NOT NULL DEFAULT '[]',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "record_reading_fields_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "record_reading_fields_source_check" CHECK ("source" IN ('read', 'edited', 'unable', 'not_on_document'))
);
CREATE UNIQUE INDEX "record_reading_fields_item_id_key_key" ON "record_reading_fields"("item_id", "key");

ALTER TABLE "record_readings" ADD CONSTRAINT "record_readings_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_readings" ADD CONSTRAINT "record_readings_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_items" ADD CONSTRAINT "record_reading_items_reading_id_fkey" FOREIGN KEY ("reading_id") REFERENCES "record_readings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_items" ADD CONSTRAINT "record_reading_items_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_items" ADD CONSTRAINT "record_reading_items_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_fields" ADD CONSTRAINT "record_reading_fields_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_fields" ADD CONSTRAINT "record_reading_fields_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_reading_fields" ADD CONSTRAINT "record_reading_fields_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('record_readings');
SELECT app_enable_patient_rls('record_reading_items');
SELECT app_enable_patient_rls('record_reading_fields');

-- 6. D12: the old prescription extract-job API and its table go. prescriptions.job_id pointed at it.
ALTER TABLE "prescriptions" DROP CONSTRAINT "prescriptions_job_id_fkey";
DROP INDEX "prescriptions_job_id_key";
ALTER TABLE "prescriptions" DROP COLUMN "job_id";
DROP TABLE "extraction_jobs";
