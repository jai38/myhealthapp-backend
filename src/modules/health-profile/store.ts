import { Prisma, type PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { recordAudit, type AuditTarget } from './audit.js';
import type { AllergyCategory } from './allergens.js';
import type { HeightUnit, WeightUnit } from './units.js';

export type BloodGroup = 'A_POS' | 'A_NEG' | 'B_POS' | 'B_NEG' | 'AB_POS' | 'AB_NEG' | 'O_POS' | 'O_NEG' | 'UNKNOWN';
export type AllergyStatus = 'HAS_ALLERGIES' | 'NONE_KNOWN' | 'NOT_SURE';
export type AllergySeverity = 'MILD' | 'MODERATE' | 'SEVERE' | 'NOT_SURE';

export interface HealthProfileRow {
  heightCm: Prisma.Decimal | null;
  heightUnit: HeightUnit | null;
  weightKg: Prisma.Decimal | null;
  weightUnit: WeightUnit | null;
  bloodGroup: BloodGroup | null;
  allergyStatus: AllergyStatus | null;
}

export interface AllergyRow {
  id: string;
  patientProfileId: string;
  allergenAsTyped: string;
  matchedName: string | null;
  category: AllergyCategory | null;
  reaction: string | null;
  severity: AllergySeverity | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type AllergyInput = Pick<AllergyRow, 'allergenAsTyped' | 'matchedName' | 'category' | 'reaction' | 'severity'>;

/**
 * Every call takes the patient from the access guard and filters by it; Postgres row-level
 * security checks the same patient again (Phase 6 task 3).
 */
export interface HealthProfileStore {
  getProfile(patientProfileId: string): Promise<HealthProfileRow | null>;
  /** Fields left out stay as they are; null clears. With `audit`, the audit row is written in the same transaction. */
  upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>, audit?: Omit<AuditTarget, 'resourceId'>): Promise<HealthProfileRow>;
  listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]>;
  /** Saving an allergy also answers the question: the status becomes HAS_ALLERGIES, in the same transaction as the audit row. */
  createAllergy(patientProfileId: string, input: AllergyInput, userId: string): Promise<AllergyRow>;
  /** Null when the allergy isn't this patient's or is deleted. */
  updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>, userId: string): Promise<AllergyRow | null>;
  /** Sets deletedAt; the row and its values stay as history. False when not this patient's or already deleted. */
  softDeleteAllergy(patientProfileId: string, id: string, now: Date, userId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaHealthProfileStore implements HealthProfileStore {
  constructor(private readonly prisma: PrismaClient) {}

  async getProfile(patientProfileId: string): Promise<HealthProfileRow | null> {
    const p = await this.prisma.healthProfile.findUnique({ where: { patientProfileId } });
    return p ? (toProfile(p) as HealthProfileRow) : null;
  }

  async upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>, audit?: Omit<AuditTarget, 'resourceId'>): Promise<HealthProfileRow> {
    const p = await runTransaction(this.prisma, async (tx) => {
      const row = await tx.healthProfile.upsert({
        where: { patientProfileId },
        create: { patientProfileId, ...patch },
        update: patch,
      });
      if (audit) await recordAudit(tx, { ...audit, resourceId: patientProfileId });
      return row;
    });
    return toProfile(p) as HealthProfileRow;
  }

  async listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]> {
    return (await this.prisma.allergy.findMany({
      where: { patientProfileId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    })) as AllergyRow[];
  }

  async createAllergy(patientProfileId: string, input: AllergyInput, userId: string): Promise<AllergyRow> {
    return runTransaction(this.prisma, async (tx) => {
      const row = await tx.allergy.create({ data: { patientProfileId, ...input } });
      await tx.healthProfile.upsert({
        where: { patientProfileId },
        create: { patientProfileId, allergyStatus: 'HAS_ALLERGIES' },
        update: { allergyStatus: 'HAS_ALLERGIES' },
      });
      await recordAudit(tx, { userId, kind: 'ALLERGY_CREATED', resourceId: row.id });
      return row as AllergyRow;
    });
  }

  async updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>, userId: string): Promise<AllergyRow | null> {
    if (!UUID.test(id)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.allergy.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: patch });
      if (updated.count !== 1) return null;
      await recordAudit(tx, { userId, kind: 'ALLERGY_UPDATED', resourceId: id });
      return (await tx.allergy.findFirst({ where: { id, patientProfileId } })) as AllergyRow | null;
    });
  }

  async softDeleteAllergy(patientProfileId: string, id: string, now: Date, userId: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.allergy.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { deletedAt: now } });
      if (updated.count !== 1) return false;
      await recordAudit(tx, { userId, kind: 'ALLERGY_DELETED', resourceId: id });
      return true;
    });
  }
}

function toProfile(p: { heightCm: Prisma.Decimal | null; heightUnit: string | null; weightKg: Prisma.Decimal | null; weightUnit: string | null; bloodGroup: string | null; allergyStatus: string | null }) {
  return {
    heightCm: p.heightCm,
    heightUnit: p.heightUnit,
    weightKg: p.weightKg,
    weightUnit: p.weightUnit,
    bloodGroup: p.bloodGroup,
    allergyStatus: p.allergyStatus,
  };
}
