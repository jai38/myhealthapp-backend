import type { Prisma, PrismaClient } from '@prisma/client';
import { isUuid } from '../../middleware/ids.js';
import { runTransaction } from '../persistence/database.js';
import { defaultRecordTitle } from '../records/records.js';
import { effectiveValue } from '../records/review-rules.js';
import { recordAudit } from './audit.js';
import { birthDateOf } from '../access/birth-date.js';
import { checkMonthYear, implantBeforeBirth, implantView, type FieldError, type ImplantBody, type ImplantResult, type ImplantRow } from './implants.js';

/**
 * Plan v2 Phase 9 D16 (PR-03 v1.2 Screen D): "Your hospital record mentions 1 implant". A suggestion comes only from a
 * CHECKED `implant` note of a saved, not-deleted, not-restricted hospitalization record (never an unchecked note, another
 * record type, a restricted or deleted record). It is shown as written. Nothing is created by reading it: an implant exists
 * only after the person's Add (rule 10), with source DOCUMENT. "Where in the body?" and the date are never prefilled by the
 * server (rule 13); a procedure date from the record is offered as a hint only, for the person to confirm.
 */

type Db = Prisma.TransactionClient | PrismaClient;
const CHECKED_STATES = ['confirmed', 'edited', 'added_by_you', 'not_on_document'];
const NOT_FOUND = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Implant not found' } as const;
const PARTIAL_DATE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

interface Suggestion {
  itemId: string;
  wording: string;
  record: { id: string; title: string; documentDate: string | null; hospital: string | null };
  /** Checked procedures of the same record, as written, so the person can pick a date. Never chosen or filled in for them. */
  procedures: Array<{ name: string | null; date: string }>;
  dismissedAt?: string;
}

interface Eligible extends Suggestion {
  recordId: string;
  added: boolean;
  dismissed: boolean;
}

export class ImplantSuggestionService {
  constructor(private readonly prisma: PrismaClient, private readonly clock: () => Date = () => new Date()) {}

  private async eligible(db: Db, pid: string, only?: string): Promise<Eligible[]> {
    const rows = await db.recordReadingItem.findMany({
      where: {
        ...(only ? { id: only } : {}),
        patientProfileId: pid,
        kind: 'implant',
        groupKey: 'notes',
        state: { in: CHECKED_STATES },
        reading: { supersededAt: null },
        record: { patientProfileId: pid, deletedAt: null, savedAt: { not: null }, isRestricted: false, documentType: 'hospitalization' },
      },
      select: {
        id: true,
        recordId: true,
        fields: { where: { key: 'text' }, select: { key: true, readValue: true, userValue: true, source: true } },
        record: { select: { title: true, createdAt: true, documentDate: true } },
        implantsFrom: { select: { id: true } },
        implantDismissals: { select: { createdAt: true } },
      },
      orderBy: [{ recordId: 'asc' }, { position: 'asc' }],
    });
    if (rows.length === 0) return [];
    const recordIds = [...new Set(rows.map((r) => r.recordId))];
    const base = { patientProfileId: pid, recordId: { in: recordIds }, state: { in: CHECKED_STATES }, reading: { supersededAt: null } };
    const [details, procedures] = await Promise.all([
      db.recordReadingItem.findMany({
        where: { ...base, kind: 'details' },
        select: { recordId: true, fields: { where: { key: 'hospitalName' }, select: { key: true, readValue: true, userValue: true, source: true } } },
      }),
      db.recordReadingItem.findMany({
        where: { ...base, kind: 'procedure' },
        orderBy: { position: 'asc' },
        select: { recordId: true, fields: { where: { key: { in: ['name', 'date'] } }, select: { key: true, readValue: true, userValue: true, source: true } } },
      }),
    ]);
    const hospital = new Map(details.map((d) => [d.recordId, d.fields[0] ? effectiveValue(d.fields[0])?.trim() || null : null]));
    const procs = new Map<string, Array<{ name: string | null; date: string }>>();
    for (const p of procedures) {
      const val = (k: string) => {
        const f = p.fields.find((x) => x.key === k);
        return f ? effectiveValue(f)?.trim() || null : null;
      };
      const date = val('date');
      if (date && PARTIAL_DATE.test(date)) procs.set(p.recordId, [...(procs.get(p.recordId) ?? []), { name: val('name'), date }]);
    }
    const out: Eligible[] = [];
    for (const r of rows) {
      const wording = r.fields[0] ? effectiveValue(r.fields[0])?.trim() : null;
      if (!wording) continue;
      out.push({
        itemId: r.id,
        recordId: r.recordId,
        wording,
        record: {
          id: r.recordId,
          title: r.record.title ?? defaultRecordTitle(r.record.createdAt),
          documentDate: r.record.documentDate ? r.record.documentDate.toISOString().slice(0, 10) : null,
          hospital: hospital.get(r.recordId) ?? null,
        },
        procedures: procs.get(r.recordId) ?? [],
        added: r.implantsFrom.length > 0,
        dismissed: r.implantDismissals.length > 0,
        ...(r.implantDismissals[0] ? { dismissedAt: r.implantDismissals[0].createdAt.toISOString() } : {}),
      });
    }
    return out;
  }

  /** `GET /patient/implants/suggestions` */
  async list(pid: string) {
    const all = (await this.eligible(this.prisma, pid)).filter((e) => !e.added);
    const strip = ({ recordId: _r, added: _a, dismissed: _d, ...s }: Eligible): Suggestion => s;
    const waiting = all.filter((e) => !e.dismissed).map(strip);
    const dismissed = all.filter((e) => e.dismissed).map(strip);
    return { count: waiting.length, suggestions: waiting, dismissedCount: dismissed.length, dismissed };
  }

  /** "Add": the person's tap. The body is the implant form as the person filled it (name prefilled as written by the app). */
  async add(userId: string, pid: string, itemId: string, body: ImplantBody): Promise<ImplantResult<ReturnType<typeof implantView>>> {
    if (!isUuid(itemId)) return NOT_FOUND;
    const item = (await this.eligible(this.prisma, pid, itemId))[0];
    if (!item || item.added || item.dismissed) return NOT_FOUND;
    const fields: FieldError[] = checkMonthYear(body.placedYear ?? null, body.placedMonth ?? null, this.clock(), 'placedYear', 'placedMonth');
    if (fields.length > 0) return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid implant', fields };
    const early = implantBeforeBirth(body.placedYear ?? null, body.placedMonth ?? null, await birthDateOf(this.prisma, pid), 'placedYear');
    if (early) return early;
    const row = await runTransaction(this.prisma, async (tx) => {
      const created = await tx.implant.create({
        data: {
          patientProfileId: pid,
          name: body.name!,
          kind: body.kind ?? null,
          bodyLocation: body.bodyLocation ?? null,
          placedYear: body.placedYear ?? null,
          placedMonth: body.placedMonth ?? null,
          hospital: body.hospital ?? null,
          brandModel: body.brandModel ?? null,
          serialNumber: body.serialNumber ?? null,
          notes: body.notes ?? null,
          source: 'DOCUMENT',
          sourceRecordId: item.recordId,
          sourceItemId: item.itemId,
        },
      });
      await recordAudit(tx, { userId, kind: 'IMPLANT_CREATED', resourceId: created.id });
      return created;
    });
    return { ok: true, value: implantView(row as unknown as ImplantRow) };
  }

  /** "This Isn't an Implant" and its undo. The note stays on the record. Repeatable. */
  async setDismissed(userId: string, pid: string, itemId: string, dismissed: boolean): Promise<ImplantResult<{ itemId: string; dismissed: boolean }>> {
    if (!isUuid(itemId)) return NOT_FOUND;
    const item = (await this.eligible(this.prisma, pid, itemId))[0];
    if (!item || item.added) return NOT_FOUND;
    if (item.dismissed !== dismissed) {
      await runTransaction(this.prisma, async (tx) => {
        if (dismissed) await tx.implantSuggestionDismissal.create({ data: { patientProfileId: pid, itemId, recordId: item.recordId } });
        else await tx.implantSuggestionDismissal.deleteMany({ where: { patientProfileId: pid, itemId } });
        await recordAudit(tx, { userId, kind: dismissed ? 'IMPLANT_SUGGESTION_DISMISSED' : 'IMPLANT_SUGGESTION_RESTORED', resourceId: itemId });
      });
    }
    return { ok: true, value: { itemId, dismissed } };
  }
}

