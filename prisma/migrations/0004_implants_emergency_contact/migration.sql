-- CreateEnum
CREATE TYPE "ImplantKind" AS ENUM ('PACEMAKER', 'STENT', 'JOINT_REPLACEMENT', 'EYE_LENS', 'OTHER');

-- CreateEnum
CREATE TYPE "ImplantRemovalReason" AS ENUM ('ADDED_BY_MISTAKE', 'TAKEN_OUT', 'OTHER');

-- CreateTable
CREATE TABLE "implants" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "ImplantKind",
    "body_location" TEXT,
    "placed_year" INTEGER,
    "placed_month" INTEGER,
    "hospital" TEXT,
    "brand_model" TEXT,
    "serial_number" TEXT,
    "notes" TEXT,
    "removal_reason" "ImplantRemovalReason",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "implants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "emergency_contacts" (
    "patient_profile_id" UUID NOT NULL,
    "name" TEXT,
    "relationship" TEXT,
    "phone_e164" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "emergency_contacts_pkey" PRIMARY KEY ("patient_profile_id")
);

-- CreateIndex
CREATE INDEX "implants_patient_profile_id_deleted_at_idx" ON "implants"("patient_profile_id", "deleted_at");

-- AddForeignKey
ALTER TABLE "implants" ADD CONSTRAINT "implants_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "emergency_contacts" ADD CONSTRAINT "emergency_contacts_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('implants');
SELECT app_enable_patient_rls('emergency_contacts');
