-- Plan v2 Phase 12 (B4): follow-ups for the locked family design. ADDITIVE ONLY: new nullable or defaulted columns.

-- 1. The requester's own name and relationship for the person they ask to manage (or for a child they add). Kept on the
-- requester's side only: never returned to the owner. The invite carries them until a not-yet-registered number signs up.
ALTER TABLE "profile_grants" ADD COLUMN "requester_display_name" TEXT;
ALTER TABLE "profile_grants" ADD COLUMN "requester_relationship" TEXT;
ALTER TABLE "profile_grants" ADD CONSTRAINT "profile_grants_requester_relationship_check" CHECK ("requester_relationship" IS NULL OR "requester_relationship" IN ('PARENT', 'PARTNER', 'SIBLING', 'GRANDPARENT', 'LEGAL_GUARDIAN', 'OTHER'));
ALTER TABLE "profile_invites" ADD COLUMN "requester_display_name" TEXT;
ALTER TABLE "profile_invites" ADD COLUMN "requester_relationship" TEXT;
ALTER TABLE "profile_invites" ADD CONSTRAINT "profile_invites_requester_relationship_check" CHECK ("requester_relationship" IS NULL OR "requester_relationship" IN ('PARENT', 'PARTNER', 'SIBLING', 'GRANDPARENT', 'LEGAL_GUARDIAN', 'OTHER'));

-- 2. "Share my private conditions with": per manager, set by the owner. Off by default.
ALTER TABLE "profile_grants" ADD COLUMN "share_private_conditions" BOOLEAN NOT NULL DEFAULT false;
