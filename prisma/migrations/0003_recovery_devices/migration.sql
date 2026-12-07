-- Plan v2 T4: recovery code state, proof tokens, recovery-code attempt counters, device model.
-- Two new code purposes: CURRENT_NUMBER (P01) and RECOVERY (P02).

ALTER TYPE "OtpPurpose" ADD VALUE 'CURRENT_NUMBER';
ALTER TYPE "OtpPurpose" ADD VALUE 'RECOVERY';

-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "model" TEXT;

-- AlterTable
ALTER TABLE "second_factor_challenges" ADD COLUMN     "device_model" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "recovery_code_confirmed_at" TIMESTAMP(3),
ADD COLUMN     "recovery_code_used_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "proof_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "device_id" UUID,
    "recovery_hmac" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proof_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recovery_attempts" (
    "key_hmac" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recovery_attempts_pkey" PRIMARY KEY ("key_hmac")
);

-- CreateIndex
CREATE UNIQUE INDEX "proof_tokens_token_hash_key" ON "proof_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "proof_tokens_user_id_idx" ON "proof_tokens"("user_id");

-- CreateIndex
CREATE INDEX "recovery_attempts_updated_at_idx" ON "recovery_attempts"("updated_at");

-- AddForeignKey
ALTER TABLE "proof_tokens" ADD CONSTRAINT "proof_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Codes that existed before the confirm step counted as saved: the earlier app showed the code once and asked for the tick.
UPDATE "users" SET "recovery_code_confirmed_at" = "recovery_code_created_at"
WHERE "recovery_code_hmac" IS NOT NULL AND "recovery_code_created_at" IS NOT NULL;
