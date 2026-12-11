-- Plan v2 Phase 9 T2: readings, units, profile history, implant removal date and suggestions (HM-01, PR-03).
-- ADDITIVE ONLY: nothing is dropped, rewritten or deleted. The health_profiles weight columns stay (and are no longer written).
-- Every new patient table has row-level security through the one helper (hard rules 3 and 4).

-- Fixed units (HM-01 section 11.3): set by the first reading of the type or by sign-up, changed only on the Units screen.
ALTER TABLE "health_profiles" ADD COLUMN "unit_weight" TEXT;
ALTER TABLE "health_profiles" ADD COLUMN "unit_blood_sugar" TEXT;
ALTER TABLE "health_profiles" ADD COLUMN "unit_temperature" TEXT;
ALTER TABLE "health_profiles" ADD CONSTRAINT "health_profiles_unit_weight_check" CHECK ("unit_weight" IS NULL OR "unit_weight" IN ('kg', 'lb'));
ALTER TABLE "health_profiles" ADD CONSTRAINT "health_profiles_unit_blood_sugar_check" CHECK ("unit_blood_sugar" IS NULL OR "unit_blood_sugar" IN ('mg/dL', 'mmol/L'));
ALTER TABLE "health_profiles" ADD CONSTRAINT "health_profiles_unit_temperature_check" CHECK ("unit_temperature" IS NULL OR "unit_temperature" IN ('°C', '°F'));

-- Implants: the optional "taken out" month and year, and where an implant came from (a hospital record suggestion).
ALTER TABLE "implants" ADD COLUMN "removed_year" INTEGER;
ALTER TABLE "implants" ADD COLUMN "removed_month" INTEGER;
ALTER TABLE "implants" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'USER';
ALTER TABLE "implants" ADD COLUMN "source_record_id" UUID;
ALTER TABLE "implants" ADD COLUMN "source_item_id" UUID;
ALTER TABLE "implants" ADD CONSTRAINT "implants_source_check" CHECK ("source" IN ('USER', 'DOCUMENT'));
ALTER TABLE "implants" ADD CONSTRAINT "implants_removed_month_check" CHECK ("removed_month" IS NULL OR ("removed_month" BETWEEN 1 AND 12 AND "removed_year" IS NOT NULL));
ALTER TABLE "implants" ADD CONSTRAINT "implants_source_record_id_fkey" FOREIGN KEY ("source_record_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "implants" ADD CONSTRAINT "implants_source_item_id_fkey" FOREIGN KEY ("source_item_id") REFERENCES "record_reading_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "implants_source_item_id_idx" ON "implants"("source_item_id");

CREATE TABLE "measurements" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "other_name" TEXT,
    "value_text" TEXT NOT NULL,
    "value_num" DECIMAL(14,4),
    "value_num2" DECIMAL(14,4),
    "pulse_text" TEXT,
    "pulse_num" DECIMAL(14,4),
    "unit" TEXT NOT NULL,
    "taken_at" TIMESTAMP(3) NOT NULL,
    "time_known" BOOLEAN NOT NULL DEFAULT true,
    "context" TEXT,
    "notes" TEXT,
    "source" TEXT NOT NULL DEFAULT 'USER',
    "source_record_id" UUID,
    "source_item_id" UUID,
    "recorded_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "measurements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "measurements_type_check" CHECK ("type" IN ('BLOOD_PRESSURE', 'BLOOD_SUGAR', 'WEIGHT', 'TEMPERATURE', 'PULSE', 'SPO2', 'OTHER')),
    CONSTRAINT "measurements_source_check" CHECK ("source" IN ('USER', 'DOCTOR_NOTE')),
    CONSTRAINT "measurements_other_name_check" CHECK (("type" = 'OTHER') = ("other_name" IS NOT NULL)),
    CONSTRAINT "measurements_pulse_only_bp_check" CHECK ("pulse_text" IS NULL OR "type" = 'BLOOD_PRESSURE')
);
CREATE INDEX "measurements_patient_profile_id_type_taken_at_idx" ON "measurements"("patient_profile_id", "type", "taken_at");
CREATE INDEX "measurements_patient_profile_id_deleted_at_idx" ON "measurements"("patient_profile_id", "deleted_at");
CREATE INDEX "measurements_source_item_id_idx" ON "measurements"("source_item_id");
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_source_record_id_fkey" FOREIGN KEY ("source_record_id") REFERENCES "health_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_source_item_id_fkey" FOREIGN KEY ("source_item_id") REFERENCES "record_reading_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- "Same test as ..." (HM-01 11.1): the person joins one printed test name (folded for case and spaces) into another.
CREATE TABLE "lab_test_links" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "test_key" TEXT NOT NULL,
    "joined_into_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_test_links_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "lab_test_links_distinct_check" CHECK ("test_key" <> "joined_into_key")
);
CREATE UNIQUE INDEX "lab_test_links_patient_profile_id_test_key_key" ON "lab_test_links"("patient_profile_id", "test_key");
ALTER TABLE "lab_test_links" ADD CONSTRAINT "lab_test_links_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- PR-03 / D13: every change of height or blood group, with the previous value and where each value came from.
CREATE TABLE "health_profile_changes" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "previous_value" TEXT,
    "previous_unit" TEXT,
    "previous_source" TEXT,
    "new_value" TEXT,
    "new_unit" TEXT,
    "source" TEXT NOT NULL DEFAULT 'USER',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "health_profile_changes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "health_profile_changes_field_check" CHECK ("field" IN ('HEIGHT', 'BLOOD_GROUP'))
);
CREATE INDEX "health_profile_changes_patient_profile_id_field_created_at_idx" ON "health_profile_changes"("patient_profile_id", "field", "created_at");
ALTER TABLE "health_profile_changes" ADD CONSTRAINT "health_profile_changes_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- D16: "This isn't an implant" on a hospital record's implant note. The note stays on the record.
CREATE TABLE "implant_suggestion_dismissals" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "implant_suggestion_dismissals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "implant_suggestion_dismissals_item_id_key" ON "implant_suggestion_dismissals"("item_id");
CREATE INDEX "implant_suggestion_dismissals_patient_profile_id_idx" ON "implant_suggestion_dismissals"("patient_profile_id");
ALTER TABLE "implant_suggestion_dismissals" ADD CONSTRAINT "implant_suggestion_dismissals_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "implant_suggestion_dismissals" ADD CONSTRAINT "implant_suggestion_dismissals_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "record_reading_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "implant_suggestion_dismissals" ADD CONSTRAINT "implant_suggestion_dismissals_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT app_enable_patient_rls('measurements');
SELECT app_enable_patient_rls('lab_test_links');
SELECT app_enable_patient_rls('health_profile_changes');
SELECT app_enable_patient_rls('implant_suggestion_dismissals');

-- D12: the weight each profile already holds becomes its first weight reading ("Added by you"), dated at the
-- profile row's updated_at and in the unit the person typed. The number is the typed value (one decimal at most),
-- recovered exactly from the stored kilograms. The weight_* columns stay and are not written any more.
SELECT set_config('app.rls_bypass', 'on', true);

INSERT INTO "measurements" ("id", "patient_profile_id", "type", "value_text", "value_num", "unit", "taken_at", "time_known", "source", "created_at", "updated_at")
SELECT gen_random_uuid(), hp."patient_profile_id", 'WEIGHT', t.v, t.v::numeric, t.u, hp."updated_at", true, 'USER', hp."updated_at", hp."updated_at"
FROM "health_profiles" hp
CROSS JOIN LATERAL (
    SELECT COALESCE(hp."weight_unit", 'kg') AS u,
           regexp_replace(round(CASE WHEN hp."weight_unit" = 'lb' THEN hp."weight_kg" / 0.45359237 ELSE hp."weight_kg" END, 1)::text, '\.0$', '') AS v
) t
WHERE hp."weight_kg" IS NOT NULL;

UPDATE "health_profiles" SET "unit_weight" = COALESCE("weight_unit", 'kg') WHERE "weight_kg" IS NOT NULL;
