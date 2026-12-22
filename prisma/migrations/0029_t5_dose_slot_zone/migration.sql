-- T5-04: a scheduled dose was named by (course, date, wall-clock time) with no zone. After a schedule edit from another
-- zone, a later dose with the same date and time took over the earlier dose's entry and showed Taken (rules 14, 15).
-- The entry now records the zone its slot is in, and the slot's identity includes it.
ALTER TABLE "intake_entries" ADD COLUMN "slot_time_zone" TEXT;

-- Existing entries: the zone of the schedule version that governed the dose (the latest version that had started by then),
-- else the course's latest version, else the product default. Pre-launch data only; no real users yet.
UPDATE "intake_entries" e SET "slot_time_zone" = COALESCE(
  (SELECT sv."time_zone" FROM "schedule_versions" sv
     WHERE sv."course_id" = e."course_id" AND sv."start_date" <= e."scheduled_date"
       AND (sv."effective_from" IS NULL OR sv."effective_from" <= ((e."scheduled_date"::timestamp + e."scheduled_time"::interval) AT TIME ZONE sv."time_zone"))
     ORDER BY sv."version" DESC LIMIT 1),
  (SELECT sv."time_zone" FROM "schedule_versions" sv WHERE sv."course_id" = e."course_id" ORDER BY sv."version" DESC LIMIT 1),
  'Asia/Kolkata')
WHERE e."scheduled_date" IS NOT NULL;

DROP INDEX "intake_entries_course_slot_key";
CREATE UNIQUE INDEX "intake_entries_course_slot_key" ON "intake_entries"("course_id", "scheduled_date", "scheduled_time", (COALESCE("slot_time_zone", ''))) WHERE "scheduled_date" IS NOT NULL;
