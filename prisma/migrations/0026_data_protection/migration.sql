-- Data-protection pack engineering gaps EG-03 (PR B). ADDITIVE ONLY: two nullable columns.
-- Withdrawing health-data consent starts a 30-day deletion clock; a deactivated account is held for at most 12 months,
-- after a notice.
ALTER TABLE "users" ADD COLUMN "health_consent_purge_after" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "deactivation_notice_at" TIMESTAMP(3);
CREATE INDEX "users_health_consent_purge_after_idx" ON "users"("health_consent_purge_after") WHERE "health_consent_purge_after" IS NOT NULL;
