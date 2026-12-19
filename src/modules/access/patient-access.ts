import type { PrismaClient } from '@prisma/client';

/**
 * The owner's own access row (Phase 6 task 2). The acting-profile guard (acting-profile.ts) uses it for the signed-in
 * user's own profile; a profile managed through a grant goes through GrantRepository instead.
 */
export interface PatientAccessRepository {
  hasAccess(userId: string, patientProfileId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaPatientAccessRepository implements PatientAccessRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async hasAccess(userId: string, patientProfileId: string): Promise<boolean> {
    if (!UUID.test(userId) || !UUID.test(patientProfileId)) return false;
    const row = await this.prisma.patientAccess.findFirst({
      where: { userId, patientProfileId, revokedAt: null },
      select: { id: true },
    });
    return row !== null;
  }
}
