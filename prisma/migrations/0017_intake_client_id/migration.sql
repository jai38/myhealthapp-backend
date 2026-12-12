-- Plan v2 Phase 10 T2 (D14): an optional client entry id on a dose entry, so a dose action sent again after a lost
-- connection becomes one entry, never two. ADDITIVE ONLY: nothing is dropped, rewritten or deleted. Existing entries
-- keep a null id, and Postgres allows many nulls in a unique index.
ALTER TABLE "intake_entries" ADD COLUMN "client_entry_id" UUID;

CREATE UNIQUE INDEX "intake_entries_patient_profile_id_client_entry_id_key" ON "intake_entries"("patient_profile_id", "client_entry_id");
