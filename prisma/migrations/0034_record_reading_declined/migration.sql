-- Save without reading: remembers that the person asked for a record not to be read, so a later type confirmation or
-- split does not send it to the AI provider. Cleared only by an explicit "read this document". Additive.
ALTER TABLE "health_records" ADD COLUMN "reading_declined" BOOLEAN NOT NULL DEFAULT false;
