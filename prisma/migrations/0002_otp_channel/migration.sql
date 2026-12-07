-- Phone sign-in v1.2: codes record how they were sent (WhatsApp first, SMS as the backup).
CREATE TYPE "OtpChannel" AS ENUM ('WHATSAPP', 'SMS');

ALTER TABLE "otp_requests" ADD COLUMN "channel" "OtpChannel" NOT NULL DEFAULT 'WHATSAPP';
