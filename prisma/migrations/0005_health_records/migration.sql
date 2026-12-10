-- CreateTable
CREATE TABLE "health_records" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "title" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "health_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "health_record_pages" (
    "id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "health_record_pages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "health_records_patient_profile_id_deleted_at_created_at_idx" ON "health_records"("patient_profile_id", "deleted_at", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "health_record_pages_document_id_key" ON "health_record_pages"("document_id");

-- CreateIndex
CREATE UNIQUE INDEX "health_record_pages_record_id_position_key" ON "health_record_pages"("record_id", "position");

-- AddForeignKey
ALTER TABLE "health_records" ADD CONSTRAINT "health_records_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_record_pages" ADD CONSTRAINT "health_record_pages_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "health_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_record_pages" ADD CONSTRAINT "health_record_pages_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_record_pages" ADD CONSTRAINT "health_record_pages_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('health_records');
SELECT app_enable_patient_rls('health_record_pages');
