import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * The reactions the person gave a "When" for (PR-02: month and year, or just a year), for the medical timeline (R-TL-01,
 * Plan v2 Phase 9 T3). Read only, and kept in this module so it stays the one place that reads the allergy table (hard
 * rule 4 test). A reaction with "Not sure" for the When is not returned, and a removed allergy's reactions are not either.
 * Everything here was typed by the person; nothing is read from a document.
 */
export interface DatedReaction {
  id: string;
  allergyId: string;
  allergenAsTyped: string;
  whatHappened: string | null;
  severity: string | null;
  whatWasDone: string | null;
  whenYear: number;
  whenMonth: number | null;
}

export async function listDatedReactions(db: Prisma.TransactionClient | PrismaClient, patientProfileId: string): Promise<DatedReaction[]> {
  const rows = await db.allergyReaction.findMany({
    where: { patientProfileId, whenYear: { not: null }, allergy: { deletedAt: null, patientProfileId } },
    select: {
      id: true,
      allergyId: true,
      whatHappened: true,
      severity: true,
      whatWasDone: true,
      whenYear: true,
      whenMonth: true,
      allergy: { select: { allergenAsTyped: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    allergyId: r.allergyId,
    allergenAsTyped: r.allergy.allergenAsTyped,
    whatHappened: r.whatHappened,
    severity: r.severity,
    whatWasDone: r.whatWasDone,
    whenYear: r.whenYear!,
    whenMonth: r.whenMonth,
  }));
}
