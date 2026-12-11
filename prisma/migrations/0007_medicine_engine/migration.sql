-- Plan v2 Phase 6 T1: the medicine engine (courses, schedule versions, intake entries).
-- Pre-launch (owner, 3 December 2026): DESTRUCTIVE. The old medications and dose_logs tables, their enums and the
-- /medications API are dropped without a data copy. Nothing real depends on them (D1). The legacy prescription
-- tables stay; they no longer link to a medication.

-- 1. The old engine goes.
DROP TABLE "dose_logs";
DROP TABLE "medications";
DROP TYPE "DoseStatus";
DROP TYPE "SkipReason";
DROP TYPE "MedicationStatus";

-- 2. courses
CREATE TABLE "courses" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "name_as_written" TEXT NOT NULL,
    "normalized_medicine_name" TEXT,
    "strength" TEXT,
    "form" TEXT,
    "amount_per_dose" TEXT,
    "food_timing" TEXT,
    "instructions" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "paused_on" DATE,
    "pause_reason" TEXT,
    "stopped_on" DATE,
    "stop_reason" TEXT,
    "completed_on" DATE,
    "taken_for" TEXT,
    "suggested_by" TEXT,
    "route" TEXT,
    "system_of_medicine" TEXT,
    "source" TEXT NOT NULL DEFAULT 'ADDED_BY_YOU',
    "previous_course_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "courses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "courses_kind_check" CHECK ("kind" IN ('medicine', 'supplement')),
    CONSTRAINT "courses_status_check" CHECK ("status" IN ('ACTIVE', 'PAUSED', 'DISCONTINUED', 'COMPLETED', 'INACTIVE')),
    CONSTRAINT "courses_source_check" CHECK ("source" IN ('ADDED_BY_YOU', 'RECORDED', 'PRESCRIBED')),
    CONSTRAINT "courses_suggested_by_check" CHECK ("suggested_by" IS NULL OR "suggested_by" IN ('MYSELF', 'DOCTOR', 'PHARMACIST', 'FAMILY_FRIEND')),
    CONSTRAINT "courses_food_timing_check" CHECK ("food_timing" IS NULL OR "food_timing" IN ('BEFORE_FOOD', 'WITH_FOOD', 'AFTER_FOOD', 'ANY_TIME'))
);
CREATE INDEX "courses_patient_profile_id_status_idx" ON "courses"("patient_profile_id", "status");

-- 3. course_detail_history: the details an edit replaced
CREATE TABLE "course_detail_history" (
    "id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "name_as_written" TEXT NOT NULL,
    "strength" TEXT,
    "form" TEXT,
    "amount_per_dose" TEXT,
    "food_timing" TEXT,
    "instructions" TEXT,
    "notes" TEXT,
    "replaced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "course_detail_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "course_detail_history_course_id_replaced_at_idx" ON "course_detail_history"("course_id", "replaced_at");

-- 4. schedule_versions: a change adds a row; earlier rows are never rewritten
CREATE TABLE "schedule_versions" (
    "id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "times_of_day" TEXT[],
    "days_of_week" INTEGER[],
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "as_needed" BOOLEAN NOT NULL DEFAULT false,
    "interval_days" INTEGER,
    "interval_hours" INTEGER,
    "interval_from" TEXT,
    "interval_to" TEXT,
    "time_zone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "effective_from" TIMESTAMP(3),
    "effective_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "schedule_versions_pkey" PRIMARY KEY ("id"),
    -- B1: a version either is as-needed with no times, or has at least one explicit time. Never a default.
    CONSTRAINT "schedule_versions_times_check" CHECK (("as_needed" AND cardinality("times_of_day") = 0) OR (NOT "as_needed" AND cardinality("times_of_day") >= 1)),
    CONSTRAINT "schedule_versions_interval_check" CHECK (
      ("interval_days" IS NULL OR ("interval_days" BETWEEN 2 AND 30 AND NOT "as_needed" AND "interval_hours" IS NULL))
      AND ("interval_hours" IS NULL OR ("interval_hours" BETWEEN 1 AND 12 AND NOT "as_needed" AND "interval_from" IS NOT NULL AND "interval_to" IS NOT NULL))),
    CONSTRAINT "schedule_versions_end_after_start_check" CHECK ("end_date" IS NULL OR "end_date" >= "start_date")
);
CREATE UNIQUE INDEX "schedule_versions_course_id_version_key" ON "schedule_versions"("course_id", "version");

-- 5. intake_entries: only ever written by an explicit action of the person (rules 14, 15)
CREATE TABLE "intake_entries" (
    "id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "scheduled_date" DATE,
    "scheduled_time" TEXT,
    "actual_at" TIMESTAMP(3),
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "skip_reason" TEXT,
    "precision" TEXT NOT NULL DEFAULT 'exact',
    "approximate" BOOLEAN NOT NULL DEFAULT false,
    "approx_label" TEXT,
    "range_from" DATE,
    "range_to" DATE,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "intake_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "intake_entries_status_check" CHECK ("status" IN ('taken', 'skipped', 'missed')),
    CONSTRAINT "intake_entries_slot_check" CHECK (("scheduled_date" IS NULL) = ("scheduled_time" IS NULL)),
    CONSTRAINT "intake_entries_precision_check" CHECK ("precision" IN ('exact', 'day', 'approximate', 'period')),
    -- Only an exact entry has a time; any other precision keeps the range the person gave, never an invented time.
    CONSTRAINT "intake_entries_taken_time_check" CHECK (("status" = 'taken' AND "precision" = 'exact') = ("actual_at" IS NOT NULL)),
    CONSTRAINT "intake_entries_range_check" CHECK (
      ("precision" = 'exact' AND "range_from" IS NULL AND "range_to" IS NULL AND "approx_label" IS NULL AND NOT "approximate")
      OR ("precision" <> 'exact' AND "status" = 'taken' AND "scheduled_date" IS NULL AND "range_from" IS NOT NULL AND "range_to" IS NOT NULL AND "range_to" >= "range_from"
          AND ("precision" <> 'approximate' OR "approximate"))),
    CONSTRAINT "intake_entries_skip_reason_check" CHECK ("skip_reason" IS NULL OR ("status" = 'skipped' AND "skip_reason" IN ('FELT_UNWELL', 'DOCTOR_ADVISED', 'RAN_OUT', 'SIDE_EFFECTS', 'OTHER'))),
    -- Skipped and missed are about a scheduled dose, so they name one.
    CONSTRAINT "intake_entries_slot_required_check" CHECK ("status" = 'taken' OR "scheduled_date" IS NOT NULL)
);
CREATE INDEX "intake_entries_course_id_occurred_at_idx" ON "intake_entries"("course_id", "occurred_at");
CREATE INDEX "intake_entries_patient_profile_id_scheduled_date_idx" ON "intake_entries"("patient_profile_id", "scheduled_date");
-- One entry per scheduled dose.
CREATE UNIQUE INDEX "intake_entries_course_slot_key" ON "intake_entries"("course_id", "scheduled_date", "scheduled_time") WHERE "scheduled_date" IS NOT NULL;

-- 6. Foreign keys
ALTER TABLE "courses" ADD CONSTRAINT "courses_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "courses" ADD CONSTRAINT "courses_previous_course_id_fkey" FOREIGN KEY ("previous_course_id") REFERENCES "courses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "course_detail_history" ADD CONSTRAINT "course_detail_history_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "course_detail_history" ADD CONSTRAINT "course_detail_history_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "intake_entries" ADD CONSTRAINT "intake_entries_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "intake_entries" ADD CONSTRAINT "intake_entries_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 7. Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('courses');
SELECT app_enable_patient_rls('course_detail_history');
SELECT app_enable_patient_rls('schedule_versions');
SELECT app_enable_patient_rls('intake_entries');
