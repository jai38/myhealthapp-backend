import { birthDateOf } from '../access/birth-date.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';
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
  /** Phase 10 D15: when the row last changed. Absent on a profile that was never saved. */
  updatedAt?: Date;
}

/** D13: one change of height or blood group, written in the same transaction as the change. */
export interface ProfileChangeInput {
  field: 'HEIGHT' | 'BLOOD_GROUP';
  previousValue: string | null;
  previousUnit: string | null;
  newValue: string | null;
  newUnit: string | null;
}

export interface ProfileChangeRow {
  at: Date;
  previousValue: string | null;
  previousUnit: string | null;
  previousSource: string | null;
}

export interface ProfileWriteExtras {
  changes?: ProfileChangeInput[];
  /** Runs inside the same transaction, after the profile row is written (the weight reading, D12). */
  inTx?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Phase 10 D15: the person's If-Match. The row is locked and compared in the same transaction; a stale one writes nothing. */
  ifMatch?: IfMatch;
}

export type AllergyKindCode = 'ALLERGY' | 'SIDE_EFFECT' | 'NOT_SURE';
export type AllergyCertaintyCode = 'SUSPECTED' | 'CONFIRMED';
export type AllergyRemovalReason = 'ADDED_BY_MISTAKE' | 'RULED_OUT' | 'OTHER';
export type WhatWasDone = 'STOPPED_IT' | 'TREATED_BY_DOCTOR' | 'HOSPITAL_VISIT' | 'NOTHING' | 'OTHER';

export interface ReactionRow {
  id: string;
  allergyId: string;
  whatHappened: string | null;
  severity: AllergySeverity | null;
  whenYear: number | null;
  whenMonth: number | null;
  whatWasDone: WhatWasDone | null;
  whatWasDoneNote: string | null;
  createdAt: Date;
}

export type ReactionInput = Pick<ReactionRow, 'whatHappened' | 'severity' | 'whenYear' | 'whenMonth' | 'whatWasDone' | 'whatWasDoneNote'>;

export interface AllergyRow {
  id: string;
  patientProfileId: string;
  allergenAsTyped: string;
  matchedName: string | null;
  category: AllergyCategory | null;
  reaction: string | null;
  severity: AllergySeverity | null;
  kind: AllergyKindCode;
  certainty: AllergyCertaintyCode;
  certaintySet: boolean;
  notes: string | null;
  source: 'ADDED_BY_YOU' | 'DOCUMENT';
  sourceRecordId: string | null;
  editedFromDocument: boolean;
  removalReason: AllergyRemovalReason | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  reactions: ReactionRow[];
}

export type AllergyInput = Pick<AllergyRow, 'allergenAsTyped' | 'matchedName' | 'category' | 'reaction' | 'severity' | 'kind' | 'certainty' | 'certaintySet' | 'notes' | 'source' | 'sourceRecordId'> & { reactions?: ReactionInput[] };

/**
 * Every call takes the patient from the access guard and filters by it; Postgres row-level
 * security checks the same patient again (Phase 6 task 3).
 */
export interface HealthProfileStore {
  getProfile(patientProfileId: string): Promise<HealthProfileRow | null>;
  /** YYYY-MM-DD, for the "not before birth" check. */
  getBirthDate(patientProfileId: string): Promise<string | null>;
  /** Fields left out stay as they are; null clears. With `audit`, the audit row is written in the same transaction. */
  upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>, audit?: Omit<AuditTarget, 'resourceId'>, extras?: ProfileWriteExtras): Promise<HealthProfileRow>;
  /** The latest change of height and of blood group (D13); null for a field that never changed. */
  lastChanges(patientProfileId: string): Promise<{ height: ProfileChangeRow | null; bloodGroup: ProfileChangeRow | null }>;
  listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]>;
  /** The removed entries, newest removal first (PR-02 Removed list). */
  listRemovedAllergies(patientProfileId: string): Promise<AllergyRow[]>;
  /** An active entry of this patient, or null. */
  getAllergy(patientProfileId: string, id: string): Promise<AllergyRow | null>;
  /** Saving an allergy also answers the question: the status becomes HAS_ALLERGIES, in the same transaction as the audit row. */
  /** `listedAs` is asked again under a per-person lock; an entry it returns is answered instead of a second one being made. */
  createAllergy(patientProfileId: string, input: AllergyInput, userId: string, listedAs?: (active: AllergyRow[]) => AllergyRow | undefined | null): Promise<AllergyRow | { alreadyListed: AllergyRow }>;
  /** Null when the allergy isn't this patient's or is deleted. `edited` marks an entry that came from a document as edited by the person. */
  updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>, userId: string, edited?: boolean, ifMatch?: IfMatch): Promise<AllergyRow | null>;
  /** Sets deletedAt; the row and its values stay as history. False when not this patient's or already deleted. */
  softDeleteAllergy(patientProfileId: string, id: string, now: Date, userId: string, reason?: AllergyRemovalReason | null): Promise<boolean>;
  /** Brings a removed entry back. Null when it is not this patient's removed entry. */
  restoreAllergy(patientProfileId: string, id: string, userId: string): Promise<AllergyRow | null>;
  /** Adds a reaction to an active entry. Null when the entry is not this patient's or is removed. */
  addReaction(patientProfileId: string, allergyId: string, input: ReactionInput, userId: string): Promise<AllergyRow | null>;
  updateReaction(patientProfileId: string, allergyId: string, reactionId: string, patch: Partial<ReactionInput>, userId: string): Promise<AllergyRow | null>;
  deleteReaction(patientProfileId: string, allergyId: string, reactionId: string, userId: string): Promise<AllergyRow | null>;
  /** What happened to the entry, from the audit trail: action codes and times only. */
  allergyHistory(patientProfileId: string, id: string): Promise<Array<{ action: string; at: Date }>>;
  /** True when the patient's own record exists and is not deleted (a source link must point at one). */
  recordExists(patientProfileId: string, recordId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaHealthProfileStore implements HealthProfileStore {
  constructor(private readonly prisma: PrismaClient) {}

  async getBirthDate(patientProfileId: string): Promise<string | null> {
    return birthDateOf(this.prisma, patientProfileId);
  }

  async getProfile(patientProfileId: string): Promise<HealthProfileRow | null> {
    const p = await this.prisma.healthProfile.findUnique({ where: { patientProfileId } });
    return p ? (toProfile(p) as HealthProfileRow) : null;
  }

  async upsertProfile(patientProfileId: string, patch: Partial<HealthProfileRow>, audit?: Omit<AuditTarget, 'resourceId'>, extras?: ProfileWriteExtras): Promise<HealthProfileRow> {
    const p = await runTransaction(this.prisma, async (tx) => {
      await assertFresh(tx, 'health_profiles', patientProfileId, extras?.ifMatch);
      const row = await tx.healthProfile.upsert({
        where: { patientProfileId },
        create: { patientProfileId, ...patch },
        // A weight-only save has no profile field to change; the row still moves, so a second phone's If-Match goes stale.
        update: { ...patch, updatedAt: new Date() },
      });
      if (audit) await recordAudit(tx, { ...audit, resourceId: patientProfileId });
      for (const c of extras?.changes ?? []) {
        await tx.healthProfileChange.create({
          data: { patientProfileId, field: c.field, previousValue: c.previousValue, previousUnit: c.previousUnit, previousSource: c.previousValue === null ? null : 'USER', newValue: c.newValue, newUnit: c.newUnit, source: 'USER' },
        });
      }
      if (extras?.inTx) await extras.inTx(tx);
      return row;
    });
    return toProfile(p) as HealthProfileRow;
  }

  async lastChanges(patientProfileId: string) {
    const one = async (field: 'HEIGHT' | 'BLOOD_GROUP'): Promise<ProfileChangeRow | null> => {
      const c = await this.prisma.healthProfileChange.findFirst({ where: { patientProfileId, field }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] });
      return c ? { at: c.createdAt, previousValue: c.previousValue, previousUnit: c.previousUnit, previousSource: c.previousSource } : null;
    };
    const [height, bloodGroup] = await Promise.all([one('HEIGHT'), one('BLOOD_GROUP')]);
    return { height, bloodGroup };
  }

  async listActiveAllergies(patientProfileId: string): Promise<AllergyRow[]> {
    return (await this.prisma.allergy.findMany({
      where: { patientProfileId, deletedAt: null },
      include: REACTIONS,
      orderBy: { createdAt: 'asc' },
    })) as unknown as AllergyRow[];
  }

  async listRemovedAllergies(patientProfileId: string): Promise<AllergyRow[]> {
    return (await this.prisma.allergy.findMany({
      where: { patientProfileId, deletedAt: { not: null } },
      include: REACTIONS,
      orderBy: { deletedAt: 'desc' },
    })) as unknown as AllergyRow[];
  }

  async getAllergy(patientProfileId: string, id: string): Promise<AllergyRow | null> {
    if (!UUID.test(id)) return null;
    return (await this.prisma.allergy.findFirst({ where: { id, patientProfileId, deletedAt: null }, include: REACTIONS })) as unknown as AllergyRow | null;
  }

  async createAllergy(patientProfileId: string, input: AllergyInput, userId: string, listedAs?: (active: AllergyRow[]) => AllergyRow | undefined | null): Promise<AllergyRow | { alreadyListed: AllergyRow }> {
    const { reactions, ...fields } = input;
    return runTransaction(this.prisma, async (tx) => {
      if (listedAs) {
        // Two identical adds at once both passed the check made outside: one waits here and then finds the other's entry.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'allergy:' + patientProfileId}))`;
        const active = await tx.allergy.findMany({ where: { patientProfileId, deletedAt: null }, include: REACTIONS });
        const found = listedAs(active as unknown as AllergyRow[]);
        if (found) return { alreadyListed: found };
      }
      const row = await tx.allergy.create({
        data: { patientProfileId, ...fields, ...(reactions?.length ? { reactions: { create: reactions.map((r) => ({ patientProfileId, ...r })) } } : {}) },
        include: REACTIONS,
      });
      await tx.healthProfile.upsert({
        where: { patientProfileId },
        create: { patientProfileId, allergyStatus: 'HAS_ALLERGIES' },
        update: { allergyStatus: 'HAS_ALLERGIES' },
      });
      await recordAudit(tx, { userId, kind: 'ALLERGY_CREATED', resourceId: row.id });
      return row as unknown as AllergyRow;
    });
  }

  async updateAllergy(patientProfileId: string, id: string, patch: Partial<AllergyInput>, userId: string, edited = false, ifMatch?: IfMatch): Promise<AllergyRow | null> {
    if (!UUID.test(id)) return null;
    const { reactions: _ignored, ...fields } = patch;
    return runTransaction(this.prisma, async (tx) => {
      const current = await tx.allergy.findFirst({ where: { id, patientProfileId, deletedAt: null }, select: { source: true } });
      if (!current) return null;
      await assertFresh(tx, 'allergies', id, ifMatch);
      await tx.allergy.update({ where: { id }, data: { ...fields, ...(edited && current.source === 'DOCUMENT' ? { editedFromDocument: true } : {}) } });
      await recordAudit(tx, { userId, kind: 'ALLERGY_UPDATED', resourceId: id });
      return (await tx.allergy.findFirst({ where: { id, patientProfileId }, include: REACTIONS })) as unknown as AllergyRow | null;
    });
  }

  async softDeleteAllergy(patientProfileId: string, id: string, now: Date, userId: string, reason: AllergyRemovalReason | null = null): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.allergy.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: { deletedAt: now, removalReason: reason } });
      if (updated.count !== 1) return false;
      // Removing the last entry returns the question to "not answered" (PR-02 §4).
      const left = await tx.allergy.count({ where: { patientProfileId, deletedAt: null } });
      if (left === 0) await tx.healthProfile.updateMany({ where: { patientProfileId, allergyStatus: 'HAS_ALLERGIES' }, data: { allergyStatus: null } });
      await recordAudit(tx, { userId, kind: 'ALLERGY_DELETED', resourceId: id });
      return true;
    });
  }

  async restoreAllergy(patientProfileId: string, id: string, userId: string): Promise<AllergyRow | null> {
    if (!UUID.test(id)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.allergy.updateMany({ where: { id, patientProfileId, deletedAt: { not: null } }, data: { deletedAt: null, removalReason: null } });
      if (updated.count !== 1) return null;
      await tx.healthProfile.upsert({
        where: { patientProfileId },
        create: { patientProfileId, allergyStatus: 'HAS_ALLERGIES' },
        update: { allergyStatus: 'HAS_ALLERGIES' },
      });
      await recordAudit(tx, { userId, kind: 'ALLERGY_RESTORED', resourceId: id });
      return (await tx.allergy.findFirst({ where: { id, patientProfileId }, include: REACTIONS })) as unknown as AllergyRow | null;
    });
  }

  async addReaction(patientProfileId: string, allergyId: string, input: ReactionInput, userId: string): Promise<AllergyRow | null> {
    if (!UUID.test(allergyId)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const parent = await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId, deletedAt: null }, select: { id: true, source: true } });
      if (!parent) return null;
      await tx.allergyReaction.create({ data: { allergyId, patientProfileId, ...input } });
      await tx.allergy.update({ where: { id: allergyId }, data: parent.source === 'DOCUMENT' ? { editedFromDocument: true } : { updatedAt: new Date() } });
      await recordAudit(tx, { userId, kind: 'ALLERGY_REACTION_ADDED', resourceId: allergyId });
      return (await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId }, include: REACTIONS })) as unknown as AllergyRow | null;
    });
  }

  async updateReaction(patientProfileId: string, allergyId: string, reactionId: string, patch: Partial<ReactionInput>, userId: string): Promise<AllergyRow | null> {
    if (!UUID.test(allergyId) || !UUID.test(reactionId)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const parent = await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId, deletedAt: null }, select: { source: true } });
      if (!parent) return null;
      const updated = await tx.allergyReaction.updateMany({ where: { id: reactionId, allergyId, patientProfileId }, data: patch });
      if (updated.count !== 1) return null;
      await tx.allergy.update({ where: { id: allergyId }, data: parent.source === 'DOCUMENT' ? { editedFromDocument: true } : { updatedAt: new Date() } });
      await recordAudit(tx, { userId, kind: 'ALLERGY_REACTION_UPDATED', resourceId: allergyId });
      return (await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId }, include: REACTIONS })) as unknown as AllergyRow | null;
    });
  }

  async deleteReaction(patientProfileId: string, allergyId: string, reactionId: string, userId: string): Promise<AllergyRow | null> {
    if (!UUID.test(allergyId) || !UUID.test(reactionId)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const parent = await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId, deletedAt: null }, select: { source: true } });
      if (!parent) return null;
      const removed = await tx.allergyReaction.deleteMany({ where: { id: reactionId, allergyId, patientProfileId } });
      if (removed.count !== 1) return null;
      await tx.allergy.update({ where: { id: allergyId }, data: parent.source === 'DOCUMENT' ? { editedFromDocument: true } : { updatedAt: new Date() } });
      await recordAudit(tx, { userId, kind: 'ALLERGY_REACTION_DELETED', resourceId: allergyId });
      return (await tx.allergy.findFirst({ where: { id: allergyId, patientProfileId }, include: REACTIONS })) as unknown as AllergyRow | null;
    });
  }

  async allergyHistory(patientProfileId: string, id: string): Promise<Array<{ action: string; at: Date }>> {
    if (!UUID.test(id)) return [];
    // Only an entry of this patient has a history to show.
    const own = await this.prisma.allergy.findFirst({ where: { id, patientProfileId }, select: { id: true } });
    if (!own) return [];
    const rows = await this.prisma.auditEvent.findMany({ where: { resourceType: 'ALLERGY', resourceId: id }, orderBy: { createdAt: 'asc' }, select: { action: true, createdAt: true } });
    return rows.map((r) => ({ action: r.action, at: r.createdAt }));
  }

  async recordExists(patientProfileId: string, recordId: string): Promise<boolean> {
    if (!UUID.test(recordId)) return false;
    return (await this.prisma.healthRecord.count({ where: { id: recordId, patientProfileId, deletedAt: null } })) === 1;
  }
}

const REACTIONS = { reactions: { orderBy: { createdAt: 'desc' as const } } };

function toProfile(p: { heightCm: Prisma.Decimal | null; heightUnit: string | null; weightKg: Prisma.Decimal | null; weightUnit: string | null; bloodGroup: string | null; allergyStatus: string | null; updatedAt: Date }) {
  return {
    updatedAt: p.updatedAt,
    heightCm: p.heightCm,
    heightUnit: p.heightUnit,
    weightKg: p.weightKg,
    weightUnit: p.weightUnit,
    bloodGroup: p.bloodGroup,
    allergyStatus: p.allergyStatus,
  };
}
