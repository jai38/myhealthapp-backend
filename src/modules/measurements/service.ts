import type { Prisma, PrismaClient } from '@prisma/client';
import { BEFORE_BIRTH_MESSAGE, DATE_BEFORE_BIRTH, birthDateOf, instantBeforeBirth } from '../access/birth-date.js';
import { inOneScope, runTransaction } from '../persistence/database.js';
import { isUuid } from '../../middleware/ids.js';
import { effectiveValue } from '../records/review-rules.js';
import { recordMeasurementAudit } from './audit.js';
import { rangeFlags, weightChanged, type Flag } from './typo-ranges.js';
import {
  CONTEXTS,
  FIXED_UNIT_TYPES,
  NOTES_MAX,
  OTHER_NAME_MAX,
  OTHER_VALUE_MAX,
  READING_TYPES,
  TYPE_UNITS,
  UNIT_MAX,
  isFixedUnitType,
  typedNumber,
  type ReadingType,
} from './types.js';

/**
 * Plan v2 Phase 9 D9 to D12 (HM-01): the person's readings. A reading exists only after the person's POST (rule 10), or
 * their tap on Add for a checked vital of a visit note (D11). The value and unit are stored exactly as typed and never
 * converted. The server never says high, low or normal: it only returns flags that ask for a second look. Nothing here is
 * logged, and audit rows hold ids and action codes only (rule 8). Another patient's id of any kind is a 404 (rule 4).
 */

export class MeasurementError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
    readonly fields?: Array<{ path: string; message: string }>,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const notFound = (what = 'Reading') => new MeasurementError(404, 'NOT_FOUND', `${what} not found`);
const invalid = (path: string, message: string) => new MeasurementError(400, 'VALIDATION_ERROR', 'Invalid reading', [{ path, message }]);

type Row = Prisma.MeasurementGetPayload<object>;
type Db = Prisma.TransactionClient | PrismaClient;

export interface ReadingBody {
  type: ReadingType;
  value?: string | number;
  systolic?: string | number;
  diastolic?: string | number;
  pulse?: string | number | null;
  otherName?: string;
  unit: string;
  takenAt?: string;
  context?: string | null;
  notes?: string | null;
  saveAnyway?: boolean;
  addAnyway?: boolean;
}

export interface ReadingPatch {
  value?: string | number;
  systolic?: string | number;
  diastolic?: string | number;
  pulse?: string | number | null;
  otherName?: string;
  unit?: string;
  takenAt?: string;
  context?: string | null;
  notes?: string | null;
  saveAnyway?: boolean;
  /** "Use kg from now on?" (HM-01 12.2): with a unit fix on a fixed-unit type, makes the unit the person's unit. */
  useUnitFromNowOn?: boolean;
}

export interface FromRecordBody extends Omit<ReadingBody, 'takenAt'> {
  itemId: string;
  takenAt?: string;
}

/** What is written for one reading, after the type's rules. Values are the typed strings. */
interface Stored {
  type: ReadingType;
  otherName: string | null;
  valueText: string;
  valueNum: number | null;
  valueNum2: number | null;
  pulseText: string | null;
  pulseNum: number | null;
  unit: string;
  context: string | null;
  notes: string | null;
}

const iso = (d: Date) => d.toISOString();
const CHECKED_STATES = ['confirmed', 'edited', 'added_by_you', 'not_on_document'];

export function readingView(m: Row, as?: ReadingType) {
  const virtualPulse = as === 'PULSE' && m.type === 'BLOOD_PRESSURE';
  const [systolic, diastolic] = m.type === 'BLOOD_PRESSURE' ? m.valueText.split('/') : [undefined, undefined];
  return {
    id: m.id,
    type: virtualPulse ? ('PULSE' as const) : (m.type as ReadingType),
    otherName: m.otherName,
    /** As typed: "128/82" for blood pressure. */
    value: virtualPulse ? (m.pulseText as string) : m.valueText,
    systolic: virtualPulse ? null : (systolic ?? null),
    diastolic: virtualPulse ? null : (diastolic ?? null),
    /** The pulse typed with a blood pressure, as typed. */
    pulse: m.type === 'BLOOD_PRESSURE' && !virtualPulse ? m.pulseText : null,
    /** A numeric copy for charts only; the typed value above is the one to show. */
    chart: virtualPulse
      ? { value: m.pulseNum ? m.pulseNum.toNumber() : null, diastolic: null }
      : { value: m.valueNum ? m.valueNum.toNumber() : null, diastolic: m.valueNum2 ? m.valueNum2.toNumber() : null },
    unit: virtualPulse ? 'beats/min' : m.unit,
    takenAt: iso(m.takenAt),
    /** False when only the day is known (the visit date of a doctor's note): show the date without a time. */
    timeKnown: m.timeKnown,
    context: virtualPulse ? null : m.context,
    notes: virtualPulse ? null : m.notes,
    /** USER = "Added by you". DOCTOR_NOTE = "Recorded by Dr ...", added by the person from a visit note. */
    source: m.source as 'USER' | 'DOCTOR_NOTE',
    recordedBy: m.recordedBy,
    sourceRecordId: m.sourceRecordId,
    sourceItemId: m.sourceItemId,
    // Resolved to names (addedBy, checkedBy) by the response step, only for people who may see them.
    createdByUserId: m.createdByUserId,
    checkedByUserId: m.checkedByUserId,
    /** Only the person's own readings are edited or deleted here; the others are corrected on their record. */
    canEdit: m.source === 'USER' && !virtualPulse,
    /** Pulse typed with a blood pressure: "From BP reading". `id` is the blood pressure reading's. */
    fromBloodPressure: virtualPulse,
    createdAt: iso(m.createdAt),
    updatedAt: iso(m.updatedAt),
  };
}

/** The rows that make up a type's history: pulse also holds the pulse typed with each blood pressure (HM-01 11.4). */
function typeWhere(pid: string, type: ReadingType): Prisma.MeasurementWhereInput {
  const base = { patientProfileId: pid, deletedAt: null };
  return type === 'PULSE'
    ? { ...base, OR: [{ type: 'PULSE' }, { type: 'BLOOD_PRESSURE', pulseText: { not: null } }] }
    : { ...base, type };
}

const RANGES: Record<string, (now: Date) => Date | null> = {
  '1M': (n) => monthsBack(n, 1),
  '3M': (n) => monthsBack(n, 3),
  '1Y': (n) => monthsBack(n, 12),
  ALL: () => null,
};
function monthsBack(now: Date, months: number): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}
export const RANGE_KEYS = Object.keys(RANGES) as Array<'1M' | '3M' | '1Y' | 'ALL'>;

export interface HistoryQuery {
  type: ReadingType;
  range: '1M' | '3M' | '1Y' | 'ALL';
  context?: string;
  unit?: string;
  limit: number;
  cursor?: string;
}

const encodeCursor = (m: Row) => Buffer.from(`${m.takenAt.toISOString()}|${m.id}`).toString('base64url');
function decodeCursor(c: string): { at: Date; id: string } {
  const [at, id] = Buffer.from(c, 'base64url').toString().split('|');
  const d = new Date(at ?? '');
  if (!id || Number.isNaN(d.getTime())) throw new MeasurementError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: 'cursor', message: 'Not a valid cursor' }]);
  return { at: d, id };
}

export class MeasurementService {
  constructor(private readonly prisma: PrismaClient, private readonly clock: () => Date = () => new Date()) {}

  // ---------------------------------------------------------------------------------------------------- reads

  /** H1: one entry per type the person has data for, in the approved order, with the latest reading. */
  async summary(pid: string) {
    return inOneScope(this.prisma, async () => {
      // A fixed number of queries, however many types there are (T7-05): counts and newest times per type, the pulse
      // typed with blood pressures, then the newest rows themselves.
      const live = { patientProfileId: pid, deletedAt: null };
      const [groups, bpPulse] = await Promise.all([
        this.prisma.measurement.groupBy({ by: ['type'], where: live, _count: { _all: true }, _max: { takenAt: true } }),
        this.prisma.measurement.aggregate({ where: { ...live, type: 'BLOOD_PRESSURE', pulseText: { not: null } }, _count: { _all: true }, _max: { takenAt: true } }),
      ]);
      const stats = new Map(groups.map((g) => [g.type, { count: g._count._all, newest: g._max.takenAt }]));
      if (bpPulse._count._all > 0) {
        const own = stats.get('PULSE');
        const newest = [own?.newest, bpPulse._max.takenAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0]!;
        stats.set('PULSE', { count: (own?.count ?? 0) + bpPulse._count._all, newest });
      }
      /** Is this row one of the type's own (the same rule as typeWhere)? */
      const belongs = (row: Row, type: ReadingType) => row.type === type || (type === 'PULSE' && row.type === 'BLOOD_PRESSURE' && row.pulseText !== null);
      const wanted = READING_TYPES.flatMap((type) => {
        const newest = stats.get(type)?.newest;
        return newest ? [{ ...typeWhere(pid, type), takenAt: newest }] : [];
      });
      const rows = wanted.length ? await this.prisma.measurement.findMany({ where: { patientProfileId: pid, OR: wanted }, orderBy: [{ takenAt: 'desc' }, { id: 'asc' }] }) : [];
      const types: Array<{ type: ReadingType; count: number; latest: ReturnType<typeof readingView> }> = [];
      for (const type of READING_TYPES) {
        const found = stats.get(type);
        const latest = rows.find((r) => belongs(r, type) && r.takenAt.getTime() === found?.newest?.getTime());
        if (found && latest) types.push({ type, count: found.count, latest: readingView(latest, type) });
      }
      return { types, units: await this.units(pid) };
    });
  }

  /** H2: the history of one type, newest first, for a range, with the units present so the chart can join one unit only. */
  async history(pid: string, q: HistoryQuery) {
    return inOneScope(this.prisma, async () => {
      const now = this.clock();
      const since = RANGES[q.range]!(now);
      const base = typeWhere(pid, q.type);
      const filters: Prisma.MeasurementWhereInput[] = [base];
      if (since) filters.push({ takenAt: { gte: since } });
      if (q.context) filters.push({ context: q.context });
      if (q.unit && q.type !== 'PULSE') filters.push({ unit: q.unit });
      const where: Prisma.MeasurementWhereInput = { AND: filters };
      const page: Prisma.MeasurementWhereInput[] = [where];
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        page.push({ OR: [{ takenAt: { lt: c.at } }, { takenAt: c.at, id: { gt: c.id } }] });
      }
      const [rows, count, latest, unitGroups] = await Promise.all([
        this.prisma.measurement.findMany({ where: { AND: page }, orderBy: [{ takenAt: 'desc' }, { id: 'asc' }], take: q.limit + 1 }),
        this.prisma.measurement.count({ where }),
        this.prisma.measurement.findFirst({ where: base, orderBy: [{ takenAt: 'desc' }, { id: 'asc' }] }),
        this.prisma.measurement.groupBy({ by: ['unit'], where, _count: { _all: true } }),
      ]);
      const more = rows.length > q.limit;
      const shown = more ? rows.slice(0, q.limit) : rows;
      return {
        type: q.type,
        range: q.range,
        readings: shown.map((r) => readingView(r, q.type)),
        count,
        nextCursor: more ? encodeCursor(shown[shown.length - 1]!) : null,
        latest: latest ? readingView(latest, q.type) : null,
        units: unitCounts(q.type, unitGroups),
      };
    });
  }

  async get(pid: string, id: string) {
    const row = await this.prisma.measurement.findFirst({ where: { id, patientProfileId: pid, deletedAt: null } });
    if (!row) throw notFound();
    return readingView(row);
  }

  async units(pid: string) {
    const p = await this.prisma.healthProfile.findUnique({ where: { patientProfileId: pid }, select: { unitWeight: true, unitBloodSugar: true, unitTemperature: true } });
    return { weight: (p?.unitWeight as 'kg' | 'lb' | null) ?? null, bloodSugar: (p?.unitBloodSugar as 'mg/dL' | 'mmol/L' | null) ?? null, temperature: (p?.unitTemperature as '°C' | '°F' | null) ?? null };
  }

  /** H4: the only place a fixed unit changes. New readings only; old readings stay as entered (nothing is converted). */
  async setUnits(userId: string, pid: string, patch: { weight?: 'kg' | 'lb'; bloodSugar?: 'mg/dL' | 'mmol/L'; temperature?: '°C' | '°F' }) {
    const data: Prisma.HealthProfileUncheckedUpdateInput = {};
    const before = await this.units(pid);
    if (patch.weight !== undefined && patch.weight !== before.weight) data.unitWeight = patch.weight;
    if (patch.bloodSugar !== undefined && patch.bloodSugar !== before.bloodSugar) data.unitBloodSugar = patch.bloodSugar;
    if (patch.temperature !== undefined && patch.temperature !== before.temperature) data.unitTemperature = patch.temperature;
    if (Object.keys(data).length > 0) {
      await runTransaction(this.prisma, async (tx) => {
        await tx.healthProfile.upsert({ where: { patientProfileId: pid }, create: { patientProfileId: pid, ...(data as object) }, update: data });
        await recordMeasurementAudit(tx, { userId, kind: 'UNITS_UPDATED', resourceId: pid });
      });
    }
    return this.units(pid);
  }

  // ------------------------------------------------------------------------------------------------- writes

  async create(userId: string, pid: string, body: ReadingBody) {
    const takenAt = this.resolveTakenAt(body.takenAt);
    await this.checkAfterBirth(pid, takenAt);
    const stored = normalize(body, 'USER');
    await this.checkFixedUnit(this.prisma, pid, stored);
    const row = await runTransaction(this.prisma, async (tx) => {
      // A double tap sends the same reading twice at once: one waits here, then sees the other's row and is a duplicate.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'measurement:' + pid}))`;
      await this.checks(tx, pid, stored, takenAt, { saveAnyway: body.saveAnyway === true, addAnyway: body.addAnyway === true });
      const created = await tx.measurement.create({ data: { patientProfileId: pid, ...toData(stored), takenAt, timeKnown: true, source: 'USER', createdByUserId: userId } });
      await this.fixUnitIfUnset(tx, pid, stored);
      await recordMeasurementAudit(tx, { userId, kind: 'CREATED', resourceId: created.id });
      return created;
    });
    return readingView(row);
  }

  async update(userId: string, pid: string, id: string, patch: ReadingPatch) {
    const cur = await this.prisma.measurement.findFirst({ where: { id, patientProfileId: pid, deletedAt: null } });
    if (!cur) throw notFound();
    if (cur.source !== 'USER') throw new MeasurementError(409, 'NOT_EDITABLE_HERE', 'This reading came from a record. Correct it on the record');
    const [systolic, diastolic] = cur.type === 'BLOOD_PRESSURE' ? cur.valueText.split('/') : [undefined, undefined];
    const merged: ReadingBody = {
      type: cur.type as ReadingType,
      value: cur.type === 'BLOOD_PRESSURE' ? patch.value : (patch.value ?? cur.valueText),
      systolic: cur.type === 'BLOOD_PRESSURE' ? (patch.systolic ?? systolic) : patch.systolic,
      diastolic: cur.type === 'BLOOD_PRESSURE' ? (patch.diastolic ?? diastolic) : patch.diastolic,
      pulse: patch.pulse === undefined ? cur.pulseText : patch.pulse,
      otherName: patch.otherName ?? cur.otherName ?? undefined,
      unit: patch.unit ?? cur.unit,
      context: patch.context === undefined ? cur.context : patch.context,
      notes: patch.notes === undefined ? cur.notes : patch.notes,
    };
    const stored = normalize(merged, 'USER');
    const takenAt = patch.takenAt !== undefined ? this.resolveTakenAt(patch.takenAt) : cur.takenAt;
    if (patch.takenAt !== undefined) await this.checkAfterBirth(pid, takenAt);
    // A unit fix converts nothing (HM-01 12.2), so only a changed value, unit or time is checked again.
    const changed = patch.value !== undefined || patch.systolic !== undefined || patch.diastolic !== undefined || patch.pulse !== undefined || patch.unit !== undefined || patch.takenAt !== undefined;
    if (changed) await this.checks(this.prisma, pid, stored, takenAt, { saveAnyway: patch.saveAnyway === true, addAnyway: true, excludeId: id });
    const row = await runTransaction(this.prisma, async (tx) => {
      const updated = await tx.measurement.update({
        where: { id },
        data: { ...toData(stored), takenAt, ...(patch.takenAt !== undefined ? { timeKnown: true } : {}) },
      });
      if (patch.useUnitFromNowOn === true && isFixedUnitType(stored.type)) {
        await upsertUnitPref(tx, pid, stored.type, stored.unit, true);
      } else {
        await this.fixUnitIfUnset(tx, pid, stored);
      }
      await recordMeasurementAudit(tx, { userId, kind: 'UPDATED', resourceId: id });
      return updated;
    });
    return readingView(row);
  }

  async remove(userId: string, pid: string, id: string): Promise<void> {
    const cur = await this.prisma.measurement.findFirst({ where: { id, patientProfileId: pid, deletedAt: null } });
    if (!cur) throw notFound();
    if (cur.source !== 'USER') throw new MeasurementError(409, 'NOT_EDITABLE_HERE', 'This reading came from a record. Correct it on the record');
    await runTransaction(this.prisma, async (tx) => {
      await tx.measurement.update({ where: { id }, data: { deletedAt: this.clock() } });
      await recordMeasurementAudit(tx, { userId, kind: 'DELETED', resourceId: id });
    });
  }

  /**
   * D11: the person's tap on "Add to Health Measurements" for a checked vital of a saved visit note. The server refuses
   * anything else with a 404: an unchecked item, an item that is not a vital, a record that is not saved, deleted or
   * restricted, or another patient's item. The value is what the person typed (prefilled by the app as written); the type
   * is the person's pick (a vital name is never mapped to a type by guess). Recorded as by the record's doctor, at the visit date.
   */
  async fromRecord(userId: string, pid: string, body: FromRecordBody) {
    if (!isUuid(body.itemId)) throw notFound('Item');
    const item = await this.prisma.recordReadingItem.findFirst({
      where: {
        id: body.itemId,
        patientProfileId: pid,
        kind: 'vital',
        state: { in: CHECKED_STATES },
        reading: { supersededAt: null },
        record: { patientProfileId: pid, deletedAt: null, savedAt: { not: null }, isRestricted: false, documentType: 'consultation' },
      },
      select: { id: true, recordId: true, record: { select: { documentDate: true } } },
    });
    if (!item) throw notFound('Item');
    const visit = item.record.documentDate;
    let takenAt: Date;
    let timeKnown = true;
    if (body.takenAt !== undefined) takenAt = this.resolveTakenAt(body.takenAt);
    else if (visit) {
      // The visit date has no time: noon UTC keeps the same calendar day in India and for most of the world.
      takenAt = new Date(`${visit.toISOString().slice(0, 10)}T12:00:00.000Z`);
      timeKnown = false;
      if (takenAt.getTime() > this.clock().getTime()) throw invalid('takenAt', 'The date can’t be in the future');
    } else {
      throw invalid('takenAt', 'This visit has no checked date. Say when this was taken');
    }
    await this.checkAfterBirth(pid, takenAt);
    const stored = normalize(body, 'DOCTOR_NOTE');
    const details = await this.prisma.recordReadingItem.findFirst({
      where: { recordId: item.recordId, patientProfileId: pid, kind: 'details', state: { in: CHECKED_STATES }, reading: { supersededAt: null } },
      select: { fields: { where: { key: 'doctorName' }, select: { key: true, readValue: true, userValue: true, source: true } } },
    });
    const doctor = details?.fields[0] ? effectiveValue(details.fields[0])?.trim() || null : null;
    const row = await runTransaction(this.prisma, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'measurement:' + pid}))`;
      const dup = await tx.measurement.findFirst({ where: { patientProfileId: pid, sourceItemId: item.id, deletedAt: null }, select: { id: true } });
      if (dup && body.addAnyway !== true) throw new MeasurementError(409, 'ALREADY_ADDED', 'You already added this reading', undefined, { measurementId: dup.id });
      await this.checks(tx, pid, stored, takenAt, { saveAnyway: body.saveAnyway === true, addAnyway: true });
      const created = await tx.measurement.create({
        data: { patientProfileId: pid, ...toData(stored), takenAt, timeKnown, source: 'DOCTOR_NOTE', sourceRecordId: item.recordId, sourceItemId: item.id, recordedBy: doctor, createdByUserId: userId, checkedByUserId: userId },
      });
      await recordMeasurementAudit(tx, { userId, kind: 'CREATED', resourceId: created.id });
      return created;
    });
    return readingView(row);
  }

  // ---------------------------------------------------------------------------------------------- helpers

  private resolveTakenAt(value: string | undefined): Date {
    const now = this.clock();
    const at = value === undefined ? now : new Date(value);
    if (Number.isNaN(at.getTime())) throw invalid('takenAt', 'Not a valid date and time');
    if (at.getTime() > now.getTime()) throw invalid('takenAt', 'The time can’t be in the future');
    if (at.getUTCFullYear() < 1900) throw invalid('takenAt', 'That date is too early');
    return at;
  }

  private async checkAfterBirth(pid: string, takenAt: Date): Promise<void> {
    if (!instantBeforeBirth(takenAt, await birthDateOf(this.prisma, pid))) return;
    throw new MeasurementError(400, DATE_BEFORE_BIRTH, BEFORE_BIRTH_MESSAGE, [{ path: 'takenAt', message: BEFORE_BIRTH_MESSAGE }]);
  }

  /** HM-01 11.3: the unit of a weight, blood sugar or temperature reading is the person's fixed unit. */
  private async checkFixedUnit(db: Db, pid: string, s: Stored): Promise<void> {
    if (!isFixedUnitType(s.type)) return;
    const col = FIXED_UNIT_TYPES[s.type];
    const p = (await db.healthProfile.findUnique({ where: { patientProfileId: pid } })) as Record<string, unknown> | null;
    const fixed = (p?.[col] as string | null | undefined) ?? null;
    if (fixed && fixed !== s.unit) throw invalid('unit', `Your unit for this reading is ${fixed}. Change it in Units`);
  }

  private async fixUnitIfUnset(tx: Prisma.TransactionClient, pid: string, s: Stored): Promise<void> {
    if (isFixedUnitType(s.type)) await upsertUnitPref(tx, pid, s.type, s.unit, false);
  }

  /** The typo check and the duplicate check. Flags only (never high, low or normal); Save Anyway and Add Anyway skip them. */
  private async checks(db: Db, pid: string, s: Stored, takenAt: Date, o: { saveAnyway: boolean; addAnyway: boolean; excludeId?: string }): Promise<void> {
    const flags: Flag[] = [];
    if (!o.saveAnyway) {
      const [systolic, diastolic] = s.type === 'BLOOD_PRESSURE' ? [s.valueNum, s.valueNum2] : [null, null];
      flags.push(
        ...rangeFlags({ type: s.type, unit: s.unit, value: s.type === 'BLOOD_PRESSURE' ? null : s.valueNum, systolic, diastolic, pulse: s.type === 'BLOOD_PRESSURE' ? s.pulseNum : null }),
      );
      if (s.type === 'WEIGHT' && s.valueNum !== null) {
        const prev = await db.measurement.findFirst({
          where: { patientProfileId: pid, type: 'WEIGHT', deletedAt: null, unit: s.unit, takenAt: { lte: takenAt }, ...(o.excludeId ? { id: { not: o.excludeId } } : {}) },
          orderBy: [{ takenAt: 'desc' }, { id: 'asc' }],
        });
        if (prev?.valueNum && weightChanged(prev.valueNum.toNumber(), s.valueNum)) {
          flags.push({ code: 'WEIGHT_CHANGE', previous: { value: prev.valueText, unit: prev.unit, takenAt: iso(prev.takenAt) } });
        }
      }
    }
    let duplicate: string | null = null;
    if (!o.addAnyway) duplicate = await this.findDuplicate(db, pid, s, takenAt);
    if (flags.length > 0) {
      throw new MeasurementError(409, 'CHECK_THIS_NUMBER', 'Check this number', undefined, { flags, duplicateOf: duplicate });
    }
    if (duplicate) throw new MeasurementError(409, 'ALREADY_ADDED', 'You already added this reading', undefined, { measurementId: duplicate });
  }

  /** The same type, value and unit from the person in the same minute (HM-01 section 7). */
  private async findDuplicate(db: Db, pid: string, s: Stored, takenAt: Date): Promise<string | null> {
    const from = new Date(Math.floor(takenAt.getTime() / 60000) * 60000);
    const rows = await db.measurement.findMany({
      where: { patientProfileId: pid, type: s.type, deletedAt: null, source: 'USER', unit: s.unit, takenAt: { gte: from, lt: new Date(from.getTime() + 60000) } },
    });
    const same = rows.find((r) =>
      s.valueNum !== null
        ? r.valueNum !== null && r.valueNum.toNumber() === s.valueNum && (r.valueNum2 === null ? s.valueNum2 === null : r.valueNum2.toNumber() === s.valueNum2) && (r.otherName ?? null) === s.otherName
        : r.valueText === s.valueText && (r.otherName ?? null) === s.otherName,
    );
    return same?.id ?? null;
  }
}

async function upsertUnitPref(tx: Prisma.TransactionClient, pid: string, type: keyof typeof FIXED_UNIT_TYPES, unit: string, overwrite: boolean): Promise<void> {
  const col = FIXED_UNIT_TYPES[type];
  const p = (await tx.healthProfile.findUnique({ where: { patientProfileId: pid } })) as Record<string, unknown> | null;
  if (!p) await tx.healthProfile.create({ data: { patientProfileId: pid, [col]: unit } });
  else if (overwrite || p[col] === null) await tx.healthProfile.update({ where: { patientProfileId: pid }, data: { [col]: unit } });
}

const toData = (s: Stored) => ({
  type: s.type,
  otherName: s.otherName,
  valueText: s.valueText,
  valueNum: s.valueNum,
  valueNum2: s.valueNum2,
  pulseText: s.pulseText,
  pulseNum: s.pulseNum,
  unit: s.unit,
  context: s.context,
  notes: s.notes,
});

/** How many readings are in each unit (the pulse typed with a blood pressure counts as beats/min). */
function unitCounts(type: ReadingType, groups: Array<{ unit: string; _count: { _all: number } }>): Array<{ unit: string; count: number }> {
  const out = new Map<string, number>();
  for (const g of groups) {
    const unit = type === 'PULSE' && g.unit === 'mmHg' ? 'beats/min' : g.unit;
    out.set(unit, (out.get(unit) ?? 0) + g._count._all);
  }
  return [...out].map(([unit, count]) => ({ unit, count }));
}

const blank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * The type's rules, as the typed strings. `USER` readings use the unit the app offers for the type; a doctor's note keeps
 * the unit as written (never converted, never mapped). Every problem is a field error with no value in it.
 */
export function normalize(body: ReadingBody, mode: 'USER' | 'DOCTOR_NOTE'): Stored {
  const errors: Array<{ path: string; message: string }> = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const type = body.type;
  let valueText = '';
  let valueNum: number | null = null;
  let valueNum2: number | null = null;
  let pulseText: string | null = null;
  let pulseNum: number | null = null;
  let otherName: string | null = null;

  if (type === 'BLOOD_PRESSURE') {
    if (!blank(body.value)) err('value', 'Blood pressure uses systolic and diastolic');
    const sys = typedNumber(body.systolic);
    const dia = typedNumber(body.diastolic);
    if (sys === null) err('systolic', 'Enter a number');
    if (dia === null) err('diastolic', 'Enter a number');
    if (sys !== null && dia !== null) {
      valueText = `${sys}/${dia}`;
      valueNum = Number(sys);
      valueNum2 = Number(dia);
    }
    if (!blank(body.pulse)) {
      const p = typedNumber(body.pulse);
      if (p === null) err('pulse', 'Enter a number');
      else {
        pulseText = p;
        pulseNum = Number(p);
      }
    }
  } else {
    for (const k of ['systolic', 'diastolic', 'pulse'] as const) if (!blank(body[k])) err(k, 'Only used for blood pressure');
    if (type === 'OTHER') {
      const name = typeof body.otherName === 'string' ? body.otherName.trim() : '';
      if (!name || name.length > OTHER_NAME_MAX) err('otherName', `Say what was measured (up to ${OTHER_NAME_MAX} characters)`);
      else otherName = name;
      const v = typeof body.value === 'number' ? String(body.value) : typeof body.value === 'string' ? body.value.trim() : '';
      if (!v || v.length > OTHER_VALUE_MAX) err('value', 'Enter the value');
      else {
        valueText = v;
        valueNum = typedNumber(v) === null ? null : Number(v);
      }
    } else {
      if (!blank(body.otherName)) err('otherName', 'Only used for Other');
      const v = typedNumber(body.value);
      if (v === null) err('value', 'Enter a number');
      else {
        valueText = v;
        valueNum = Number(v);
      }
    }
  }

  const unit = typeof body.unit === 'string' ? body.unit.trim() : '';
  if (!unit || unit.length > UNIT_MAX) err('unit', 'Enter the unit');
  else if (mode === 'USER' && type !== 'OTHER' && !TYPE_UNITS[type].includes(unit)) err('unit', `Use ${TYPE_UNITS[type].join(' or ')}`);

  let context: string | null = null;
  if (!blank(body.context)) {
    const allowed = CONTEXTS[type];
    if (!allowed) err('context', 'Not used for this type');
    else if (!allowed.includes(body.context as string)) err('context', 'Not a known choice');
    else context = body.context as string;
  }

  let notes: string | null = null;
  if (typeof body.notes === 'string' && body.notes.trim() !== '') {
    if (body.notes.trim().length > NOTES_MAX) err('notes', `At most ${NOTES_MAX} characters`);
    else notes = body.notes.trim();
  }

  if (errors.length > 0) throw new MeasurementError(400, 'VALIDATION_ERROR', 'Invalid reading', errors);
  return { type, otherName, valueText, valueNum, valueNum2, pulseText, pulseNum, unit, context, notes };
}

