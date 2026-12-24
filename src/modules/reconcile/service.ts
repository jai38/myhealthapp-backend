import crypto from 'node:crypto';
import { Prisma, type Course, type PrismaClient, type ScheduleVersion } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { isDocumentType, type DocumentType } from '../ai-extraction/document-types.js';
import { effectiveValue, isChecked, providerOf } from '../records/review-rules.js';
import { loadAllergyFacts, matchAllergies, mostSevere, type AllergyFacts } from '../health-profile/allergy-matcher.js';
import { effectiveStatus, latestVersion, readTimeAmounts, type CourseStatus, type VersionFacts } from '../medicines/engine.js';
import { MedicineError, type DetailsInput, type MedicineService, type ScheduleInput } from '../medicines/service.js';
import { dateToIso, DEFAULT_TIME_ZONE, isoToDate, localDate, zonedToInstant } from '../medicines/time.js';
import { recordMedicineAudit } from '../medicines/audit.js';
import { recordReconcileAudit, type ReconcileAuditKind } from './audit.js';
import {
  allowedDecisions,
  compareRegimen,
  comparisonLabels,
  EFFECT_DECISIONS,
  foldName,
  isAsNeeded,
  isSafety,
  looksLikeInjection,
  looksLikeTaper,
  matchKey,
  medicineStopLine,
  needsCurrentUse,
  OPEN_DECISIONS,
  parseChange,
  releaseOf,
  sameMedicine,
  sortLabels,
  type ComparisonRow,
  type CourseRegimen,
  type Decision,
  type Label,
  type LineRegimen,
} from './rules.js';

export type Out<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409; code: string; message: string; details?: unknown };
const fail = (status: 400 | 404 | 409, code: string, message: string, details?: unknown): Out<never> => ({ ok: false, status, code, message, ...(details !== undefined ? { details } : {}) });
const NOT_FOUND = fail(404, 'NOT_FOUND', 'Record not found');

/** Document types a medicine step can come from (S-RX-04 and v1.1). */
const RECONCILABLE: readonly DocumentType[] = ['prescription', 'consultation', 'hospitalization'];
const MEDICINE_GROUP = 'medicines';
const TEST_GROUPS: Record<string, readonly string[]> = { tests_followups: ['test', 'followup', 'referral'], followups: ['followup'] };
const CHANGE_SCAN_KINDS: ReadonlySet<string> = new Set(['advice', 'note']);
const STALE_REQUEST_MS = 2 * 60_000;
const SOURCE_WORDS: Record<string, string> = { prescription: 'prescription', consultation: 'consultation note', hospitalization: 'discharge summary' };

type ItemRow = Prisma.RecordReadingItemGetPayload<{ include: { fields: true } }>;
type CourseRow = Course & { schedules: ScheduleVersion[] };
type DecisionRow = Prisma.ReconcileDecisionGetPayload<object>;

// ------------------------------------------------------------------------------------------------ small helpers

const fieldOf = (item: ItemRow, key: string) => item.fields.find((f) => f.key === key);

export interface FieldOut {
  value: string | null;
  asWritten: string | null;
  /** confirmed | edited | not_on_prescription | unverified. "Not on the prescription" is shown as such, never filled in. */
  state: 'confirmed' | 'edited' | 'not_on_prescription' | 'unverified';
}

function fieldOut(item: ItemRow, key: string): FieldOut {
  const f = fieldOf(item, key);
  if (!f) return { value: null, asWritten: null, state: 'not_on_prescription' };
  if (f.source === 'unable' || f.unclear) return { value: f.readValue ?? f.asWritten, asWritten: f.asWritten, state: 'unverified' };
  const value = effectiveValue(f);
  if (f.source === 'edited') return { value, asWritten: f.asWritten, state: 'edited' };
  if (value === null || value === '') return { value: null, asWritten: f.asWritten, state: 'not_on_prescription' };
  return { value, asWritten: f.asWritten, state: isChecked(item.state) ? 'confirmed' : 'unverified' };
}

/** A value that may be copied onto a course: only what the person confirmed or typed. */
const verified = (f: FieldOut): string | null => ((f.state === 'confirmed' || f.state === 'edited') && f.value ? f.value : null);

const REQUIRED_CHECK = ['medicineName', 'strength', 'form', 'amount', 'frequency', 'route', 'duration', 'instructions', 'asNeeded'] as const;
const FIELD_WORDS: Record<string, string> = {
  medicineName: 'Name', strength: 'Strength', form: 'Form', amount: 'Amount each time', frequency: 'How often',
  route: 'Route', duration: 'For how long', instructions: 'Instructions', asNeeded: 'When needed',
};

export interface NotReadyReason {
  code: string;
  field?: string;
  message: string;
}

/** S-RX-03 section 11, as far as the saved reading shows: confirmed, and nothing in it unclear or unverified. */
function readiness(item: ItemRow): NotReadyReason[] {
  if (item.state === 'unable_to_verify') return [{ code: 'unable_to_verify', message: 'Marked unable to verify' }];
  if (!isChecked(item.state)) return [{ code: 'not_confirmed', message: 'Not confirmed yet' }];
  const out: NotReadyReason[] = [];
  for (const key of REQUIRED_CHECK) {
    const f = fieldOf(item, key);
    if (f && (f.unclear || f.source === 'unable')) out.push({ code: `${key}_not_verified`, field: key, message: `${FIELD_WORDS[key]} not verified` });
  }
  const name = fieldOf(item, 'medicineName');
  if (!name || !effectiveValue(name)) out.push({ code: 'name_missing', field: 'medicineName', message: 'Name missing' });
  return out;
}

const tzOf = (c: CourseRow | undefined): string => (c ? latestVersion(c.schedules.map(factsOf))?.timeZone : undefined) ?? DEFAULT_TIME_ZONE;

const factsOf = (v: ScheduleVersion): VersionFacts => ({
  id: v.id, version: v.version, timesOfDay: v.timesOfDay, daysOfWeek: v.daysOfWeek, startDate: dateToIso(v.startDate),
  endDate: v.endDate ? dateToIso(v.endDate) : null, asNeeded: v.asNeeded, intervalDays: v.intervalDays, intervalHours: v.intervalHours,
  intervalFrom: v.intervalFrom, intervalTo: v.intervalTo, timeZone: v.timeZone, effectiveFrom: v.effectiveFrom, effectiveUntil: v.effectiveUntil,
  remindersOn: v.remindersOn,
  timeAmounts: readTimeAmounts(v.timeAmounts),
});

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const niceDate = (iso: string): string => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

// ------------------------------------------------------------------------------------------------ context

interface CourseInfo {
  row: CourseRow;
  status: CourseStatus;
  key: string;
  latest: VersionFacts | undefined;
}

export interface MatchContext {
  now: Date;
  courses: CourseInfo[];
  allergies: AllergyFacts[];
  /** Medicine key -> the newest document date among the person's other saved records that list it. */
  newer: Map<string, { recordId: string; documentDate: string }>;
  /** Course id -> the other records whose decision made or changed it. */
  creators: Map<string, Set<string>>;
}

export interface ConfirmDecision {
  lineId: string;
  decision: Decision;
  basis?: string;
  currentUse?: 'yes' | 'no' | 'not_sure';
  checkedWithDoctor?: boolean;
  courseId?: string;
  schedule?: ScheduleInput;
  fromDate?: string;
  reason?: string | null;
  aroundDate?: string;
  reminder?: boolean;
  /** `track` only: the other lines of the same medicine that this one schedule covers (its several doses). */
  withLineIds?: string[];
}

export interface ConfirmBody {
  idempotencyKey: string;
  decisions: ConfirmDecision[];
}

export interface LineResult {
  lineId: string;
  decision: Decision;
  status: 'applied' | 'unchanged' | 'conflict' | 'rejected' | 'failed';
  code?: string;
  message?: string;
  courseId?: string;
  taskId?: string;
  alreadyPlanned?: boolean;
}

export interface ConfirmResult {
  recordId: string;
  replayed: boolean;
  results: LineResult[];
  summary: { applied: number; unchanged: number; conflicts: number; rejected: number; failed: number };
  /** True only when every line was applied or already in place. Never "all done" otherwise. */
  allApplied: boolean;
  /** The lines the person must look at again (a conflict, or a rejection they can fix). Nothing was changed for them. */
  needsReview: string[];
}

interface BuiltMedicine {
  item: ItemRow;
  name: string;
  fields: Record<string, FieldOut>;
  regimen: LineRegimen;
  injection: boolean;
  matches: CourseInfo[];
  primary: CourseInfo | undefined;
  primaryKind: 'none' | 'active' | 'paused' | 'finished';
  labels: Label[];
  allowed: Decision[];
  allergyMatches: AllergyFacts[];
  currentUseNeeded: boolean;
  basis: string;
  rows: ComparisonRow[] | null;
  ready: boolean;
  reasons: NotReadyReason[];
  requiresDoctorCheck: boolean;
  /** The other lines of this medicine that can be tracked with this one as one schedule with several doses; else empty. */
  combinesWith: string[];
}

interface BuiltChange {
  item: ItemRow;
  text: string;
  action: 'stop' | 'hold';
  medicine: string;
  matchState: 'matched' | 'ask' | 'not_tracked' | 'already_stopped' | 'already_paused';
  matched: CourseInfo | undefined;
  candidates: CourseInfo[];
  labels: Label[];
  allowed: Decision[];
  disagree: boolean;
  basis: string;
}

interface BuiltTest {
  item: ItemRow;
  kind: 'test' | 'followup' | 'referral';
  title: string;
  timing: string | null;
  dedupeKey: string;
}

interface Built {
  record: { id: string; documentType: DocumentType; documentDate: string | null; savedAt: Date };
  readingStatus: string;
  medicines: BuiltMedicine[];
  changes: BuiltChange[];
  tests: BuiltTest[];
  matchingOk: boolean;
}

// ------------------------------------------------------------------------------------------------ the service

export class ReconcileService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly medicines: MedicineService,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  // ---------------------------------------------------------------- loading

  /** Everything the matching needs. Throws when any of it cannot be read: the caller then says "matching unavailable". */
  protected async loadContext(pid: string, recordId: string): Promise<MatchContext> {
    const [courseRows, allergies, others, decisions] = await Promise.all([
      this.prisma.course.findMany({ where: { patientProfileId: pid }, include: { schedules: { orderBy: { version: 'asc' } } } }),
      loadAllergyFacts(this.prisma, pid),
      this.prisma.recordReadingItem.findMany({
        where: {
          patientProfileId: pid,
          groupKey: MEDICINE_GROUP,
          kind: 'medicine',
          state: { in: ['confirmed', 'edited', 'added_by_you'] },
          recordId: { not: recordId },
          record: { deletedAt: null, savedAt: { not: null }, documentDate: { not: null } },
          reading: { supersededAt: null, status: 'read' },
        },
        select: { recordId: true, record: { select: { documentDate: true } }, fields: { where: { key: 'medicineName' } } },
      }),
      this.prisma.reconcileDecision.findMany({
        where: { patientProfileId: pid, recordId: { not: recordId }, decision: { in: ['track', 'new_course', 'restart', 'change'] }, courseId: { not: null } },
        select: { recordId: true, courseId: true },
      }),
    ]);
    const now = this.clock();
    const courses = courseRows.map((row) => {
      const versions = row.schedules.map(factsOf);
      return { row, status: effectiveStatus(row.status as CourseStatus, versions, now), key: matchKey(row.nameAsWritten), latest: latestVersion(versions) };
    });
    const newer = new Map<string, { recordId: string; documentDate: string }>();
    for (const o of others) {
      const name = o.fields[0] ? effectiveValue(o.fields[0]) : null;
      const date = o.record.documentDate ? dateToIso(o.record.documentDate) : null;
      if (!name || !date) continue;
      const key = matchKey(name);
      if (!key) continue;
      const seen = newer.get(key);
      if (!seen || date > seen.documentDate) newer.set(key, { recordId: o.recordId, documentDate: date });
    }
    const creators = new Map<string, Set<string>>();
    for (const d of decisions) {
      if (!d.courseId) continue;
      (creators.get(d.courseId) ?? creators.set(d.courseId, new Set()).get(d.courseId)!).add(d.recordId);
    }
    return { now, courses, allergies, newer, creators };
  }

  private async loadRecord(pid: string, recordId: string) {
    const record = await this.prisma.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null } });
    if (!record) return null;
    const reading = await this.prisma.recordReading.findFirst({ where: { recordId, supersededAt: null }, include: { items: { include: { fields: true }, orderBy: [{ position: 'asc' }] } } });
    const decisions = await this.prisma.reconcileDecision.findMany({ where: { recordId, patientProfileId: pid } });
    return { record, reading, decisions };
  }

  // ---------------------------------------------------------------- building the lines

  private courseSummary(c: CourseInfo) {
    const r = c.row;
    const l = c.latest;
    return {
      courseId: r.id,
      nameAsWritten: r.nameAsWritten,
      strength: r.strength,
      form: r.form,
      amountPerDose: r.amountPerDose,
      route: r.route,
      instructions: r.instructions,
      status: c.status,
      /** "Prescribed" or "Added by you": the person's own reminder times are a separate thing from this. */
      source: r.source,
      schedule: l
        ? { version: l.version, asNeeded: l.asNeeded, times: l.timesOfDay, days: l.daysOfWeek, intervalDays: l.intervalDays ?? null, startDate: l.startDate, endDate: l.endDate, timeZone: l.timeZone, remindersOn: l.remindersOn === true }
        : null,
      pausedOn: r.pausedOn ? dateToIso(r.pausedOn) : null,
      pauseReason: r.pauseReason,
      stoppedOn: r.stoppedOn ? dateToIso(r.stoppedOn) : null,
      stopReason: r.stopReason,
      completedOn: r.completedOn ? dateToIso(r.completedOn) : null,
    };
  }

  private courseRegimen(c: CourseInfo): CourseRegimen {
    const l = c.latest;
    const plainDaily = Boolean(l && !l.asNeeded && l.daysOfWeek.length === 0 && !l.intervalDays && !l.intervalHours);
    return {
      name: c.row.nameAsWritten,
      strength: c.row.strength,
      form: c.row.form,
      amount: c.row.amountPerDose,
      route: c.row.route,
      asNeeded: l ? l.asNeeded : null,
      dosesPerDay: plainDaily && l ? l.timesOfDay.length : null,
      plainDaily,
    };
  }

  /** A fingerprint of what the line was matched against, so a change meanwhile (another device) is noticed on confirm. */
  private basisOf(courses: readonly CourseInfo[], extra: unknown): string {
    const parts = courses
      .map((c) => [c.row.id, c.status, c.latest?.version ?? 0, c.row.updatedAt.toISOString()])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
    return sha(stableStringify({ parts, extra })).slice(0, 32);
  }

  private build(type: DocumentType, record: { id: string; documentDate: Date | null; savedAt: Date }, readingItems: readonly ItemRow[], ctx: MatchContext | null, readingStatus: string, providerLabel: string | null, resolved: ReadonlySet<string>): Built {
    const items = readingItems.filter((i) => i.state !== 'removed');
    // R2-N1: a "Stop ..." line left in the medicines list (an older reading, or one typed there) is an instruction.
    const listed = items
      .filter((i) => i.groupKey === MEDICINE_GROUP && i.kind === 'medicine')
      .map((item) => ({ item, stop: medicineStopLine(fieldOut(item, 'medicineName').value, fieldOut(item, 'instructions').value, item.asWritten) }));
    const medicineItems = listed.filter((l) => !l.stop || l.stop.mixed).map((l) => l.item);
    const mixed = new Set(listed.filter((l) => l.stop?.mixed).map((l) => l.item.id));
    const documentDate = record.documentDate ? dateToIso(record.documentDate) : null;
    const keyCount = new Map<string, number>();
    for (const i of medicineItems) {
      const n = fieldOf(i, 'medicineName');
      const k = n && effectiveValue(n) ? matchKey(effectiveValue(n)!) : '';
      if (k) keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
    }

    // Stop and hold instructions (v1.1): explicit wording only.
    const changeItems = items.filter((i) => i.groupKey === 'medicine_changes' || (CHANGE_SCAN_KINDS.has(i.kind) && i.groupKey !== MEDICINE_GROUP));
    const found = [
      ...changeItems.flatMap((item) => {
        const text = fieldOut(item, 'text').value ?? item.asWritten ?? '';
        const parsed = parseChange(text);
        return parsed ? [{ item, text, parsed }] : [];
      }),
      ...listed.flatMap(({ item, stop }) =>
        stop && !stop.mixed ? [{ item, text: item.asWritten ?? `${stop.action === 'hold' ? 'Hold' : 'Stop'} ${stop.medicine}`, parsed: { action: stop.action, medicine: stop.medicine } }] : [],
      ),
    ];
    // A change card only once the person confirmed the item (rule 10).
    const instructions = found.filter((c) => isChecked(c.item.state));
    // Instructions the person has not resolved. Resolved: they kept the medicine as it is, after checking with their
    // doctor. One not confirmed yet still stops tracking the same medicine: that only holds back, it changes nothing.
    const open = found.filter((c) => !resolved.has(c.item.id));

    const medicines: BuiltMedicine[] = medicineItems.map((item) => {
      const fields: Record<string, FieldOut> = {};
      for (const k of ['medicineName', 'strength', 'form', 'amount', 'frequency', 'timing', 'duration', 'route', 'instructions', 'dates', 'asNeeded']) fields[k] = fieldOut(item, k);
      const name = fields.medicineName!.value ?? item.asWritten ?? '';
      const frequency = fields.frequency!.value;
      const asNeeded = isAsNeeded(fields.asNeeded!.value, frequency);
      const regimen: LineRegimen = {
        name,
        strength: verified(fields.strength!),
        form: verified(fields.form!),
        amount: verified(fields.amount!),
        frequency: fields.frequency!.state === 'confirmed' || fields.frequency!.state === 'edited' ? frequency : null,
        route: verified(fields.route!),
        asNeeded,
        release: releaseOf(name, fields.form!.value),
      };
      const reasons = readiness(item);
      const ready = reasons.length === 0;
      const injection = looksLikeInjection(fields.form!.value, fields.route!.value, name);
      const key = matchKey(name);
      const labels: Label[] = [];
      let matches: CourseInfo[] = [];
      let primary: CourseInfo | undefined;
      let primaryKind: BuiltMedicine['primaryKind'] = 'none';
      let rows: ComparisonRow[] | null = null;
      let allergyMatches: AllergyFacts[] = [];

      if (!ctx) {
        labels.push({ code: 'matching_unavailable', kind: 'safety' });
      } else {
        allergyMatches = matchAllergies(name, ctx.allergies);
        if (allergyMatches.length > 0) labels.push({ code: 'reaction_on_record', kind: 'safety', entries: allergyMatches.map((a) => ({ allergyId: a.id, kind: a.kind, certainty: a.certainty })) });
        matches = key ? ctx.courses.filter((c) => c.key === key) : [];
        const newestFirst = (a: CourseInfo, b: CourseInfo) => b.row.createdAt.getTime() - a.row.createdAt.getTime();
        const byStatus = (s: CourseStatus[]) => matches.filter((c) => s.includes(c.status)).sort(newestFirst)[0];
        primary = byStatus(['ACTIVE']);
        primaryKind = primary ? 'active' : 'none';
        if (!primary) {
          primary = byStatus(['PAUSED']);
          primaryKind = primary ? 'paused' : 'none';
        }
        if (!primary) {
          primary = byStatus(['DISCONTINUED', 'COMPLETED']);
          primaryKind = primary ? 'finished' : 'none';
        }
        if (primaryKind === 'active' && primary) {
          rows = compareRegimen(regimen, this.courseRegimen(primary));
          for (const code of comparisonLabels(rows)) labels.push({ code, kind: 'status' });
          const others = [...(ctx.creators.get(primary.row.id) ?? [])].filter((r) => r !== record.id);
          if (others.length > 0 && labels.some((l) => l.code === 'dose_different' || l.code === 'timing_different')) {
            labels.push({ code: 'different_instructions_other_doctor', kind: 'safety', courseId: primary.row.id, recordId: others[0] });
          }
        } else if (primary && primaryKind !== 'none') {
          rows = compareRegimen(regimen, this.courseRegimen(primary));
          const r = primary.row;
          labels.push(
            primaryKind === 'paused'
              ? { code: 'paused_earlier', kind: 'status', courseId: r.id, pausedOn: r.pausedOn ? dateToIso(r.pausedOn) : null, reason: r.pauseReason }
              : { code: 'stopped_or_completed_earlier', kind: 'status', courseId: r.id, status: primary.status, on: dateToIso((r.stoppedOn ?? r.completedOn ?? r.updatedAt) as Date), reason: r.stopReason },
          );
        } else if (!injection) {
          labels.push({ code: 'new', kind: 'status' });
        }
        const newer = key ? ctx.newer.get(key) : undefined;
        if (newer && documentDate && newer.documentDate > documentDate) labels.push({ code: 'older_prescription', kind: 'status', newerRecordId: newer.recordId, newerDocumentDate: newer.documentDate });
      }
      if (looksLikeTaper(frequency, fields.duration!.value, fields.instructions!.value, fields.amount!.value)) labels.push({ code: 'changing_dose', kind: 'status' });
      const disagrees = open.filter((c) => sameMedicine(c.parsed.medicine, name));
      if (disagrees.length > 0 || mixed.has(item.id)) labels.push({ code: 'instructions_disagree', kind: 'safety', lineIds: disagrees.length > 0 ? disagrees.map((c) => c.item.id) : [item.id] });
      if (asNeeded) labels.push({ code: 'as_needed', kind: 'status' });
      if (injection) labels.push({ code: 'prescribed_not_given_yet', kind: 'status' });
      if (key && (keyCount.get(key) ?? 0) > 1) labels.push({ code: 'several_instructions', kind: 'status', lineIds: medicineItems.filter((o) => { const n = fieldOf(o, 'medicineName'); return n && effectiveValue(n) && matchKey(effectiveValue(n)!) === key; }).map((o) => o.id) });

      const sorted = sortLabels(labels);
      const codes = sorted.map((l) => l.code);
      const currentUseNeeded = ready && ctx ? needsCurrentUse({ labels: codes, primary: primaryKind }) : false;
      const basis = this.basisOf(matches, { allergies: allergyMatches.map((a) => a.id).sort(), unavailable: !ctx, newer: Boolean(codes.includes('older_prescription')), ...(disagrees.length > 0 || mixed.has(item.id) ? { disagrees: true } : {}) });
      const allowed = ready
        ? allowedDecisions({ kind: 'medicine', labels: codes, hasLiveMatch: matches.some((c) => c.status === 'ACTIVE' || c.status === 'PAUSED'), primary: primaryKind, matchingOk: Boolean(ctx), hasTracked: ctx?.courses.some((c) => c.status === 'ACTIVE' || c.status === 'PAUSED') })
        : (['record_only', 'decide_later'] as Decision[]);
      return {
        item, name, fields, regimen, injection, matches, primary, primaryKind, labels: sorted, allowed,
        allergyMatches, currentUseNeeded, basis, rows, ready, reasons,
        requiresDoctorCheck: codes.includes('different_instructions_other_doctor'),
        combinesWith: [],
      };
    });
    combineDoses(medicines);

    const changes: BuiltChange[] = [];
    for (const { item, text, parsed } of instructions) {
      const key = matchKey(parsed.medicine);
      const disagree = medicines.some((m) => sameMedicine(parsed.medicine, m.name));
      const live = ctx ? ctx.courses.filter((c) => c.status === 'ACTIVE' || c.status === 'PAUSED') : [];
      const equalLive = live.filter((c) => c.key === key);
      const equalFinished = ctx ? ctx.courses.filter((c) => c.key === key && (c.status === 'DISCONTINUED' || c.status === 'COMPLETED')) : [];
      let matchState: BuiltChange['matchState'];
      let matched: CourseInfo | undefined;
      let candidates: CourseInfo[] = [];
      if (equalLive.length === 1) {
        matched = equalLive[0];
        matchState = matched!.status === 'PAUSED' && parsed.action === 'hold' ? 'already_paused' : 'matched';
      } else if (equalLive.length > 1) {
        matchState = 'ask';
        candidates = equalLive;
      } else if (equalFinished.length > 0) {
        matchState = 'already_stopped';
        matched = equalFinished.sort((a, b) => b.row.updatedAt.getTime() - a.row.updatedAt.getTime())[0];
      } else if (live.length > 0 && (!disagree || live.some((c) => sameMedicine(parsed.medicine, c.row.nameAsWritten)))) {
        // When the document itself names the medicine, other medicines are not offered: only ones of that name.
        matchState = 'ask';
        candidates = disagree ? live.filter((c) => sameMedicine(parsed.medicine, c.row.nameAsWritten)) : live;
      } else {
        matchState = 'not_tracked';
      }
      const labels: Label[] = [{ code: parsed.action === 'stop' ? 'summary_says_stop' : 'summary_says_hold', kind: 'status' }];
      if (disagree) labels.push({ code: 'instructions_disagree', kind: 'safety' });
      if (!ctx) labels.push({ code: 'matching_unavailable', kind: 'safety' });
      const sorted = sortLabels(labels);
      const codes = sorted.map((l) => l.code);
      const informational = matchState === 'not_tracked' || matchState === 'already_stopped' || matchState === 'already_paused';
      changes.push({
        item, text, action: parsed.action, medicine: parsed.medicine, matchState, matched, candidates, labels: sorted,
        allowed: !ctx ? ['keep_existing', 'decide_later'] : informational ? ['keep_existing', 'record_only', 'decide_later'] : allowedDecisions({ kind: 'change', labels: codes, hasLiveMatch: true, primary: 'active', matchingOk: true }),
        disagree,
        basis: this.basisOf(matchState === 'ask' ? candidates : matched ? [matched] : [], { state: matchState, unavailable: !ctx }),
      });
    }

    const tests: BuiltTest[] = [];
    for (const item of items) {
      const kinds = TEST_GROUPS[item.groupKey];
      if (!kinds || !kinds.includes(item.kind) || !isChecked(item.state)) continue;
      const title = (fieldOut(item, 'text').value ?? item.asWritten ?? '').trim();
      if (!title) continue;
      const kind = item.kind as BuiltTest['kind'];
      tests.push({ item, kind, title, timing: fieldOut(item, 'timing').value, dedupeKey: `${kind}:${foldName(title)}` });
    }
    void providerLabel;
    return { record: { id: record.id, documentType: type, documentDate, savedAt: record.savedAt }, readingStatus, medicines, changes, tests, matchingOk: Boolean(ctx) };
  }

  /** Loads and builds. `unavailable` is the explicit state when matching could not be done: never a false "no match". */
  private async buildFor(pid: string, recordId: string): Promise<{ loaded: NonNullable<Awaited<ReturnType<ReconcileService['loadRecord']>>>; type: DocumentType | null; built: Built | null; ctx: MatchContext | null; providerLabel: string | null } | null> {
    const loaded = await this.loadRecord(pid, recordId);
    if (!loaded) return null;
    const { record, reading } = loaded;
    const type = record.documentType && isDocumentType(record.documentType) ? (record.documentType as DocumentType) : null;
    if (!type || !record.savedAt || !RECONCILABLE.includes(type) || !reading || reading.status !== 'read' || reading.extractedType !== type) {
      return { loaded, type, built: null, ctx: null, providerLabel: null };
    }
    let ctx: MatchContext | null = null;
    try {
      ctx = await this.loadContext(pid, recordId);
    } catch {
      ctx = null;
    }
    const providerLabel = providerOf(type, reading.items.map((i) => ({ group: i.groupKey, kind: i.kind, state: i.state, fields: i.fields })));
    const resolved = new Set(loaded.decisions.filter((d) => d.checkedWithDoctor && (d.decision === 'keep_existing' || d.decision === 'record_only')).map((d) => d.itemId));
    const built = this.build(type, { id: record.id, documentDate: record.documentDate, savedAt: record.savedAt }, reading.items, ctx, reading.status, providerLabel, resolved);
    return { loaded, type, built, ctx, providerLabel };
  }

  // ---------------------------------------------------------------- GET reconcile

  async get(pid: string, recordId: string): Promise<Out<unknown>> {
    const r = await this.buildFor(pid, recordId);
    if (!r) return NOT_FOUND;
    const { loaded, type, built, ctx } = r;
    const { record } = loaded;
    const head = { recordId: record.id, documentType: type, savedAt: record.savedAt ? record.savedAt.toISOString() : null };
    if (!built) {
      const reason = !record.savedAt ? 'record_not_saved' : !type || !RECONCILABLE.includes(type) ? 'nothing_to_reconcile' : 'reading_not_ready';
      return { ok: true, value: { ...head, ready: false, reason, matching: { state: 'ok' }, medicines: [], notReady: [], changes: [], tests: [], progress: { total: 0, decided: 0 } } };
    }
    const decisions = new Map(loaded.decisions.map((d) => [d.itemId, d]));
    const today = ctx ? localDate(ctx.now, DEFAULT_TIME_ZONE) : localDate(this.clock(), DEFAULT_TIME_ZONE);
    const taskByKey = await this.plannedTasks(pid, built.tests.map((t) => t.dedupeKey));

    // The reminder switch of the course a line is tracked as: its current (latest) schedule version. A line with no
    // course, or a course with no schedule yet ("Prescribed, not started"), carries no flag.
    const courseIds = [...new Set(loaded.decisions.map((x) => x.courseId).filter((x): x is string => Boolean(x)))];
    const remindersByCourse = new Map<string, boolean>();
    if (courseIds.length > 0) {
      const versions = await this.prisma.scheduleVersion.findMany({ where: { patientProfileId: pid, courseId: { in: courseIds } }, select: { courseId: true, version: true, remindersOn: true } });
      const latest = new Map<string, { version: number; remindersOn: boolean }>();
      for (const v of versions) if (!latest.has(v.courseId) || v.version > latest.get(v.courseId)!.version) latest.set(v.courseId, v);
      for (const [id, v] of latest) remindersByCourse.set(id, v.remindersOn === true);
    }

    const medView = (m: BuiltMedicine) => {
      const d = decisions.get(m.item.id);
      const alert = m.labels.some((l) => isSafety(l.code));
      return {
        lineId: m.item.id,
        position: m.item.position,
        sourcePage: m.item.sourcePage,
        name: m.name,
        fields: m.fields,
        asNeeded: m.regimen.asNeeded,
        ready: m.ready,
        ...(m.ready ? {} : { reasons: m.reasons }),
        labels: m.labels.map((l) => (l.code === 'several_instructions' ? { ...l, combinable: m.combinesWith.length > 0 } : l)),
        hasSafetyLabel: alert,
        allowedDecisions: m.allowed,
        ...(m.allergyMatches.length > 0
          ? {
              reaction: {
                entries: m.allergyMatches.map((a) => ({
                  allergyId: a.id, allergenAsTyped: a.allergenAsTyped, kind: a.kind, certainty: a.certainty, howSureAnswered: a.certaintySet,
                  mostSevere: mostSevere(a), reactions: a.reactions,
                })),
                trackAvailable: false,
              },
            }
          : {}),
        matches: m.matches.map((c) => this.courseSummary(c)),
        comparison: m.primary && m.rows ? this.comparisonView(m, m.primary, m.rows) : null,
        currentUse: { needed: m.currentUseNeeded, answer: d?.currentUse ?? null, answeredAt: d?.currentUseAt ? d.currentUseAt.toISOString() : null },
        requires: { checkedWithDoctor: m.requiresDoctorCheck },
        decision: d ? decisionView(d) : null,
        ...(d?.courseId && remindersByCourse.has(d.courseId) ? { remindersOn: remindersByCourse.get(d.courseId)! } : {}),
        basis: m.basis,
      };
    };

    const views = built.medicines.map(medView);
    const value = {
      ...head,
      ready: true,
      documentDate: built.record.documentDate,
      matching: ctx ? { state: 'ok' } : { state: 'unavailable', retryable: true, message: "We couldn't compare with your medicines right now." },
      medicines: views.filter((v) => v.ready),
      notReady: views.filter((v) => !v.ready),
      changes: built.changes.map((c) => {
        const d = decisions.get(c.item.id);
        return {
          lineId: c.item.id,
          position: c.item.position,
          sourcePage: c.item.sourcePage,
          instruction: c.text,
          action: c.action,
          medicineAsWritten: c.medicine,
          labels: c.labels,
          matchState: c.matchState,
          course: c.matched ? this.courseSummary(c.matched) : null,
          candidates: c.candidates.map((x) => this.courseSummary(x)),
          allowedDecisions: c.allowed,
          requires: { checkedWithDoctor: c.disagree },
          defaultFromDate: today,
          documentDate: built.record.documentDate,
          suggestedReason: this.suggestedReason(type!, built.record.documentDate, r.providerLabel),
          decision: d ? decisionView(d) : null,
          basis: c.basis,
        };
      }),
      tests: built.tests.map((t) => {
        const d = decisions.get(t.item.id);
        const task = taskByKey.get(t.dedupeKey);
        return {
          lineId: t.item.id,
          position: t.item.position,
          sourcePage: t.item.sourcePage,
          kind: t.kind,
          title: t.title,
          timing: t.timing,
          allowedDecisions: ['add_to_plan', 'record_only', 'decide_later'] as Decision[],
          // A recommendation is never shown as booked or done: a task only ever says it is planned.
          task: task ? taskView(task) : null,
          alreadyPlanned: Boolean(task),
          decision: d ? decisionView(d) : null,
        };
      }),
      progress: this.progress(built, decisions),
    };
    return { ok: true, value };
  }

  private progress(built: Built, decisions: Map<string, DecisionRow>) {
    const ids = [...built.medicines.map((m) => m.item.id), ...built.changes.map((c) => c.item.id), ...built.tests.map((t) => t.item.id)];
    return { total: ids.length, decided: ids.filter((id) => decisions.has(id) && decisions.get(id)!.decision !== 'decide_later').length };
  }

  private suggestedReason(type: DocumentType, documentDate: string | null, provider: string | null): string {
    const what = SOURCE_WORDS[type] ?? 'document';
    return `As per ${provider ? `${provider} ` : ''}${what}${documentDate ? `, ${niceDate(documentDate)}` : ''}`;
  }

  private comparisonView(m: BuiltMedicine, c: CourseInfo, rows: ComparisonRow[]) {
    const f = m.fields;
    return {
      courseId: c.row.id,
      now: this.courseSummary(c),
      thisPrescription: {
        nameAsWritten: m.name, strength: f.strength!.value, form: f.form!.value, amount: f.amount!.value, frequency: f.frequency!.value,
        timing: f.timing!.value, duration: f.duration!.value, route: f.route!.value, instructions: f.instructions!.value, asNeeded: m.regimen.asNeeded,
      },
      rows: rows.map((r) => ({ key: r.key, state: r.state })),
      /** Differences are shown, never judged: this does not say which is right. */
      differences: rows.filter((r) => r.state === 'different').map((r) => r.key),
      unknown: rows.filter((r) => r.state === 'unknown').map((r) => r.key),
    };
  }

  /** Compare with a medicine the person says is the same ("This is the same as...", D1). Information only. */
  async compare(pid: string, recordId: string, lineId: string, courseId: string): Promise<Out<unknown>> {
    const r = await this.buildFor(pid, recordId);
    if (!r) return NOT_FOUND;
    const m = r.built?.medicines.find((x) => x.item.id === lineId);
    if (!r.built || !m) return fail(404, 'NOT_FOUND', 'Line not found');
    if (!r.ctx) return fail(409, 'MATCHING_UNAVAILABLE', "We couldn't compare with your medicines right now");
    const c = r.ctx.courses.find((x) => x.row.id === courseId);
    if (!c) return fail(404, 'NOT_FOUND', 'Medicine not found');
    return { ok: true, value: this.comparisonView(m, c, compareRegimen(m.regimen, this.courseRegimen(c))) };
  }

  // ---------------------------------------------------------------- tasks

  private async plannedTasks(pid: string, keys: string[]) {
    if (keys.length === 0) return new Map<string, Prisma.RecordTaskGetPayload<object>>();
    const rows = await this.prisma.recordTask.findMany({ where: { patientProfileId: pid, status: 'planned', dedupeKey: { in: keys } } });
    return new Map(rows.map((t) => [t.dedupeKey, t]));
  }

  async listTasks(pid: string, opts: { recordId?: string }): Promise<Out<unknown>> {
    if (opts.recordId) {
      const rec = await this.prisma.healthRecord.findFirst({ where: { id: opts.recordId, patientProfileId: pid, deletedAt: null }, select: { id: true } });
      if (!rec) return NOT_FOUND;
    }
    const rows = await this.prisma.recordTask.findMany({
      // T5-21: a task follows a live record; one from a deleted record is not listed.
      where: { patientProfileId: pid, status: 'planned', record: { deletedAt: null }, ...(opts.recordId ? { OR: [{ recordId: opts.recordId }, { decisions: { some: { recordId: opts.recordId } } }] } : {}) },
      orderBy: [{ aroundDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
    });
    return { ok: true, value: rows.map(taskView) };
  }

  async cancelTask(userId: string, pid: string, taskId: string): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const n = await tx.recordTask.updateMany({ where: { id: taskId, patientProfileId: pid, status: 'planned' }, data: { status: 'cancelled' } });
      if (n.count !== 1) return false;
      await recordReconcileAudit(tx, { userId, kind: 'TASK_CANCELLED', resourceId: taskId });
      return true;
    });
  }

  // ---------------------------------------------------------------- confirm

  async confirm(userId: string, pid: string, recordId: string, body: ConfirmBody): Promise<Out<ConfirmResult>> {
    const r0 = await this.prisma.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, select: { id: true, savedAt: true } });
    if (!r0) return NOT_FOUND;
    if (!r0.savedAt) return fail(409, 'RECORD_NOT_SAVED', 'Save the record first');

    const hash = sha(stableStringify(body));
    // The same key and the same request is the same answer, however many times it is sent (D3).
    const reserved = await this.reserve(pid, recordId, body.idempotencyKey, hash);
    if (!reserved.ok) return reserved;
    if (reserved.value.replay) return { ok: true, value: { ...(reserved.value.replay as ConfirmResult), replayed: true } };

    try {
      const result = await this.runConfirm(userId, pid, recordId, body);
      await this.prisma.reconcileRequest.update({ where: { id: reserved.value.id }, data: { status: 'done', response: result as unknown as Prisma.InputJsonValue, completedAt: new Date() } });
      return { ok: true, value: result };
    } catch (err) {
      // Nothing was stored for the key: a retry may run again. Lines already applied are recognised as done.
      await this.prisma.reconcileRequest.delete({ where: { id: reserved.value.id } }).catch(() => undefined);
      throw err;
    }
  }

  private async reserve(pid: string, recordId: string, key: string, hash: string): Promise<Out<{ id: string; replay: unknown | null }>> {
    try {
      const row = await this.prisma.reconcileRequest.create({ data: { patientProfileId: pid, recordId, idempotencyKey: key, requestHash: hash } });
      return { ok: true, value: { id: row.id, replay: null } };
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
    }
    const existing = await this.prisma.reconcileRequest.findFirst({ where: { patientProfileId: pid, recordId, idempotencyKey: key } });
    if (!existing) return fail(409, 'REQUEST_IN_PROGRESS', 'Try again in a moment');
    if (existing.requestHash !== hash) return fail(409, 'IDEMPOTENCY_KEY_REUSED', 'That key was used for a different request. Use a new key');
    if (existing.status === 'done' && existing.response) return { ok: true, value: { id: existing.id, replay: existing.response } };
    // Real time, not the injected clock: createdAt is stamped by the database.
    if (Date.now() - existing.createdAt.getTime() < STALE_REQUEST_MS) return fail(409, 'REQUEST_IN_PROGRESS', 'This is still being applied. Try again in a moment');
    // The earlier attempt never finished (it was cut off): take it over.
    await this.prisma.reconcileRequest.update({ where: { id: existing.id }, data: { createdAt: new Date(), status: 'processing' } });
    return { ok: true, value: { id: existing.id, replay: null } };
  }

  private async runConfirm(userId: string, pid: string, recordId: string, body: ConfirmBody): Promise<ConfirmResult> {
    // Recheck first: every line is matched against the current courses before anything is applied.
    const r = await this.buildFor(pid, recordId);
    const results: LineResult[] = [];
    if (!r || !r.built) {
      for (const d of body.decisions) results.push({ lineId: d.lineId, decision: d.decision, status: 'rejected', code: 'LINE_NOT_FOUND', message: 'This line is not on the record any more' });
      return finish(recordId, results);
    }
    const built = r.built;
    const decisions = new Map(r.loaded.decisions.map((d) => [d.itemId, d]));
    const seen = new Set<string>();
    for (const d of body.decisions) {
      if (d.withLineIds?.some((id) => body.decisions.some((o) => o.lineId === id))) {
        results.push({ lineId: d.lineId, decision: d.decision, status: 'rejected', code: 'DUPLICATE_LINE', message: 'One decision for each line' });
        seen.add(d.lineId);
        continue;
      }
      if (seen.has(d.lineId)) {
        results.push({ lineId: d.lineId, decision: d.decision, status: 'rejected', code: 'DUPLICATE_LINE', message: 'One decision for each line' });
        continue;
      }
      seen.add(d.lineId);
      try {
        results.push(await this.applyOne(userId, pid, recordId, built, r.ctx, decisions.get(d.lineId) ?? null, d, r.providerLabel));
      } catch (err) {
        // A failure on one line leaves the others as they are; it is listed so it can be retried on its own.
        const known = err instanceof MedicineError ? err : null;
        results.push({
          lineId: d.lineId,
          decision: d.decision,
          status: known ? (known.status === 409 ? 'conflict' : 'rejected') : 'failed',
          code: known?.code ?? 'SERVER_ERROR',
          message: known?.message ?? 'This could not be saved. Try again',
        });
      }
    }
    await runTransaction(this.prisma, (tx) => recordReconcileAudit(tx, { userId, kind: 'CONFIRMED', resourceId: recordId }));
    return finish(recordId, results);
  }

  private async applyOne(
    userId: string,
    pid: string,
    recordId: string,
    built: Built,
    ctx: MatchContext | null,
    prior: DecisionRow | null,
    d: ConfirmDecision,
    providerLabel: string | null,
  ): Promise<LineResult> {
    const base = { lineId: d.lineId, decision: d.decision };
    const rejected = (code: string, message: string): LineResult => ({ ...base, status: 'rejected', code, message });
    const conflict = (code: string, message: string): LineResult => ({ ...base, status: 'conflict', code, message });
    const now = this.clock();

    const med = built.medicines.find((m) => m.item.id === d.lineId);
    const chg = built.changes.find((c) => c.item.id === d.lineId);
    const tst = built.tests.find((t) => t.item.id === d.lineId);
    const line = med ?? chg ?? tst;
    if (!line) return rejected('LINE_NOT_FOUND', 'This line is not on the record');

    // A line already applied with this very decision is a no-op, whatever has changed since (a retried request).
    if (prior && !OPEN_DECISIONS.has(prior.decision as Decision) && prior.decision === d.decision) {
      return { ...base, status: 'unchanged', ...(prior.courseId ? { courseId: prior.courseId } : {}), ...(prior.taskId ? { taskId: prior.taskId } : {}) };
    }

    // Recheck: what the person saw must still be true (D3). A change on another device reopens the line; nothing is overwritten.
    if (EFFECT_DECISIONS.has(d.decision) && (med || chg)) {
      const basis = (med ?? chg)!.basis;
      if (d.basis !== basis) return conflict('MEDICINES_CHANGED', 'Your medicines changed since you started. Review this one again');
    }

    // The menu for this line, from its labels (safety labels cut it down).
    const allowed: Decision[] = med ? med.allowed : chg ? chg.allowed : ['add_to_plan', 'record_only', 'decide_later'];
    if (!allowed.includes(d.decision)) {
      const why = med?.labels.find((l) => isSafety(l.code))?.code ?? med?.labels.find((l) => l.code === 'changing_dose')?.code;
      const message =
        why === 'reaction_on_record'
          ? 'A reaction is recorded for this medicine. Record it only, or decide later'
          : why === 'instructions_disagree'
            ? 'This document also says to stop or hold this medicine. Check with your doctor, then resolve that instruction first'
            : 'That choice is not available for this line';
      return rejected(why ? why.toUpperCase() : 'DECISION_NOT_ALLOWED', message);
    }
    if (med && !ctx && d.decision !== 'record_only' && d.decision !== 'decide_later') return rejected('MATCHING_UNAVAILABLE', "We couldn't compare with your medicines. Try again");

    // Sheet U: the answer is stored with its time and never changes tracking by itself.
    const answer = d.currentUse ?? (prior?.currentUse as 'yes' | 'no' | 'not_sure' | null | undefined) ?? null;
    if (d.currentUse === 'no' && d.decision !== 'record_only' && d.decision !== 'decide_later') return rejected('CURRENT_USE_MISMATCH', 'You said you are not taking this. It can be kept in the record only');
    if (d.currentUse === 'not_sure' && d.decision !== 'decide_later' && d.decision !== 'record_only') return rejected('CURRENT_USE_MISMATCH', 'You were not sure. Decide later, or keep it in the record only');
    if (med && med.currentUseNeeded && (d.decision === 'track' || d.decision === 'new_course') && answer !== 'yes') {
      return rejected('CURRENT_USE_REQUIRED', "Say you are taking it now (\"Yes, I'm taking it\") before tracking it");
    }
    const currentUse: { current_use: string; at: Date } | null = d.currentUse ? { current_use: d.currentUse, at: now } : null;

    // A line that was already applied is not applied twice; only a Record Only line may be upgraded to tracking.
    if (prior && !OPEN_DECISIONS.has(prior.decision as Decision)) {
      if (prior.decision === d.decision) return { ...base, status: 'unchanged', ...(prior.courseId ? { courseId: prior.courseId } : {}), ...(prior.taskId ? { taskId: prior.taskId } : {}) };
      const upgrade = prior.decision === 'record_only' && d.decision === 'track' && prior.courseId;
      if (!upgrade) return conflict('ALREADY_APPLIED', 'This line was already decided. Change the medicine itself from its page');
    }

    const kindOf = (k: Decision): ReconcileAuditKind => ({ link: 'LINKED', keep_existing: 'KEPT', track: 'TRACKED', change: 'CHANGED', restart: 'RESTARTED', new_course: 'NEW_COURSE', record_only: 'RECORDED_ONLY', decide_later: 'DECIDED_LATER', stop: 'STOPPED', pause: 'PAUSED', add_to_plan: 'TASK_ADDED' } as Record<Decision, ReconcileAuditKind>)[k];

    const out = await runTransaction(this.prisma, async (tx): Promise<LineResult> => {
      const save = async (data: { courseId?: string | null; taskId?: string | null }) => {
        const common = {
          decision: d.decision,
          courseId: data.courseId ?? null,
          taskId: data.taskId ?? null,
          checkedWithDoctor: d.checkedWithDoctor === true,
          ...(currentUse ? { currentUse: currentUse.current_use, currentUseAt: currentUse.at } : {}),
        };
        await tx.reconcileDecision.upsert({
          where: { recordId_itemId: { recordId, itemId: d.lineId } },
          create: { patientProfileId: pid, recordId, itemId: d.lineId, ...common },
          update: common,
        });
        await recordReconcileAudit(tx, { userId, kind: kindOf(d.decision), resourceId: d.lineId });
        if (currentUse) await recordReconcileAudit(tx, { userId, kind: 'CURRENT_USE_ANSWERED', resourceId: d.lineId });
      };
      const loadCourse = async (id: string | undefined): Promise<CourseRow | null> => {
        if (!id) return null;
        return tx.course.findFirst({ where: { id, patientProfileId: pid }, include: { schedules: { orderBy: { version: 'asc' } } } });
      };
      const statusOf = (c: CourseRow): CourseStatus => effectiveStatus(c.status as CourseStatus, c.schedules.map(factsOf), now);
      const ok = (extra: Partial<LineResult> = {}): LineResult => ({ ...base, status: 'applied', ...extra });

      switch (d.decision) {
        case 'decide_later':
        case 'keep_existing':
          await save({ courseId: prior?.courseId ?? null });
          return ok();

        case 'link': {
          const c = await loadCourse(d.courseId);
          if (!c) return rejected('COURSE_NOT_FOUND', 'That medicine was not found');
          if (!['ACTIVE', 'PAUSED'].includes(statusOf(c))) return conflict('MEDICINES_CHANGED', 'That medicine is no longer being tracked. Review this one again');
          // Linking only records which course this line is. It changes nothing on the course and adds no reminder.
          await save({ courseId: c.id });
          return ok({ courseId: c.id });
        }

        case 'record_only': {
          if (prior?.decision === 'record_only') return { ...base, status: 'unchanged', ...(prior.courseId ? { courseId: prior.courseId } : {}) };
          if (med?.injection) {
            // An injection or vaccine is a separate item type, not a course: it is only noted (RX-MAT-19).
            await save({});
            return ok();
          }
          if (!med && !chg) {
            await save({});
            return ok();
          }
          if (chg) {
            await save({});
            return ok();
          }
          if (!med!.fields.medicineName!.value || med!.fields.medicineName!.state === 'unverified') return rejected('NAME_NOT_VERIFIED', 'Check the name first. It can stay as a decision to make later');
          // D5: an INACTIVE "Prescribed, not started" course, linked to the line. No schedule, no reminder, nothing on Today.
          const id = await this.medicines.createCourseIn(tx, userId, pid, detailsOf(med!), null, { source: 'PRESCRIBED', suggestedBy: 'DOCTOR', route: verified(med!.fields.route!) });
          await save({ courseId: id });
          return ok({ courseId: id });
        }

        case 'track': {
          if (!med || med.injection) return rejected('DECISION_NOT_ALLOWED', 'That choice is not available for this line');
          if (!d.schedule) return rejected('SCHEDULE_REQUIRED', 'Choose the times yourself. They are never filled in for you');
          if (med.regimen.asNeeded && !d.schedule.asNeeded) return rejected('AS_NEEDED_SCHEDULE', 'A when-needed medicine has no times. Track it as needed');
          const others: BuiltMedicine[] = [];
          for (const id of new Set(d.withLineIds ?? [])) {
            const o = built.medicines.find((x) => x.item.id === id);
            if (!o || !med.combinesWith.includes(id) || !o.allowed.includes('track')) return rejected('LINES_NOT_COMBINABLE', 'These lines cannot be one schedule. Track them on their own, or decide later');
            const before = await tx.reconcileDecision.findUnique({ where: { recordId_itemId: { recordId, itemId: id } } });
            if (before && !OPEN_DECISIONS.has(before.decision as Decision)) return conflict('ALREADY_APPLIED', 'One of these lines was already decided');
            others.push(o);
          }
          const s = this.medicines.normalizeSchedule(d.schedule, now, {});
          if (others.length > 0) {
            if (prior && !OPEN_DECISIONS.has(prior.decision as Decision)) return conflict('ALREADY_APPLIED', 'This line was already decided');
            const all = [med, ...others];
            const amounts = all.map((m) => verified(m.fields.amount!));
            const sameAmount = new Set(amounts.map((a) => (a === null ? null : foldName(a)))).size === 1;
            // Different amounts: the person says which amount is at which time. They are never matched to times here.
            if (!sameAmount && (s.asNeeded || s.timesOfDay.some((t) => !s.timeAmounts?.[t]))) return rejected('DOSE_AMOUNTS_REQUIRED', 'Say the amount for each time. They are never filled in for you');
            if (s.timesOfDay.length < 2) return rejected('DOSE_TIMES_REQUIRED', 'Choose a time for each dose');
            const instructions = [...new Set(all.map((m) => verified(m.fields.instructions!)).filter((x): x is string => Boolean(x)))].join('; ') || null;
            const id = await this.medicines.createCourseIn(tx, userId, pid, { ...detailsOf(med), amountPerDose: sameAmount ? amounts[0]! : null, instructions }, s, { source: 'PRESCRIBED', suggestedBy: 'DOCTOR', route: verified(med.fields.route!) });
            await save({ courseId: id });
            for (const o of others) {
              const common = { decision: 'track', courseId: id, taskId: null, checkedWithDoctor: false, ...(currentUse ? { currentUse: currentUse.current_use, currentUseAt: currentUse.at } : {}) };
              await tx.reconcileDecision.upsert({ where: { recordId_itemId: { recordId, itemId: o.item.id } }, create: { patientProfileId: pid, recordId, itemId: o.item.id, ...common }, update: common });
              await recordReconcileAudit(tx, { userId, kind: 'TRACKED', resourceId: o.item.id });
            }
            return ok({ courseId: id });
          }
          if (prior?.decision === 'record_only' && prior.courseId) {
            // Upgrade the "Prescribed, not started" course made earlier from this line.
            const c = await loadCourse(prior.courseId);
            if (!c || c.status !== 'INACTIVE') return conflict('ALREADY_APPLIED', 'This line was already decided');
            // D5: the earlier "Prescribed, not started" course is Started now, on its first start date.
            await this.medicines.activateInactiveIn(tx, userId, pid, c.id, s);
            await save({ courseId: c.id });
            return ok({ courseId: c.id });
          }
          const id = await this.medicines.createCourseIn(tx, userId, pid, detailsOf(med), s, { source: 'PRESCRIBED', suggestedBy: 'DOCTOR', route: verified(med.fields.route!) });
          await save({ courseId: id });
          return ok({ courseId: id });
        }

        case 'change':
        case 'restart': {
          if (!med || !d.schedule) return rejected('SCHEDULE_REQUIRED', 'Choose the times yourself. They are never filled in for you');
          if (d.decision === 'change' && med.requiresDoctorCheck && !d.checkedWithDoctor) return rejected('DOCTOR_CHECK_REQUIRED', "Confirm you've checked with your doctor before changing it");
          const c = await loadCourse(d.courseId);
          if (!c) return rejected('COURSE_NOT_FOUND', 'That medicine was not found');
          const st = statusOf(c);
          if (d.decision === 'change' && st !== 'ACTIVE') return conflict('MEDICINES_CHANGED', 'That medicine is no longer active. Review this one again');
          if (d.decision === 'restart' && st !== 'PAUSED') return conflict('MEDICINES_CHANGED', 'That medicine is no longer paused. Review this one again');
          if (med.regimen.asNeeded && !d.schedule.asNeeded) return rejected('AS_NEEDED_SCHEDULE', 'A when-needed medicine has no times. Track it as needed');
          const latest = c.schedules[c.schedules.length - 1];
          const tz = d.schedule.timeZone ?? latest?.timeZone ?? DEFAULT_TIME_ZONE;
          const today = localDate(now, tz);
          const from = d.schedule.startDate ?? today;
          if (from < today) return rejected('DATE_IN_PAST', 'The change cannot start in the past');
          const s = this.medicines.normalizeSchedule({ ...d.schedule, startDate: from }, now, latest ? { onEditFrom: latest } : {});
          // "Changes from <date>": the new version governs from the start of that day, or from now when it is today. History stays.
          const effective = from > today ? zonedToInstant(from, '00:00', tz) : now;
          if (d.decision === 'change') {
            const patch = detailsPatch(c, med);
            if (Object.keys(patch).length > 0) {
              await tx.courseDetailHistory.create({
                data: { courseId: c.id, patientProfileId: pid, kind: c.kind, nameAsWritten: c.nameAsWritten, strength: c.strength, form: c.form, amountPerDose: c.amountPerDose, foodTiming: c.foodTiming, instructions: c.instructions, notes: c.notes },
              });
              await tx.course.update({ where: { id: c.id }, data: patch });
              await recordMedicineAudit(tx, { userId, kind: 'COURSE_DETAILS_EDITED', resourceId: c.id });
            }
          }
          await this.medicines.addVersionIn(tx, userId, c.id, pid, latest?.version ?? 0, s, effective, d.decision === 'change' ? 'COURSE_SCHEDULE_CHANGED' : 'COURSE_RESUMED',
            d.decision === 'restart' ? { status: 'ACTIVE', pausedOn: null, pauseReason: null } : {});
          await save({ courseId: c.id });
          return ok({ courseId: c.id });
        }

        case 'new_course': {
          if (!med || !d.schedule) return rejected('SCHEDULE_REQUIRED', 'Choose the times yourself. They are never filled in for you');
          const earlier = await loadCourse(d.courseId ?? med.primary?.row.id);
          if (earlier && !['DISCONTINUED', 'COMPLETED'].includes(statusOf(earlier))) return conflict('MEDICINES_CHANGED', 'That medicine is not finished any more. Review this one again');
          if (med.regimen.asNeeded && !d.schedule.asNeeded) return rejected('AS_NEEDED_SCHEDULE', 'A when-needed medicine has no times. Track it as needed');
          const s = this.medicines.normalizeSchedule(d.schedule, now, {});
          const id = await this.medicines.createCourseIn(tx, userId, pid, detailsOf(med), s, { source: 'PRESCRIBED', suggestedBy: 'DOCTOR', route: verified(med.fields.route!), previousCourseId: earlier?.id });
          await save({ courseId: id });
          return ok({ courseId: id });
        }

        case 'stop':
        case 'pause': {
          if (!chg) return rejected('DECISION_NOT_ALLOWED', 'That choice is not available for this line');
          if (chg.disagree && !d.checkedWithDoctor) return rejected('DOCTOR_CHECK_REQUIRED', "Confirm you've checked with your doctor first. The same summary lists this medicine");
          const c = await loadCourse(d.courseId ?? chg.matched?.row.id);
          if (!c) return rejected('COURSE_NOT_FOUND', 'Choose which of your medicines this means');
          const st = statusOf(c);
          if (d.decision === 'stop' && st !== 'ACTIVE' && st !== 'PAUSED') return conflict('MEDICINES_CHANGED', 'That medicine is already stopped or finished');
          if (d.decision === 'pause' && st !== 'ACTIVE') return conflict('MEDICINES_CHANGED', 'That medicine is not active any more');
          const tz = tzOf(c);
          const today = localDate(now, tz);
          const reason = d.reason?.trim() || this.suggestedReason(built.record.documentType, built.record.documentDate, providerLabel);
          if (d.decision === 'stop') {
            const on = d.fromDate ?? today;
            if (on > today) return rejected('DATE_IN_FUTURE', 'The stop date cannot be in the future');
            const lastTaken = await this.medicines.lastTakenDay(tx, c.id, tz);
            if (lastTaken && on < lastTaken) return rejected('DATE_TOO_EARLY', 'The stop date cannot be before the last dose recorded as taken');
            await this.medicines.stopIn(tx, userId, c.id, tz, on, reason);
          } else {
            // A hold has no resume date, and nothing resumes it but the person (RX-MAT-07).
            await this.medicines.pauseIn(tx, userId, c.id, tz, now, reason);
          }
          await save({ courseId: c.id });
          return ok({ courseId: c.id });
        }

        case 'add_to_plan': {
          const title = med ? med.name : tst!.title;
          const kind = med ? 'injection' : tst!.kind;
          const key = `${kind}:${foldName(title)}`;
          let task = await tx.recordTask.findFirst({ where: { patientProfileId: pid, status: 'planned', dedupeKey: key } });
          const existed = Boolean(task);
          if (!task) {
            task = await tx.recordTask.create({
              data: { patientProfileId: pid, recordId, itemId: d.lineId, kind, title, dedupeKey: key, aroundDate: d.aroundDate ? isoToDate(d.aroundDate) : null, reminderRequested: d.reminder === true },
            });
          }
          await recordReconcileAudit(tx, { userId, kind: existed ? 'TASK_LINKED' : 'TASK_ADDED', resourceId: task.id });
          const common = { decision: 'add_to_plan', courseId: null, taskId: task.id, checkedWithDoctor: false, ...(currentUse ? { currentUse: currentUse.current_use, currentUseAt: currentUse.at } : {}) };
          await tx.reconcileDecision.upsert({ where: { recordId_itemId: { recordId, itemId: d.lineId } }, create: { patientProfileId: pid, recordId, itemId: d.lineId, ...common }, update: common });
          return ok({ taskId: task.id, alreadyPlanned: existed });
        }
        default:
          return rejected('DECISION_NOT_ALLOWED', 'That choice is not available for this line');
      }
    }).catch((err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { ...base, status: 'conflict', code: 'SCHEDULE_CHANGED', message: 'This changed at the same time. Review it again' } as LineResult;
      }
      throw err;
    });
    return out;
  }
}

function finish(recordId: string, results: LineResult[]): ConfirmResult {
  const n = (s: LineResult['status']) => results.filter((r) => r.status === s).length;
  const summary = { applied: n('applied'), unchanged: n('unchanged'), conflicts: n('conflict'), rejected: n('rejected'), failed: n('failed') };
  return {
    recordId,
    replayed: false,
    results,
    summary,
    allApplied: summary.conflicts + summary.rejected + summary.failed === 0,
    needsReview: results.filter((r) => r.status === 'conflict' || r.status === 'rejected').map((r) => r.lineId),
  };
}

/**
 * Several lines of one new medicine ("1 tablet in the morning", "2 tablets at night") can be one schedule with several
 * doses when they differ only in amount, timing and instructions, and nothing about any of them needs a closer look.
 * Otherwise they stay separate lines.
 */
function combineDoses(medicines: BuiltMedicine[]): void {
  const groups = new Map<string, BuiltMedicine[]>();
  for (const m of medicines) {
    const key = matchKey(m.name);
    if (key) (groups.get(key) ?? groups.set(key, []).get(key)!).push(m);
  }
  const same = (m: BuiltMedicine) => JSON.stringify(['strength', 'form', 'route', 'duration'].map((k) => foldName(m.fields[k]!.value ?? '')).concat(m.regimen.release ?? ''));
  for (const lines of groups.values()) {
    if (lines.length < 2) continue;
    const fits = lines.every(
      (m) =>
        m.ready && !m.injection && !m.regimen.asNeeded && m.primaryKind === 'none' && m.allowed.includes('track') &&
        !m.labels.some((l) => isSafety(l.code) || l.code === 'changing_dose') &&
        ['strength', 'form', 'route', 'duration'].every((k) => m.fields[k]!.state !== 'unverified'),
    );
    if (!fits || new Set(lines.map(same)).size !== 1) continue;
    for (const m of lines) m.combinesWith = lines.filter((o) => o !== m).map((o) => o.item.id);
  }
}

function detailsOf(m: BuiltMedicine): DetailsInput {
  return {
    kind: 'medicine',
    nameAsWritten: m.name,
    strength: verified(m.fields.strength!),
    form: verified(m.fields.form!),
    amountPerDose: verified(m.fields.amount!),
    foodTiming: null,
    instructions: verified(m.fields.instructions!),
    notes: null,
  };
}

/** What a change may update on the course: only values the person confirmed, and never to empty. */
function detailsPatch(c: Course, m: BuiltMedicine): Partial<Pick<Course, 'strength' | 'form' | 'amountPerDose' | 'instructions'>> {
  const out: Partial<Pick<Course, 'strength' | 'form' | 'amountPerDose' | 'instructions'>> = {};
  const s = verified(m.fields.strength!);
  const f = verified(m.fields.form!);
  const a = verified(m.fields.amount!);
  const i = verified(m.fields.instructions!);
  if (s && s !== c.strength) out.strength = s;
  if (f && f !== c.form) out.form = f;
  if (a && a !== c.amountPerDose) out.amountPerDose = a;
  if (i && i !== c.instructions) out.instructions = i;
  return out;
}

function decisionView(d: DecisionRow) {
  return {
    decision: d.decision as Decision,
    courseId: d.courseId,
    taskId: d.taskId,
    currentUse: d.currentUse,
    currentUseAt: d.currentUseAt ? d.currentUseAt.toISOString() : null,
    checkedWithDoctor: d.checkedWithDoctor,
    decidedAt: d.decidedAt.toISOString(),
  };
}

export function taskView(t: Prisma.RecordTaskGetPayload<object>) {
  return {
    id: t.id,
    recordId: t.recordId,
    lineId: t.itemId,
    kind: t.kind,
    title: t.title,
    aroundDate: t.aroundDate ? dateToIso(t.aroundDate) : null,
    reminderRequested: t.reminderRequested,
    /** Always "planned". A task is never shown as booked or done. */
    status: t.status,
    createdAt: t.createdAt.toISOString(),
  };
}

