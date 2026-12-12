-- Plan v2 Phase 10 T1: account lifecycle (D1 to D7). ADDITIVE ONLY: nothing is dropped, rewritten or deleted.
-- Every existing account stays ACTIVE. The enum value and the new columns have defaults, and the support
-- reference is backfilled once for the accounts that already exist.

CREATE TYPE "AccountState" AS ENUM ('ACTIVE', 'DEACTIVATED', 'PENDING_DELETION');
CREATE TYPE "ConsentAction" AS ENUM ('GRANTED', 'WITHDRAWN');
ALTER TYPE "ConsentKind" ADD VALUE IF NOT EXISTS 'AI_READING';

ALTER TABLE "users" ADD COLUMN "account_state" "AccountState" NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "users" ADD COLUMN "deactivated_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "deletion_requested_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "purge_after" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "deletion_waiting_cancelled_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "support_reference" TEXT;

-- The purge job looks for due accounts by state and date.
CREATE INDEX "users_account_state_purge_after_idx" ON "users"("account_state", "purge_after");

-- AYR- plus 6 characters from an alphabet with no look-alikes (no 0, O, 1, I or L). Random and unique, and it
-- never encodes the account id. A retry loop keeps the unique index safe in the one-in-a-billion collision.
DO $$
DECLARE
  u RECORD;
  candidate TEXT;
BEGIN
  FOR u IN SELECT "id" FROM "users" WHERE "support_reference" IS NULL LOOP
    LOOP
      candidate := 'AYR-' || (
        SELECT string_agg(substr('23456789ABCDEFGHJKMNPQRSTUVWXYZ', 1 + floor(random() * 31)::int, 1), '')
        FROM generate_series(1, 6)
      );
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "users" WHERE "support_reference" = candidate);
    END LOOP;
    UPDATE "users" SET "support_reference" = candidate WHERE "id" = u."id";
  END LOOP;
END $$;

CREATE UNIQUE INDEX "users_support_reference_key" ON "users"("support_reference");

-- Consent rows stay add-only. A withdrawal is a new row; the latest row of a kind is the current answer.
ALTER TABLE "consent_records" ADD COLUMN "action" "ConsentAction" NOT NULL DEFAULT 'GRANTED';

-- REACTIVATE and RESTORE proofs remember the phone that proved the code, so the session starts on it.
ALTER TABLE "proof_tokens" ADD COLUMN "install_id_hmac" TEXT;
ALTER TABLE "proof_tokens" ADD COLUMN "device_name" TEXT;
ALTER TABLE "proof_tokens" ADD COLUMN "device_platform" TEXT;
ALTER TABLE "proof_tokens" ADD COLUMN "device_model" TEXT;

-- D5: a stretch of time the account was deactivated or waiting for deletion.
CREATE TABLE "account_pauses" (
    "id" UUID NOT NULL,
    "patient_profile_id" UUID NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_pauses_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "account_pauses_span_check" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at")
);
CREATE INDEX "account_pauses_patient_profile_id_started_at_idx" ON "account_pauses"("patient_profile_id", "started_at");
-- At most one open pause per patient.
CREATE UNIQUE INDEX "account_pauses_one_open_key" ON "account_pauses"("patient_profile_id") WHERE "ended_at" IS NULL;
ALTER TABLE "account_pauses" ADD CONSTRAINT "account_pauses_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security through the one helper (hard rules 3 and 4).
SELECT app_enable_patient_rls('account_pauses');
