-- Medicine reminders are on by default (the person turns them off). Data only; no column changes. Pre-launch, so
-- existing rows are switched on. Recorded and "prescribed, not started" medicines have no schedule version, so they
-- stay without reminders. Stopped and completed courses are left as they are.

-- schedule_versions and courses force row-level security, on the migrating role too.
SELECT set_config('app.rls_bypass', 'on', false);

-- The version in force of every active (or paused) scheduled course. When-needed medicines have no reminders.
UPDATE "schedule_versions" v SET "reminders_on" = true
FROM "courses" c
WHERE c."id" = v."course_id"
  AND c."status" IN ('ACTIVE', 'PAUSED')
  AND v."as_needed" = false
  AND v."reminders_on" = false
  AND v."version" = (SELECT max(l."version") FROM "schedule_versions" l WHERE l."course_id" = v."course_id");

-- "Reminders on this phone": every account with no phone ringing gets its most recently used signed-in phone.
UPDATE "devices" SET "reminders_enabled" = true
WHERE "id" IN (
  SELECT DISTINCT ON (d."user_id") d."id"
  FROM "devices" d
  WHERE d."revoked_at" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "devices" o WHERE o."user_id" = d."user_id" AND o."revoked_at" IS NULL AND o."reminders_enabled")
  ORDER BY d."user_id", d."last_seen_at" DESC, d."created_at" DESC, d."id"
);

SELECT set_config('app.rls_bypass', '', false);
