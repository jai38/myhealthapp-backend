import crypto from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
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
  /** Fields left out stay as they are; null clears. */
  upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>): Promise<HealthProfileRow>;
  listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]>;
  createAllergy(patientProfileId: string, input: AllergyInput): Promise<AllergyRow>;
  /** Null when the allergy isn't this patient's or is deleted. */
  updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>): Promise<AllergyRow | null>;
  /** Sets deletedAt; the row and its values stay as history. False when not this patient's or already deleted. */
  softDeleteAllergy(patientProfileId: string, id: string, now: Date): Promise<boolean>;
}

const EMPTY: HealthProfileRow = { heightCm: null, heightUnit: null, weightKg: null, weightUnit: null, bloodGroup: null, allergyStatus: null };

export class InMemoryHealthProfileStore implements HealthProfileStore {
  readonly profiles = new Map<string, HealthProfileRow>();
  readonly allergies = new Map<string, AllergyRow>();

  async getProfile(pid: string) {
    const p = this.profiles.get(pid);
    return p ? { ...p } : null;
  }

  async upsertProfile(pid: string, patch: Partial<HealthProfileRow>) {
    const next = { ...(this.profiles.get(pid) ?? EMPTY), ...patch };
    this.profiles.set(pid, next);
    return { ...next };
  }

  async listActiveAllergies(pid: string) {
    return [...this.allergies.values()]
      .filter((a) => a.patientProfileId === pid && !a.deletedAt)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((a) => ({ ...a }));
  }

  async createAllergy(pid: string, input: AllergyInput) {
    const now = new Date();
    const row: AllergyRow = { ...input, id: crypto.randomUUID(), patientProfileId: pid, createdAt: now, updatedAt: now, deletedAt: null };
    this.allergies.set(row.id, row);
    return { ...row };
  }

  async updateAllergy(pid: string, id: string, patch: Partial<AllergyInput>) {
    const a = this.allergies.get(id);
    if (!a || a.patientProfileId !== pid || a.deletedAt) return null;
    Object.assign(a, patch, { updatedAt: new Date() });
    return { ...a };
  }

  async softDeleteAllergy(pid: string, id: string, now: Date) {
    const a = this.allergies.get(id);
    if (!a || a.patientProfileId !== pid || a.deletedAt) return false;
    a.deletedAt = now;
    return true;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaHealthProfileStore implements HealthProfileStore {
  constructor(private readonly prisma: PrismaClient) {}

  async getProfile(patientProfileId: string): Promise<HealthProfileRow | null> {
    const p = await this.prisma.healthProfile.findUnique({ where: { patientProfileId } });
    return p ? (toProfile(p) as HealthProfileRow) : null;
  }

  async upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>): Promise<HealthProfileRow> {
    const p = await this.prisma.healthProfile.upsert({
      where: { patientProfileId },
      create: { patientProfileId, ...patch },
      update: patch,
    });
    return toProfile(p) as HealthProfileRow;
  }

  async listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]> {
    return (await this.prisma.allergy.findMany({
      where: { patientProfileId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    })) as AllergyRow[];
  }

  async createAllergy(patientProfileId: string, input: AllergyInput): Promise<AllergyRow> {
    return (await this.prisma.allergy.create({ data: { patientProfileId, ...input } })) as AllergyRow;
  }

  async updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>): Promise<AllergyRow | null> {
    if (!UUID.test(id)) return null;
    const updated = await this.prisma.allergy.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: patch });
    if (updated.count !== 1) return null;
    return (await this.prisma.allergy.findFirst({ where: { id, patientProfileId } })) as AllergyRow | null;
  }

  async softDeleteAllergy(patientProfileId: string, id: string, now: Date): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const updated = await this.prisma.allergy.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { deletedAt: now } });
    return updated.count === 1;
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
