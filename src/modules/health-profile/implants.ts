import { BEFORE_BIRTH_MESSAGE, DATE_BEFORE_BIRTH, beforeBirth, birthDateOf } from '../access/birth-date.js';
import type { Prisma, PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { recordAudit } from './audit.js';

/**
 * PR-03 v1.2 "Implants and devices". Stored and shown only: nothing warns, blocks or reminds from them.
 * A date is a month and year, each empty when "Not sure" and never guessed (hard rule 13). Removing
 * keeps the row with its reason, and Restore brings it back. The serial number is returned in full to
 * its owner; the app masks it in lists. Nothing here is logged, and the audit rows hold ids only.
 */

export type ImplantKind = 'PACEMAKER' | 'STENT' | 'JOINT_REPLACEMENT' | 'EYE_LENS' | 'OTHER';
export type ImplantRemovalReason = 'ADDED_BY_MISTAKE' | 'TAKEN_OUT' | 'OTHER';

export interface ImplantRow {
  id: string;
  patientProfileId: string;
  name: string;
  kind: ImplantKind | null;
  bodyLocation: string | null;
  placedYear: number | null;
  placedMonth: number | null;
  hospital: string | null;
  brandModel: string | null;
  serialNumber: string | null;
  notes: string | null;
  removalReason: ImplantRemovalReason | null;
  /** D16: when it was taken out, month and year, each empty when not given. Only with TAKEN_OUT. */
  removedYear: number | null;
  removedMonth: number | null;
  /** USER, or DOCUMENT when added from a checked hospital record note by the person's tap. */
  source: 'USER' | 'DOCUMENT';
  sourceRecordId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type ImplantInput = Pick<ImplantRow, 'name' | 'kind' | 'bodyLocation' | 'placedYear' | 'placedMonth' | 'hospital' | 'brandModel' | 'serialNumber' | 'notes'>;

export interface ImplantStore {
  listActive(patientProfileId: string): Promise<ImplantRow[]>;
  listRemoved(patientProfileId: string): Promise<ImplantRow[]>;
  /** Null when it isn't this patient's or is removed. */
  getActive(patientProfileId: string, id: string): Promise<ImplantRow | null>;
  create(patientProfileId: string, input: ImplantInput, userId: string): Promise<ImplantRow>;
  update(patientProfileId: string, id: string, patch: Partial<ImplantInput>, userId: string): Promise<ImplantRow | null>;
  /** Null when it isn't this patient's or is already removed. */
  remove(patientProfileId: string, id: string, reason: ImplantRemovalReason | null, now: Date, userId: string, removedOn?: { year: number | null; month: number | null }): Promise<boolean>;
  /** Null when it isn't this patient's or isn't removed. */
  restore(patientProfileId: string, id: string, userId: string): Promise<ImplantRow | null>;
  /** YYYY-MM-DD, for the "not before birth" check. */
  getBirthDate(patientProfileId: string): Promise<string | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaImplantStore implements ImplantStore {
  constructor(private readonly prisma: PrismaClient) {}

  async listActive(patientProfileId: string): Promise<ImplantRow[]> {
    return (await this.prisma.implant.findMany({ where: { patientProfileId, deletedAt: null }, orderBy: { createdAt: 'asc' } })) as ImplantRow[];
  }

  async listRemoved(patientProfileId: string): Promise<ImplantRow[]> {
    return (await this.prisma.implant.findMany({ where: { patientProfileId, deletedAt: { not: null } }, orderBy: { deletedAt: 'desc' } })) as ImplantRow[];
  }

  async getActive(patientProfileId: string, id: string): Promise<ImplantRow | null> {
    if (!UUID.test(id)) return null;
    return (await this.prisma.implant.findFirst({ where: { id, patientProfileId, deletedAt: null } })) as ImplantRow | null;
  }

  async create(patientProfileId: string, input: ImplantInput, userId: string): Promise<ImplantRow> {
    return runTransaction(this.prisma, async (tx) => {
      const row = await tx.implant.create({ data: { patientProfileId, ...input } });
      await recordAudit(tx, { userId, kind: 'IMPLANT_CREATED', resourceId: row.id });
      return row as ImplantRow;
    });
  }

  async update(patientProfileId: string, id: string, patch: Partial<ImplantInput>, userId: string): Promise<ImplantRow | null> {
    if (!UUID.test(id)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.implant.updateMany({ where: { id, patientProfileId, deletedAt: null }, data: patch as Prisma.ImplantUncheckedUpdateManyInput });
      if (updated.count !== 1) return null;
      await recordAudit(tx, { userId, kind: 'IMPLANT_UPDATED', resourceId: id });
      return (await tx.implant.findFirst({ where: { id, patientProfileId } })) as ImplantRow | null;
    });
  }

  async remove(patientProfileId: string, id: string, reason: ImplantRemovalReason | null, now: Date, userId: string, removedOn?: { year: number | null; month: number | null }): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.implant.updateMany({
        where: { id, patientProfileId, deletedAt: null },
        data: { deletedAt: now, removalReason: reason, removedYear: removedOn?.year ?? null, removedMonth: removedOn?.month ?? null },
      });
      if (updated.count !== 1) return false;
      await recordAudit(tx, { userId, kind: 'IMPLANT_DELETED', resourceId: id });
      return true;
    });
  }

  async getBirthDate(patientProfileId: string): Promise<string | null> {
    return birthDateOf(this.prisma, patientProfileId);
  }

  async restore(patientProfileId: string, id: string, userId: string): Promise<ImplantRow | null> {
    if (!UUID.test(id)) return null;
    return runTransaction(this.prisma, async (tx) => {
      const updated = await tx.implant.updateMany({ where: { id, patientProfileId, deletedAt: { not: null } }, data: { deletedAt: null, removalReason: null, removedYear: null, removedMonth: null } });
      if (updated.count !== 1) return null;
      await recordAudit(tx, { userId, kind: 'IMPLANT_RESTORED', resourceId: id });
      return (await tx.implant.findFirst({ where: { id, patientProfileId } })) as ImplantRow | null;
    });
  }
}

export type FieldError = { path: string; message: string };
export type ImplantResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 404; code: string; message: string; fields?: FieldError[] };

export interface ImplantBody {
  name?: string;
  kind?: ImplantKind | null;
  bodyLocation?: string | null;
  placedYear?: number | null;
  placedMonth?: number | null;
  hospital?: string | null;
  brandModel?: string | null;
  serialNumber?: string | null;
  notes?: string | null;
}

const NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Implant not found' } as const;

export interface RemoveBody {
  reason?: ImplantRemovalReason | null;
  removedYear?: number | null;
  removedMonth?: number | null;
}

/** A month and year, each empty when "Not sure" and never guessed (rule 13); a month alone, or a date in the future, is refused. */
export function checkMonthYear(year: number | null, month: number | null, now: Date, yearPath: string, monthPath: string): FieldError[] {
  if (month !== null && year === null) return [{ path: monthPath, message: 'Add the year too, or leave the month empty' }];
  if (year === null) return [];
  const thisYear = now.getUTCFullYear();
  if (year > thisYear || (year === thisYear && month !== null && month > now.getUTCMonth() + 1)) {
    return [{ path: month !== null && year === thisYear ? monthPath : yearPath, message: 'The date can’t be in the future' }];
  }
  return [];
}

/** T06-02: null when the year (and month) are not before the person was born. */
export function implantBeforeBirth(year: number | null, month: number | null, dob: string | null, yearPath: string) {
  if (year === null || !beforeBirth(year, month, dob)) return null;
  return { ok: false as const, status: 400 as const, code: DATE_BEFORE_BIRTH, message: BEFORE_BIRTH_MESSAGE, fields: [{ path: yearPath, message: BEFORE_BIRTH_MESSAGE }] };
}

export class ImplantService {
  constructor(private readonly store: ImplantStore, private readonly clock: () => Date = () => new Date()) {}

  async list(patientProfileId: string) {
    const [active, removed] = await Promise.all([this.store.listActive(patientProfileId), this.store.listRemoved(patientProfileId)]);
    return { implants: active.map(implantView), removed: removed.map(implantView) };
  }

  async add(userId: string, patientProfileId: string, body: ImplantBody): Promise<ImplantResult<ReturnType<typeof implantView>>> {
    if (body.name === undefined) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid implant', fields: [{ path: 'name', message: 'Required' }] };
    const input: ImplantInput = {
      name: body.name,
      kind: body.kind ?? null,
      bodyLocation: body.bodyLocation ?? null,
      placedYear: body.placedYear ?? null,
      placedMonth: body.placedMonth ?? null,
      hospital: body.hospital ?? null,
      brandModel: body.brandModel ?? null,
      serialNumber: body.serialNumber ?? null,
      notes: body.notes ?? null,
    };
    const fields = this.checkDate(input.placedYear, input.placedMonth);
    if (fields.length > 0) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid implant', fields };
    const early = implantBeforeBirth(input.placedYear, input.placedMonth, await this.store.getBirthDate(patientProfileId), 'placedYear');
    if (early) return early;
    return { ok: true, value: implantView(await this.store.create(patientProfileId, input, userId)) };
  }

  async edit(userId: string, patientProfileId: string, id: string, body: ImplantBody): Promise<ImplantResult<ReturnType<typeof implantView>>> {
    const current = await this.store.getActive(patientProfileId, id);
    if (!current) return NOT_FOUND;
    const patch: Partial<ImplantInput> = { ...body };
    // A month only makes sense with a year, so the check runs on the values as they will be stored.
    const year = body.placedYear !== undefined ? body.placedYear : current.placedYear;
    const month = body.placedMonth !== undefined ? body.placedMonth : current.placedMonth;
    // Clearing the year clears the month with it; never leave a month alone.
    if (body.placedYear === null && body.placedMonth === undefined) patch.placedMonth = null;
    const fields = this.checkDate(year, patch.placedMonth !== undefined ? patch.placedMonth : month);
    if (fields.length > 0) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid implant', fields };
    if (body.placedYear !== undefined || body.placedMonth !== undefined) {
      const early = implantBeforeBirth(year, patch.placedMonth !== undefined ? patch.placedMonth : month, await this.store.getBirthDate(patientProfileId), 'placedYear');
      if (early) return early;
    }
    const row = await this.store.update(patientProfileId, id, patch, userId);
    return row ? { ok: true, value: implantView(row) } : NOT_FOUND;
  }

  /** D16: "When was it taken out?" is optional and only for TAKEN_OUT. Not in the future, not before it was put in. */
  async remove(userId: string, patientProfileId: string, id: string, body: RemoveBody): Promise<ImplantResult<null>> {
    const current = await this.store.getActive(patientProfileId, id);
    if (!current) return NOT_FOUND;
    const reason = body.reason ?? null;
    const year = body.removedYear ?? null;
    const month = body.removedMonth ?? null;
    const fields: FieldError[] = [];
    if ((year !== null || month !== null) && reason !== 'TAKEN_OUT') {
      fields.push({ path: year !== null ? 'removedYear' : 'removedMonth', message: 'A date is only for “It was taken out”' });
    } else {
      fields.push(...checkMonthYear(year, month, this.clock(), 'removedYear', 'removedMonth'));
      if (fields.length === 0 && year !== null && current.placedYear !== null) {
        const before = year < current.placedYear || (year === current.placedYear && month !== null && current.placedMonth !== null && month < current.placedMonth);
        if (before) fields.push({ path: year < current.placedYear ? 'removedYear' : 'removedMonth', message: 'It can’t be taken out before it was put in' });
      }
    }
    if (fields.length > 0) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid implant', fields };
    const early = implantBeforeBirth(year, month, await this.store.getBirthDate(patientProfileId), 'removedYear');
    if (early) return early;
    const removed = await this.store.remove(patientProfileId, id, reason, this.clock(), userId, { year, month });
    return removed ? { ok: true, value: null } : NOT_FOUND;
  }

  async restore(userId: string, patientProfileId: string, id: string): Promise<ImplantResult<ReturnType<typeof implantView>>> {
    const row = await this.store.restore(patientProfileId, id, userId);
    return row ? { ok: true, value: implantView(row) } : NOT_FOUND;
  }

  /** Month and year are as told or empty (rule 13); a month alone, or a date in the future, is refused. */
  private checkDate(year: number | null, month: number | null): FieldError[] {
    return checkMonthYear(year, month, this.clock(), 'placedYear', 'placedMonth');
  }
}

export function implantView(i: ImplantRow) {
  return {
    id: i.id,
    name: i.name,
    kind: i.kind,
    bodyLocation: i.bodyLocation,
    placedYear: i.placedYear,
    placedMonth: i.placedMonth,
    hospital: i.hospital,
    brandModel: i.brandModel,
    serialNumber: i.serialNumber,
    notes: i.notes,
    removalReason: i.removalReason,
    removedAt: i.deletedAt ? i.deletedAt.toISOString() : null,
    removedYear: i.removedYear,
    removedMonth: i.removedMonth,
    source: i.source,
    sourceRecordId: i.sourceRecordId,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
  };
}
