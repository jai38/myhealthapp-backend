-- T03-02: the instant of the scheduled dose an entry is for. Null on entries with no scheduled dose and on rows made before this.
ALTER TABLE "intake_entries" ADD COLUMN "scheduled_at" TIMESTAMP(3);
