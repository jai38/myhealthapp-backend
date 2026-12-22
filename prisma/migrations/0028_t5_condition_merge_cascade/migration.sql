-- T5-03: a condition merged into another is hidden by merged_into_id. When the kept condition is purged, SET NULL made the
-- hidden row an active condition again. It must go with the kept one.
ALTER TABLE "conditions" DROP CONSTRAINT "conditions_merged_into_id_fkey";
ALTER TABLE "conditions" ADD CONSTRAINT "conditions_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "conditions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
