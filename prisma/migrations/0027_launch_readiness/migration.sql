-- EG-11: the public web page for account deletion sends its codes with their own purpose.
-- ADD VALUE is not used in this migration (it can't share a transaction with its use).
ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'WEB_DELETION';
