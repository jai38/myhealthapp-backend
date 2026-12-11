-- Plan v2 Phase 9 T3 (D5, R-TL-01): course events, and the one-time backfill from what each course still holds.
-- ADDITIVE ONLY: nothing is dropped, rewritten or deleted. The new table has row-level security through the one helper
-- (hard rules 3 and 4). A course event is a history only: it makes no dose, no intake entry and no reminder (rules 14, 15).

CREATE TABLE "course_events" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "occurred_on" DATE NOT NULL,
    "occurred_to" DATE,
    "date_precision" TEXT NOT NULL DEFAULT 'DAY',
    "approximate" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "new_end_date" DATE,
    "source" TEXT NOT NULL DEFAULT 'APP',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "course_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "course_events_type_check" CHECK ("type" IN ('STARTED', 'PAUSED', 'RESUMED', 'STOPPED', 'COMPLETED', 'EXTENDED', 'RECORDED')),
    CONSTRAINT "course_events_date_precision_check" CHECK ("date_precision" IN ('DAY', 'MONTH')),
    CONSTRAINT "course_events_source_check" CHECK ("source" IN ('APP', 'BACKFILL')),
    CONSTRAINT "course_events_span_check" CHECK ("occurred_to" IS NULL OR "occurred_to" > "occurred_on"),
    CONSTRAINT "course_events_month_check" CHECK ("date_precision" <> 'MONTH' OR "occurred_on" = date_trunc('month', "occurred_on")::date)
);
CREATE INDEX "course_events_patient_profile_id_occurred_on_idx" ON "course_events"("patient_profile_id", "occurred_on");
CREATE INDEX "course_events_course_id_occurred_on_idx" ON "course_events"("course_id", "occurred_on");
ALTER TABLE "course_events" ADD CONSTRAINT "course_events_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "course_events" ADD CONSTRAINT "course_events_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT app_enable_patient_rls('course_events');

-- D5 backfill. Everything below this line is the backfill and is run by its own test. Only what is STORED is copied:
-- the first schedule version's start date, the latest pausedOn, stoppedOn and completedOn, and the dates of a recorded
-- medicine. A second pause, a resume or an extension left no date on the course, so none is made up. A prescribed-not-
-- started (INACTIVE) course has no schedule and gets no Started event (rule 11).
SELECT set_config('app.rls_bypass', 'on', true);

INSERT INTO "course_events" ("id", "patient_profile_id", "course_id", "type", "occurred_on", "source", "created_at")
SELECT gen_random_uuid(), c."patient_profile_id", c."id", 'STARTED', sv."start_date", 'BACKFILL', c."created_at"
FROM "courses" c
JOIN LATERAL (SELECT s."start_date" FROM "schedule_versions" s WHERE s."course_id" = c."id" ORDER BY s."version" ASC LIMIT 1) sv ON true
WHERE c."status" <> 'INACTIVE' AND c."source" <> 'RECORDED';

INSERT INTO "course_events" ("id", "patient_profile_id", "course_id", "type", "occurred_on", "reason", "source", "created_at")
SELECT gen_random_uuid(), c."patient_profile_id", c."id", 'PAUSED', c."paused_on", c."pause_reason", 'BACKFILL', c."updated_at"
FROM "courses" c
WHERE c."paused_on" IS NOT NULL;

INSERT INTO "course_events" ("id", "patient_profile_id", "course_id", "type", "occurred_on", "reason", "source", "created_at")
SELECT gen_random_uuid(), c."patient_profile_id", c."id", 'STOPPED', c."stopped_on", c."stop_reason", 'BACKFILL', c."updated_at"
FROM "courses" c
WHERE c."stopped_on" IS NOT NULL;

INSERT INTO "course_events" ("id", "patient_profile_id", "course_id", "type", "occurred_on", "source", "created_at")
SELECT gen_random_uuid(), c."patient_profile_id", c."id", 'COMPLETED', c."completed_on", 'BACKFILL', c."updated_at"
FROM "courses" c
WHERE c."completed_on" IS NOT NULL;

-- A recorded medicine ("Record a Medicine Taken", M04): ONE event per course, dated as the person gave it. The intake
-- entries are only read, for their dates; none is written, changed or counted.
INSERT INTO "course_events" ("id", "patient_profile_id", "course_id", "type", "occurred_on", "occurred_to", "date_precision", "approximate", "source", "created_at")
SELECT gen_random_uuid(), c."patient_profile_id", c."id", 'RECORDED',
       CASE WHEN agg."prec" = 'MONTH' THEN date_trunc('month', agg."f")::date ELSE agg."f" END,
       CASE WHEN agg."prec" = 'MONTH' THEN (CASE WHEN date_trunc('month', agg."t") > date_trunc('month', agg."f") THEN date_trunc('month', agg."t")::date END)
            ELSE (CASE WHEN agg."t" > agg."f" THEN agg."t" END) END,
       agg."prec", agg."approx", 'BACKFILL', c."created_at"
FROM "courses" c
JOIN LATERAL (
    SELECT min(x."f") AS "f", max(x."t") AS "t",
           CASE WHEN bool_or(x."month") THEN 'MONTH' ELSE 'DAY' END AS "prec",
           bool_or(x."approx") AS "approx"
    FROM (
        SELECT COALESCE(i."range_from", ((i."actual_at" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date, i."scheduled_date") AS "f",
               COALESCE(i."range_to", i."range_from", ((i."actual_at" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date, i."scheduled_date") AS "t",
               (i."precision" = 'period' OR (i."precision" = 'approximate' AND i."approx_label" IN ('this_month', 'earlier'))) AS "month",
               (i."approximate" AND NOT (i."precision" = 'approximate' AND i."approx_label" IN ('today', 'yesterday'))) AS "approx"
        FROM "intake_entries" i WHERE i."course_id" = c."id"
    ) x
) agg ON agg."f" IS NOT NULL
WHERE c."source" = 'RECORDED';
