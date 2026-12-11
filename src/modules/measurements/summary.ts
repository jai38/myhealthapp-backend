import type { PrismaClient } from '@prisma/client';
import { labSummary } from './lab.js';

/**
 * The measurements row of `GET /records/summary` (Plan v2 Phase 9 D20, T2): counts and the latest entry's type and date only.
 * Never a value, a unit, a test name, a result or a judgement. The latest entry is a reading or a checked lab result.
 */
export async function measurementsSummary(prisma: PrismaClient, pid: string) {
  const [readings, latest, lab] = await Promise.all([
    prisma.measurement.count({ where: { patientProfileId: pid, deletedAt: null } }),
    prisma.measurement.findFirst({ where: { patientProfileId: pid, deletedAt: null }, orderBy: [{ takenAt: 'desc' }, { id: 'asc' }], select: { type: true, takenAt: true, timeKnown: true } }),
    labSummary(prisma, pid),
  ]);
  // A lab result carries a date only: noon UTC keeps its calendar day, and `timeKnown: false` says there is no time.
  const labAt = lab.latestDate && /^\d{4}-\d{2}-\d{2}$/.test(lab.latestDate) ? new Date(`${lab.latestDate}T12:00:00.000Z`) : null;
  let newest: { type: string; at: string; timeKnown: boolean } | null = latest ? { type: latest.type, at: latest.takenAt.toISOString(), timeKnown: latest.timeKnown } : null;
  if (labAt && (!latest || labAt.getTime() > latest.takenAt.getTime())) newest = { type: 'LAB_RESULT', at: labAt.toISOString(), timeKnown: false };
  return { readings, labResults: lab.count, latest: newest };
}
