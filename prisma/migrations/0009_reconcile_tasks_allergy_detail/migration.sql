-- Plan v2 Phase 7 T1: reconcile a saved record with the person's courses (S-RX-04), tasks for tests and
-- follow-ups, and the full allergy detail (PR-02). ADDITIVE ONLY: nothing is dropped, rewritten or deleted.
-- Rows that already exist keep their values; the new allergy columns default to the honest answer
-- ("Not sure", "Suspected", not yet answered), so no data update (and no RLS bypass) is needed here.

-- 1. D6: the reminder switch lives on the schedule version, off unless the person turns it on.
ALTER TABLE "schedule_versions" ADD COLUMN "reminders_on" BOOLEAN NOT NULL DEFAULT false;

-- 2. PR-02: allergies carry a kind, how sure, notes, a source and a removal reason.
ALTER TABLE "allergies"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'NOT_SURE',
  ADD COLUMN "certainty" TEXT NOT NULL DEFAULT 'SUSPECTED',
  ADD COLUMN "certainty_set" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "notes" TEXT,
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'ADDED_BY_YOU',
  ADD COLUMN "source_record_id" UUID,
  ADD COLUMN "edited_from_document" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "removal_reason" TEXT,
  ADD CONSTRAINT "allergies_kind_check" CHECK ("kind" IN ('ALLERGY', 'SIDE_EFFECT', 'NOT_SURE')),
  ADD CONSTRAINT "allergies_certainty_check" CHECK ("certainty" IN ('SUSPECTED', 'CONFIRMED')),
  ADD CONSTRAINT "allergies_source_check" CHECK ("source" IN ('ADDED_BY_YOU', 'DOCUMENT')),
  ADD CONSTRAINT "allergies_removal_reason_check" CHECK ("removal_reason" IS NULL OR "removal_reason" IN ('ADDED_BY_MISTAKE', 'RULED_OUT', 'OTHER'));
ALTER TABLE "allergies" ADD CONSTRAINT "allergies_source_record_id_fkey" FOREIGN KEY ("source_record_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "allergy_reactions" (
    "id" UUID NOT NULL,
    "allergy_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "what_happened" TEXT,
    "severity" "AllergySeverity",
    "when_year" INTEGER,
    "when_month" INTEGER,
    "what_was_done" TEXT,
    "what_was_done_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allergy_reactions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "allergy_reactions_what_done_check" CHECK ("what_was_done" IS NULL OR "what_was_done" IN ('STOPPED_IT', 'TREATED_BY_DOCTOR', 'HOSPITAL_VISIT', 'NOTHING', 'OTHER')),
    -- A month needs a year; neither is ever guessed (rule 13).
    CONSTRAINT "allergy_reactions_when_check" CHECK (("when_month" IS NULL OR "when_year" IS NOT NULL) AND ("when_month" IS NULL OR "when_month" BETWEEN 1 AND 12) AND ("when_year" IS NULL OR "when_year" BETWEEN 1900 AND 2200))
);
CREATE INDEX "allergy_reactions_allergy_id_created_at_idx" ON "allergy_reactions"("allergy_id", "created_at");
ALTER TABLE "allergy_reactions" ADD CONSTRAINT "allergy_reactions_allergy_id_fkey" FOREIGN KEY ("allergy_id") REFERENCES "allergies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "allergy_reactions" ADD CONSTRAINT "allergy_reactions_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. D7: tests and follow-ups the person added to their plan. Only ever "planned": never booked or done.
CREATE TABLE "record_tasks" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "item_id" UUID,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "around_date" DATE,
    "reminder_requested" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'planned',
    "dedupe_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "record_tasks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "record_tasks_kind_check" CHECK ("kind" IN ('test', 'followup', 'referral', 'injection')),
    CONSTRAINT "record_tasks_status_check" CHECK ("status" IN ('planned', 'cancelled'))
);
CREATE INDEX "record_tasks_patient_profile_id_status_idx" ON "record_tasks"("patient_profile_id", "status");
CREATE INDEX "record_tasks_record_id_idx" ON "record_tasks"("record_id");
-- One planned task per recommendation: a second request for the same one links to it.
CREATE UNIQUE INDEX "record_tasks_planned_dedupe_key" ON "record_tasks"("patient_profile_id", "dedupe_key") WHERE "status" = 'planned';
ALTER TABLE "record_tasks" ADD CONSTRAINT "record_tasks_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_tasks" ADD CONSTRAINT "record_tasks_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_tasks" ADD CONSTRAINT "record_tasks_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. D3, D5: the decision for each line of a saved record (also Record Only and Decide Later, so it can be resumed).
CREATE TABLE "reconcile_decisions" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "decision" TEXT NOT NULL,
    "course_id" UUID,
    "task_id" UUID,
    "current_use" TEXT,
    "current_use_at" TIMESTAMP(3),
    "checked_with_doctor" BOOLEAN NOT NULL DEFAULT false,
    "decided_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reconcile_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reconcile_decisions_decision_check" CHECK ("decision" IN ('link', 'keep_existing', 'track', 'change', 'restart', 'new_course', 'record_only', 'decide_later', 'stop', 'pause', 'add_to_plan')),
    CONSTRAINT "reconcile_decisions_current_use_check" CHECK (("current_use" IS NULL AND "current_use_at" IS NULL) OR ("current_use" IN ('yes', 'no', 'not_sure') AND "current_use_at" IS NOT NULL))
);
CREATE UNIQUE INDEX "reconcile_decisions_record_id_item_id_key" ON "reconcile_decisions"("record_id", "item_id");
CREATE INDEX "reconcile_decisions_course_id_idx" ON "reconcile_decisions"("course_id");
ALTER TABLE "reconcile_decisions" ADD CONSTRAINT "reconcile_decisions_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reconcile_decisions" ADD CONSTRAINT "reconcile_decisions_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reconcile_decisions" ADD CONSTRAINT "reconcile_decisions_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reconcile_decisions" ADD CONSTRAINT "reconcile_decisions_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reconcile_decisions" ADD CONSTRAINT "reconcile_decisions_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "record_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 5. D3: the idempotency key of a confirm request and the answer it got.
CREATE TABLE "reconcile_requests" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'processing',
    "response" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "reconcile_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reconcile_requests_status_check" CHECK ("status" IN ('processing', 'done'))
);
CREATE UNIQUE INDEX "reconcile_requests_patient_record_key_key" ON "reconcile_requests"("patient_profile_id", "record_id", "idempotency_key");
ALTER TABLE "reconcile_requests" ADD CONSTRAINT "reconcile_requests_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reconcile_requests" ADD CONSTRAINT "reconcile_requests_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('allergy_reactions');
SELECT app_enable_patient_rls('record_tasks');
SELECT app_enable_patient_rls('reconcile_decisions');
SELECT app_enable_patient_rls('reconcile_requests');
