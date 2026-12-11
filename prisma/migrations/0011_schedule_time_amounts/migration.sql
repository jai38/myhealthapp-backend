-- Plan v2 Phase 8 D14 (RX-MAT-13): optional per-time amounts on a schedule version. Additive and nullable:
-- existing rows keep null and use the course's amountPerDose exactly as before. Same table, so its RLS policies apply unchanged.
ALTER TABLE "schedule_versions" ADD COLUMN "time_amounts" JSONB;
