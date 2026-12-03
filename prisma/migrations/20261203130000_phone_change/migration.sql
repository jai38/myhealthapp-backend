-- CreateEnum
CREATE TYPE "OtpPurpose" AS ENUM ('SIGN_IN', 'PHONE_CHANGE');

-- AlterTable
ALTER TABLE "otp_requests" ADD COLUMN     "purpose" "OtpPurpose" NOT NULL DEFAULT 'SIGN_IN',
ADD COLUMN     "user_id" UUID,
ALTER COLUMN "terms_version" DROP NOT NULL;

