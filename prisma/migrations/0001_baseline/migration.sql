-- 0001_baseline (Plan v2, Phase 2): one fresh baseline in place of the twelve earlier migrations.
-- Today's schema minus: the email verification and password reset token tables, user_preferences,
-- patient_profiles.blood_group and patient_profiles.is_primary_account_holder.
-- Part 1 is the Prisma-generated schema. Part 2 is row-level security (Phase 6, decision R1).

-- CreateEnum
CREATE TYPE "AuthProvider" AS ENUM ('EMAIL', 'GOOGLE', 'APPLE', 'PHONE');

-- CreateEnum
CREATE TYPE "OtpDelivery" AS ENUM ('PENDING', 'SENT', 'DELIVERED', 'WHATSAPP_UNAVAILABLE', 'FAILED');

-- CreateEnum
CREATE TYPE "PatientAccessRole" AS ENUM ('OWNER');

-- CreateEnum
CREATE TYPE "BloodGroup" AS ENUM ('A_POS', 'A_NEG', 'B_POS', 'B_NEG', 'AB_POS', 'AB_NEG', 'O_POS', 'O_NEG', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AllergyStatus" AS ENUM ('HAS_ALLERGIES', 'NONE_KNOWN', 'NOT_SURE');

-- CreateEnum
CREATE TYPE "AllergyCategory" AS ENUM ('MEDICINE', 'FOOD', 'ENVIRONMENT');

-- CreateEnum
CREATE TYPE "AllergySeverity" AS ENUM ('MILD', 'MODERATE', 'SEVERE', 'NOT_SURE');

-- CreateEnum
CREATE TYPE "OtpPurpose" AS ENUM ('SIGN_IN', 'PHONE_CHANGE');

-- CreateEnum
CREATE TYPE "ConsentKind" AS ENUM ('TERMS', 'HEALTH_DATA');

-- CreateEnum
CREATE TYPE "ProcessingStatus" AS ENUM ('UPLOADED', 'EXTRACTING', 'READY_FOR_REVIEW', 'CONFIRMED', 'FAILED');

-- CreateEnum
CREATE TYPE "DocumentKind" AS ENUM ('UPLOAD', 'REPORT');

-- CreateEnum
CREATE TYPE "UploadIntentStatus" AS ENUM ('PENDING', 'VERIFYING', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('QUEUED', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "RecurrenceType" AS ENUM ('DAILY', 'MULTIPLE_DAILY', 'SPECIFIC_WEEKDAYS', 'EVERY_N_DAYS');

-- CreateEnum
CREATE TYPE "DoseStatus" AS ENUM ('PENDING', 'TAKEN', 'SKIPPED', 'SNOOZED', 'MISSED');

-- CreateEnum
CREATE TYPE "SkipReason" AS ENUM ('FELT_UNWELL', 'DOCTOR_ADVISED', 'RAN_OUT', 'SIDE_EFFECTS', 'OTHER');

-- CreateEnum
CREATE TYPE "MedicationStatus" AS ENUM ('INACTIVE', 'ACTIVE', 'PAUSED', 'COMPLETED', 'DISCONTINUED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT,
    "phone_e164" TEXT,
    "phone_verified_at" TIMESTAMP(3),
    "last_active_at" TIMESTAMP(3),
    "recovery_code_hmac" TEXT,
    "recovery_code_created_at" TIMESTAMP(3),
    "password_hash" TEXT,
    "password_changed_at" TIMESTAMP(3),
    "auth_provider" "AuthProvider" NOT NULL DEFAULT 'EMAIL',
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "date_of_birth" DATE,
    "gender" TEXT,
    "gender_self_description" TEXT,
    "contact_email" TEXT,
    "profile_completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "patient_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "original_filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_size_bytes" INTEGER NOT NULL,
    "sha256_checksum" TEXT NOT NULL,
    "status" "ProcessingStatus" NOT NULL DEFAULT 'UPLOADED',
    "kind" "DocumentKind" NOT NULL DEFAULT 'UPLOAD',
    "page_count" INTEGER,
    "image_width" INTEGER,
    "image_height" INTEGER,
    "uploaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_intents" (
    "id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "original_filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "expected_size_bytes" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed" BOOLEAN NOT NULL DEFAULT false,
    "status" "UploadIntentStatus" NOT NULL DEFAULT 'PENDING',
    "rejection_reason" TEXT,
    "verifying_started_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "upload_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extraction_jobs" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'QUEUED',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "max_retries" INTEGER NOT NULL DEFAULT 3,
    "provider_name" TEXT NOT NULL,
    "extracted_payload" JSONB,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "confirmed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "extraction_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescriptions" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "prescription_date" DATE,
    "date_is_uncertain" BOOLEAN NOT NULL DEFAULT false,
    "doctor_name" TEXT,
    "clinic_hospital_name" TEXT,
    "diagnosis" TEXT,
    "review_status" "ReviewStatus" NOT NULL DEFAULT 'CONFIRMED',
    "confirmed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prescription_items" (
    "id" UUID NOT NULL,
    "prescription_id" UUID NOT NULL,
    "name_as_written" TEXT NOT NULL,
    "normalized_medicine_name" TEXT,
    "strength" TEXT,
    "dosage_form" TEXT NOT NULL,
    "frequency_text" TEXT,
    "duration_text" TEXT,
    "route" TEXT NOT NULL DEFAULT 'ORAL',
    "instructions" TEXT,
    "is_active_medication" BOOLEAN NOT NULL DEFAULT false,
    "source_document_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prescription_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "timeline_events" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL DEFAULT 'PRESCRIPTION_RECORDED',
    "event_date" DATE NOT NULL,
    "date_is_uncertain" BOOLEAN NOT NULL DEFAULT false,
    "date_precision" TEXT NOT NULL DEFAULT 'EXACT',
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "source_document_id" UUID NOT NULL,
    "source_prescription_id" UUID,
    "is_verified" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "timeline_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "medications" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "prescription_item_id" UUID,
    "prescription_id" UUID,
    "source_document_id" UUID,
    "name_as_written" TEXT NOT NULL,
    "normalized_medicine_name" TEXT,
    "strength" TEXT,
    "dosage_form" TEXT NOT NULL,
    "route" TEXT NOT NULL DEFAULT 'ORAL',
    "prescribed_instructions" TEXT,
    "status" "MedicationStatus" NOT NULL DEFAULT 'INACTIVE',
    "start_date" DATE,
    "end_date" DATE,
    "reminder_times" JSONB,
    "notes" TEXT,
    "discontinued_reason" TEXT,
    "discontinued_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "medications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dose_logs" (
    "id" UUID NOT NULL,
    "medication_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "scheduled_time" TIMESTAMP(3) NOT NULL,
    "status" "DoseStatus" NOT NULL DEFAULT 'PENDING',
    "action_time" TIMESTAMP(3),
    "snooze_minutes" INTEGER,
    "skip_reason" "SkipReason",
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dose_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "family_id" UUID NOT NULL,
    "device_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "otp_requests" (
    "id" UUID NOT NULL,
    "phone_hmac" TEXT NOT NULL,
    "phone_e164" TEXT NOT NULL,
    "code_hmac" TEXT NOT NULL,
    "install_id_hmac" TEXT NOT NULL,
    "ip_hmac" TEXT NOT NULL,
    "terms_version" TEXT,
    "purpose" "OtpPurpose" NOT NULL DEFAULT 'SIGN_IN',
    "user_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "delivery" "OtpDelivery" NOT NULL DEFAULT 'PENDING',
    "provider_message_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "install_id_hmac" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consent_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" "ConsentKind" NOT NULL,
    "version" TEXT NOT NULL,
    "accepted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "second_factor_challenges" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "install_id_hmac" TEXT NOT NULL,
    "device_name" TEXT NOT NULL,
    "device_platform" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "second_factor_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_access" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "role" "PatientAccessRole" NOT NULL DEFAULT 'OWNER',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "patient_access_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "health_profiles" (
    "patient_profile_id" UUID NOT NULL,
    "height_cm" DECIMAL(7,3),
    "height_unit" TEXT,
    "weight_kg" DECIMAL(12,9),
    "weight_unit" TEXT,
    "blood_group" "BloodGroup",
    "allergy_status" "AllergyStatus",
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "health_profiles_pkey" PRIMARY KEY ("patient_profile_id")
);

-- CreateTable
CREATE TABLE "allergies" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "allergen_as_typed" TEXT NOT NULL,
    "matched_name" TEXT,
    "category" "AllergyCategory",
    "reaction" TEXT,
    "severity" "AllergySeverity",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "allergies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_e164_key" ON "users"("phone_e164");

-- CreateIndex
CREATE UNIQUE INDEX "patient_profiles_user_id_key" ON "patient_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "documents_storage_key_key" ON "documents"("storage_key");

-- CreateIndex
CREATE INDEX "documents_patient_profile_id_idx" ON "documents"("patient_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "upload_intents_storage_key_key" ON "upload_intents"("storage_key");

-- CreateIndex
CREATE INDEX "upload_intents_patient_profile_id_idx" ON "upload_intents"("patient_profile_id");

-- CreateIndex
CREATE INDEX "extraction_jobs_patient_profile_id_idx" ON "extraction_jobs"("patient_profile_id");

-- CreateIndex
CREATE INDEX "extraction_jobs_document_id_idx" ON "extraction_jobs"("document_id");

-- CreateIndex
CREATE INDEX "extraction_jobs_status_idx" ON "extraction_jobs"("status");

-- CreateIndex
CREATE UNIQUE INDEX "extraction_jobs_patient_profile_id_idempotency_key_key" ON "extraction_jobs"("patient_profile_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "prescriptions_job_id_key" ON "prescriptions"("job_id");

-- CreateIndex
CREATE INDEX "prescriptions_patient_profile_id_idx" ON "prescriptions"("patient_profile_id");

-- CreateIndex
CREATE INDEX "prescriptions_document_id_idx" ON "prescriptions"("document_id");

-- CreateIndex
CREATE INDEX "prescription_items_prescription_id_idx" ON "prescription_items"("prescription_id");

-- CreateIndex
CREATE INDEX "prescription_items_source_document_id_idx" ON "prescription_items"("source_document_id");

-- CreateIndex
CREATE INDEX "timeline_events_patient_profile_id_idx" ON "timeline_events"("patient_profile_id");

-- CreateIndex
CREATE INDEX "timeline_events_event_date_idx" ON "timeline_events"("event_date");

-- CreateIndex
CREATE UNIQUE INDEX "medications_prescription_item_id_key" ON "medications"("prescription_item_id");

-- CreateIndex
CREATE INDEX "medications_patient_profile_id_idx" ON "medications"("patient_profile_id");

-- CreateIndex
CREATE INDEX "medications_status_idx" ON "medications"("status");

-- CreateIndex
CREATE INDEX "dose_logs_patient_profile_id_scheduled_time_idx" ON "dose_logs"("patient_profile_id", "scheduled_time");

-- CreateIndex
CREATE UNIQUE INDEX "dose_logs_medication_id_scheduled_time_key" ON "dose_logs"("medication_id", "scheduled_time");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_user_id_idx" ON "refresh_tokens"("user_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_device_id_idx" ON "refresh_tokens"("device_id");

-- CreateIndex
CREATE UNIQUE INDEX "otp_requests_provider_message_id_key" ON "otp_requests"("provider_message_id");

-- CreateIndex
CREATE INDEX "otp_requests_phone_hmac_created_at_idx" ON "otp_requests"("phone_hmac", "created_at");

-- CreateIndex
CREATE INDEX "otp_requests_install_id_hmac_created_at_idx" ON "otp_requests"("install_id_hmac", "created_at");

-- CreateIndex
CREATE INDEX "otp_requests_ip_hmac_created_at_idx" ON "otp_requests"("ip_hmac", "created_at");

-- CreateIndex
CREATE INDEX "otp_requests_created_at_idx" ON "otp_requests"("created_at");

-- CreateIndex
CREATE INDEX "devices_user_id_idx" ON "devices"("user_id");

-- CreateIndex
CREATE INDEX "devices_user_id_install_id_hmac_idx" ON "devices"("user_id", "install_id_hmac");

-- CreateIndex
CREATE INDEX "consent_records_user_id_kind_idx" ON "consent_records"("user_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "second_factor_challenges_token_hash_key" ON "second_factor_challenges"("token_hash");

-- CreateIndex
CREATE INDEX "second_factor_challenges_user_id_idx" ON "second_factor_challenges"("user_id");

-- CreateIndex
CREATE INDEX "audit_events_user_id_idx" ON "audit_events"("user_id");

-- CreateIndex
CREATE INDEX "patient_access_patient_profile_id_idx" ON "patient_access"("patient_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "patient_access_user_id_patient_profile_id_key" ON "patient_access"("user_id", "patient_profile_id");

-- CreateIndex
CREATE INDEX "allergies_patient_profile_id_deleted_at_idx" ON "allergies"("patient_profile_id", "deleted_at");

-- AddForeignKey
ALTER TABLE "patient_profiles" ADD CONSTRAINT "patient_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_intents" ADD CONSTRAINT "upload_intents_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction_jobs" ADD CONSTRAINT "extraction_jobs_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction_jobs" ADD CONSTRAINT "extraction_jobs_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "extraction_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_confirmed_by_user_id_fkey" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescription_items" ADD CONSTRAINT "prescription_items_prescription_id_fkey" FOREIGN KEY ("prescription_id") REFERENCES "prescriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prescription_items" ADD CONSTRAINT "prescription_items_source_document_id_fkey" FOREIGN KEY ("source_document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_source_document_id_fkey" FOREIGN KEY ("source_document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timeline_events" ADD CONSTRAINT "timeline_events_source_prescription_id_fkey" FOREIGN KEY ("source_prescription_id") REFERENCES "prescriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medications" ADD CONSTRAINT "medications_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medications" ADD CONSTRAINT "medications_prescription_item_id_fkey" FOREIGN KEY ("prescription_item_id") REFERENCES "prescription_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medications" ADD CONSTRAINT "medications_prescription_id_fkey" FOREIGN KEY ("prescription_id") REFERENCES "prescriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medications" ADD CONSTRAINT "medications_source_document_id_fkey" FOREIGN KEY ("source_document_id") REFERENCES "documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dose_logs" ADD CONSTRAINT "dose_logs_medication_id_fkey" FOREIGN KEY ("medication_id") REFERENCES "medications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dose_logs" ADD CONSTRAINT "dose_logs_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "second_factor_challenges" ADD CONSTRAINT "second_factor_challenges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_access" ADD CONSTRAINT "patient_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_access" ADD CONSTRAINT "patient_access_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_profiles" ADD CONSTRAINT "health_profiles_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allergies" ADD CONSTRAINT "allergies_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------------
-- Row-level security: a second lock behind the access guard.
--
-- The API tells Postgres, per query, which patient the request is for (app.patient_id) or that it is
-- trusted system code such as sign-in and background jobs (app.rls_bypass = 'on'). The policies
-- return and accept only that patient's rows. FORCE makes them apply to the table owner too, so the
-- API's own database user (which owns these tables) can't skip them.
--
-- Fail closed: a connection that sets neither sees and writes no patient rows. Code that must reach
-- every patient sets the bypass explicitly: the API's system paths, the dev seed, and any later SQL
-- migration that reads or writes these tables (SELECT set_config('app.rls_bypass', 'on', true) first).
-- Superusers skip RLS by Postgres design; the API refuses to start as one in production.
-- ---------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_rls_allows(row_patient uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT
    COALESCE(current_setting('app.rls_bypass', true), '') = 'on'
    OR row_patient::text = NULLIF(current_setting('app.patient_id', true), '')
$$;

-- THE helper. Every patient-keyed table, now and in later migrations, gets its lock from this one
-- function: ENABLE and FORCE row-level security and the patient_isolation policy (read and write).
-- patient_key is a SQL expression that yields the patient id of a row. For a table with a
-- patient_profile_id column it is just that column name. patient_profiles uses "id"; a child table
-- with no patient column of its own uses a sub-select through its parent. Safe to run again.
CREATE OR REPLACE FUNCTION app_enable_patient_rls(tbl regclass, patient_key text DEFAULT 'patient_profile_id')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS patient_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY patient_isolation ON %s USING (app_rls_allows(%s)) WITH CHECK (app_rls_allows(%s))',
    tbl, patient_key, patient_key
  );
END $$;

-- Tables with a patient_profile_id column.
SELECT app_enable_patient_rls('documents');
SELECT app_enable_patient_rls('upload_intents');
SELECT app_enable_patient_rls('extraction_jobs');
SELECT app_enable_patient_rls('prescriptions');
SELECT app_enable_patient_rls('timeline_events');
SELECT app_enable_patient_rls('medications');
SELECT app_enable_patient_rls('dose_logs');
SELECT app_enable_patient_rls('patient_access');
SELECT app_enable_patient_rls('health_profiles');
SELECT app_enable_patient_rls('allergies');

-- The patient row itself is keyed by its own id.
SELECT app_enable_patient_rls('patient_profiles', 'id');

-- Prescription items belong to a patient through their prescription.
SELECT app_enable_patient_rls(
  'prescription_items',
  '(SELECT p."patient_profile_id" FROM "prescriptions" p WHERE p."id" = "prescription_id")'
);
