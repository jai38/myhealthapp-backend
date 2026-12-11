-- Plan v2 Phase 9 T4: the emergency card (EM-01, D14). ADDITIVE ONLY: nothing is dropped, rewritten or deleted.
-- One row per patient, made on the first choice or review. No row means the defaults: gender shown, Not sure
-- conditions off, nothing hidden, never reviewed. The hidden ids are the patient's own courses, conditions and
-- implants; the service checks them on write. The fingerprint is a SHA-256 of the facts the card showed at the review.

CREATE TABLE "emergency_card_settings" (
    "patient_profile_id" UUID NOT NULL,
    "show_gender" BOOLEAN NOT NULL DEFAULT true,
    "include_not_sure_conditions" BOOLEAN NOT NULL DEFAULT false,
    "hidden_course_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "hidden_condition_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "hidden_implant_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "reviewed_at" TIMESTAMP(3),
    "reviewed_fingerprint" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "emergency_card_settings_pkey" PRIMARY KEY ("patient_profile_id")
);

ALTER TABLE "emergency_card_settings" ADD CONSTRAINT "emergency_card_settings_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('emergency_card_settings');
