-- CreateEnum
CREATE TYPE "PatientAccessRole" AS ENUM ('OWNER');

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

-- CreateIndex
CREATE INDEX "patient_access_patient_profile_id_idx" ON "patient_access"("patient_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "patient_access_user_id_patient_profile_id_key" ON "patient_access"("user_id", "patient_profile_id");

-- AddForeignKey
ALTER TABLE "patient_access" ADD CONSTRAINT "patient_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_access" ADD CONSTRAINT "patient_access_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: every existing patient is owned by the account that created it.
INSERT INTO "patient_access" ("id", "user_id", "patient_profile_id", "role")
SELECT gen_random_uuid(), "user_id", "id", 'OWNER' FROM "patient_profiles"
ON CONFLICT ("user_id", "patient_profile_id") DO NOTHING;
