-- T7-05: the newest consent of a kind is read on every signed-in request. ADDITIVE ONLY: one index.
CREATE INDEX "consent_records_user_id_kind_accepted_at_idx" ON "consent_records" ("user_id", "kind", "accepted_at" DESC);
