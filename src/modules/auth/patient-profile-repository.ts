import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../persistence/database.js';

/** Signup stores this when no name is given; it is not the patient's name. */
export const PLACEHOLDER_FULL_NAME = 'Patient Profile';

/** The stored name, or null when it is blank or the signup placeholder. */
export function patientNameOrNull(fullName: string | null | undefined): string | null {
  const trimmed = fullName?.trim();
  if (!trimmed || trimmed === PLACEHOLDER_FULL_NAME) return null;
  return trimmed;
}

export interface PatientProfileRepository {
  /** The patient's own name as they gave it, or null when none was given. */
  findFullName(patientProfileId: string): Promise<string | null>;
}

export class PrismaPatientProfileRepository implements PatientProfileRepository {
  constructor(private readonly prisma: PrismaClient = getPrismaClient()) {}

  async findFullName(patientProfileId: string): Promise<string | null> {
    // The auth middleware can fall back to a non-UUID id; Postgres would reject it as a uuid.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patientProfileId)) return null;
    const profile = await this.prisma.patientProfile.findUnique({
      where: { id: patientProfileId },
      select: { fullName: true },
    });
    return patientNameOrNull(profile?.fullName);
  }
}
