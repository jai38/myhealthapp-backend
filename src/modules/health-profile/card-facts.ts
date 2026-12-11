import type { PrismaClient } from '@prisma/client';
import { loadAllergyFacts, type AllergyFacts } from './allergy-matcher.js';
import type { AllergyStatus, BloodGroup } from './store.js';

/**
 * What the emergency card (Plan v2 Phase 9 T4) needs from the health profile: the blood group, the person's answer to
 * "Do you have allergies?", and the active allergy entries. Read only, and kept in this module so it stays the one
 * place that reads the profile and allergy tables (hard rule 4 test). Everything here was typed or chosen by the person.
 */
export interface CardProfileFacts {
  bloodGroup: BloodGroup | null;
  allergyStatus: AllergyStatus | null;
  allergies: AllergyFacts[];
}

export async function loadCardProfileFacts(db: Pick<PrismaClient, 'healthProfile' | 'allergy'>, patientProfileId: string): Promise<CardProfileFacts> {
  const [profile, allergies] = await Promise.all([
    db.healthProfile.findUnique({ where: { patientProfileId }, select: { bloodGroup: true, allergyStatus: true } }),
    loadAllergyFacts(db, patientProfileId),
  ]);
  return { bloodGroup: (profile?.bloodGroup ?? null) as BloodGroup | null, allergyStatus: (profile?.allergyStatus ?? null) as AllergyStatus | null, allergies };
}
