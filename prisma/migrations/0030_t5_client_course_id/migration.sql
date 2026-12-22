-- T5-18: the phone's id for a course create, so a double tap or a retry after a lost reply makes one course.
ALTER TABLE "courses" ADD COLUMN "client_course_id" UUID;
CREATE UNIQUE INDEX "courses_patient_client_course_id_key" ON "courses"("patient_profile_id", "client_course_id") WHERE "client_course_id" IS NOT NULL;
