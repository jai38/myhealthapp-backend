import type { Prisma, PrismaClient } from '@prisma/client';
import { recordMeasurementAudit } from './audit.js';

/**
 * Plan v2 Phase 9 D12: weight has one home, the readings. The health profile reads the latest weight reading and
 * writes a reading when S04 (or an older client) sends a weight. The profile's own weight columns stay and are not written.
 */
export interface LatestWeight {
  id: string;
  /** As typed. */
  value: string;
  unit: string;
  takenAt: Date;
  source: 'USER' | 'DOCTOR_NOTE';
  recordedBy: string | null;
}

export interface WeightPort {
  latest(patientProfileId: string): Promise<LatestWeight | null>;
  /** Writes the first or next weight reading inside the caller's transaction and sets the weight unit when none is fixed yet. */
  createInTx(tx: Prisma.TransactionClient, args: { userId: string; patientProfileId: string; value: string; unit: 'kg' | 'lb'; takenAt: Date }): Promise<string>;
}

export class PrismaWeightPort implements WeightPort {
  constructor(private readonly prisma: PrismaClient) {}

  async latest(patientProfileId: string): Promise<LatestWeight | null> {
    const m = await this.prisma.measurement.findFirst({
      where: { patientProfileId, type: 'WEIGHT', deletedAt: null },
      orderBy: [{ takenAt: 'desc' }, { id: 'asc' }],
    });
    return m ? { id: m.id, value: m.valueText, unit: m.unit, takenAt: m.takenAt, source: m.source as 'USER' | 'DOCTOR_NOTE', recordedBy: m.recordedBy } : null;
  }

  async createInTx(tx: Prisma.TransactionClient, a: { userId: string; patientProfileId: string; value: string; unit: 'kg' | 'lb'; takenAt: Date }): Promise<string> {
    const m = await tx.measurement.create({
      data: { patientProfileId: a.patientProfileId, type: 'WEIGHT', valueText: a.value, valueNum: Number(a.value), unit: a.unit, takenAt: a.takenAt, timeKnown: true, source: 'USER', createdByUserId: a.userId },
    });
    await tx.healthProfile.updateMany({ where: { patientProfileId: a.patientProfileId, unitWeight: null }, data: { unitWeight: a.unit } });
    await recordMeasurementAudit(tx, { userId: a.userId, kind: 'CREATED', resourceId: m.id });
    return m.id;
  }
}
