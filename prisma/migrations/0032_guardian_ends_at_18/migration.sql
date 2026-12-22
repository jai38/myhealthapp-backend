-- A guardian's access ends on the dependent's 18th birthday: one more end reason (the check is widened, nothing is removed).
ALTER TABLE "profile_grants" DROP CONSTRAINT "profile_grants_end_reason_check";
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_end_reason_check" CHECK ("end_reason" IS NULL OR "end_reason" IN ('DECLINED', 'REMOVED_BY_OWNER', 'STOPPED_BY_MANAGER', 'REMOVED_BY_GUARDIAN', 'REMOVED_AT_CLAIM', 'OWNER_DELETED', 'REQUEST_EXPIRED', 'ACCOUNT_DELETION', 'TURNED_18'));
