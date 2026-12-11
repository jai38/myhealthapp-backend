-- Plan v2 Phase 5 follow-ups: why a record was hidden, so "Open Saved Record" can be undone for a short while
-- (and nothing else can be restored through that route). Additive; no data is touched.
ALTER TABLE "health_records" ADD COLUMN "deleted_reason" TEXT;
