-- CreateEnum
CREATE TYPE "BloodGroup" AS ENUM ('A_POS', 'A_NEG', 'B_POS', 'B_NEG', 'AB_POS', 'AB_NEG', 'O_POS', 'O_NEG', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AllergyStatus" AS ENUM ('HAS_ALLERGIES', 'NONE_KNOWN', 'NOT_SURE');

-- CreateEnum
CREATE TYPE "AllergyCategory" AS ENUM ('MEDICINE', 'FOOD', 'ENVIRONMENT');

-- CreateEnum
CREATE TYPE "AllergySeverity" AS ENUM ('MILD', 'MODERATE', 'SEVERE', 'NOT_SURE');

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
CREATE INDEX "allergies_patient_profile_id_deleted_at_idx" ON "allergies"("patient_profile_id", "deleted_at");

-- AddForeignKey
ALTER TABLE "health_profiles" ADD CONSTRAINT "health_profiles_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allergies" ADD CONSTRAINT "allergies_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;



-- Row-level security for the new patient tables (as in 20261203110000_row_level_security).
ALTER TABLE "health_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "health_profiles" FORCE ROW LEVEL SECURITY;
CREATE POLICY patient_isolation ON "health_profiles" USING (app_rls_allows("patient_profile_id")) WITH CHECK (app_rls_allows("patient_profile_id"));
ALTER TABLE "allergies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "allergies" FORCE ROW LEVEL SECURITY;
CREATE POLICY patient_isolation ON "allergies" USING (app_rls_allows("patient_profile_id")) WITH CHECK (app_rls_allows("patient_profile_id"));
