-- Plan v2 Phase 9 T1: medical conditions (R-CON-01). ADDITIVE ONLY: nothing is dropped, rewritten or deleted.
-- Every table is patient-scoped with row-level security through the one helper (hard rules 3 and 4).

CREATE TABLE "conditions" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "name_as_typed" TEXT NOT NULL,
    "matched_name" TEXT,
    "status" TEXT NOT NULL,
    "certainty" TEXT NOT NULL,
    "since_year" INTEGER,
    "since_month" INTEGER,
    "until_year" INTEGER,
    "until_month" INTEGER,
    "notes" TEXT,
    "is_private" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL DEFAULT 'ADDED_BY_YOU',
    "source_record_id" UUID,
    "edited_from_document" BOOLEAN NOT NULL DEFAULT false,
    "removal_reason" TEXT,
    "merged_into_id" UUID,
    "merged_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "conditions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conditions_status_check" CHECK ("status" IN ('CURRENT', 'PAST', 'NOT_SURE')),
    CONSTRAINT "conditions_certainty_check" CHECK ("certainty" IN ('CONFIRMED', 'SUSPECTED')),
    CONSTRAINT "conditions_source_check" CHECK ("source" IN ('ADDED_BY_YOU', 'DOCUMENT')),
    CONSTRAINT "conditions_removal_reason_check" CHECK ("removal_reason" IS NULL OR "removal_reason" IN ('ADDED_BY_MISTAKE', 'RULED_OUT', 'OTHER')),
    CONSTRAINT "conditions_since_month_check" CHECK ("since_month" IS NULL OR ("since_month" BETWEEN 1 AND 12 AND "since_year" IS NOT NULL)),
    CONSTRAINT "conditions_until_month_check" CHECK ("until_month" IS NULL OR ("until_month" BETWEEN 1 AND 12 AND "until_year" IS NOT NULL))
);
CREATE INDEX "conditions_patient_profile_id_deleted_at_idx" ON "conditions"("patient_profile_id", "deleted_at");
ALTER TABLE "conditions" ADD CONSTRAINT "conditions_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "conditions" ADD CONSTRAINT "conditions_source_record_id_fkey" FOREIGN KEY ("source_record_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "conditions" ADD CONSTRAINT "conditions_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "conditions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "condition_wordings" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "condition_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "item_id" UUID,
    "wording" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "condition_wordings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "condition_wordings_item_id_key" ON "condition_wordings"("item_id");
CREATE INDEX "condition_wordings_condition_id_idx" ON "condition_wordings"("condition_id");
CREATE INDEX "condition_wordings_record_id_idx" ON "condition_wordings"("record_id");
ALTER TABLE "condition_wordings" ADD CONSTRAINT "condition_wordings_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_wordings" ADD CONSTRAINT "condition_wordings_condition_id_fkey" FOREIGN KEY ("condition_id") REFERENCES "conditions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_wordings" ADD CONSTRAINT "condition_wordings_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_wordings" ADD CONSTRAINT "condition_wordings_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "condition_record_links" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "condition_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "condition_record_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "condition_record_links_condition_id_record_id_key" ON "condition_record_links"("condition_id", "record_id");
CREATE INDEX "condition_record_links_record_id_idx" ON "condition_record_links"("record_id");
ALTER TABLE "condition_record_links" ADD CONSTRAINT "condition_record_links_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_record_links" ADD CONSTRAINT "condition_record_links_condition_id_fkey" FOREIGN KEY ("condition_id") REFERENCES "conditions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_record_links" ADD CONSTRAINT "condition_record_links_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "condition_course_links" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "condition_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "condition_course_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "condition_course_links_condition_id_course_id_key" ON "condition_course_links"("condition_id", "course_id");
CREATE INDEX "condition_course_links_course_id_idx" ON "condition_course_links"("course_id");
ALTER TABLE "condition_course_links" ADD CONSTRAINT "condition_course_links_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_course_links" ADD CONSTRAINT "condition_course_links_condition_id_fkey" FOREIGN KEY ("condition_id") REFERENCES "conditions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_course_links" ADD CONSTRAINT "condition_course_links_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "condition_history" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "condition_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "related_condition_id" UUID,
    "record_id" UUID,
    "merge_id" UUID,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "condition_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "condition_history_condition_id_created_at_idx" ON "condition_history"("condition_id", "created_at");
ALTER TABLE "condition_history" ADD CONSTRAINT "condition_history_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_history" ADD CONSTRAINT "condition_history_condition_id_fkey" FOREIGN KEY ("condition_id") REFERENCES "conditions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "condition_suggestion_dismissals" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "condition_suggestion_dismissals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "condition_suggestion_dismissals_item_id_key" ON "condition_suggestion_dismissals"("item_id");
CREATE INDEX "condition_suggestion_dismissals_patient_profile_id_idx" ON "condition_suggestion_dismissals"("patient_profile_id");
ALTER TABLE "condition_suggestion_dismissals" ADD CONSTRAINT "condition_suggestion_dismissals_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_suggestion_dismissals" ADD CONSTRAINT "condition_suggestion_dismissals_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "condition_suggestion_dismissals" ADD CONSTRAINT "condition_suggestion_dismissals_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "condition_merges" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "kept_id" UUID NOT NULL,
    "merged_id" UUID NOT NULL,
    "snapshot" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undone_at" TIMESTAMP(3),

    CONSTRAINT "condition_merges_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "condition_merges_kept_id_idx" ON "condition_merges"("kept_id");
ALTER TABLE "condition_merges" ADD CONSTRAINT "condition_merges_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT app_enable_patient_rls('conditions');
SELECT app_enable_patient_rls('condition_wordings');
SELECT app_enable_patient_rls('condition_record_links');
SELECT app_enable_patient_rls('condition_course_links');
SELECT app_enable_patient_rls('condition_history');
SELECT app_enable_patient_rls('condition_suggestion_dismissals');
SELECT app_enable_patient_rls('condition_merges');
