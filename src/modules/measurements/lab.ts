import type { Prisma, PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { defaultRecordTitle } from '../records/records.js';
import { effectiveValue } from '../records/review-rules.js';
import { recordMeasurementAudit } from './audit.js';
import { MeasurementError } from './service.js';

/**
 * Plan v2 Phase 9 D10 (HM-01 section 11.1, 13): lab results are a read-time view, from CHECKED result items only
 * ("Verified lab result" means the result item is checked, not that the whole record is verified: Lead review 2).
 * An item that is unchecked or unable to verify, or on a record that is not saved, is deleted or restricted, is absent.
 * Each row keeps the lab's own printed name, value, unit, range and flag exactly as printed: nothing is converted,
 * compared, judged or charted. Rows join only on the same printed test name (folded for case and spaces) or on a link the
 * person made ("Same test as...", Separate Tests undoes it). The view never edits a result: it is corrected on its record.
 */

type Db = Prisma.TransactionClient | PrismaClient;

const CHECKED_STATES = ['confirmed', 'edited', 'added_by_you', 'not_on_document'];
const PARTIAL_DATE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

/** Case and spacing folded: the join key. Never stored as a name. */
export const foldTestName = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export interface LabResult {
  itemId: string;
  recordId: string;
  recordTitle: string;
  /** The printed test name. */
  testName: string;
  /** The result as printed. */
  value: string;
  unit: string | null;
  /** The lab's own range, as printed. */
  referenceRange: string | null;
  /** The lab's own flag, as printed ("H"). The app words it "H · High, as marked by the lab". */
  flag: string | null;
  /** The panel heading as printed (the item's section), or null. */
  panel: string | null;
  /** The lab, from the record's checked details card. */
  labName: string | null;
  /** The checked date: the result's own test date, else the record's collection or report date. YYYY-MM-DD, or partial as printed. Never the upload date. */
  date: string | null;
}

export interface LabTest {
  /** An opaque key for Same test as... and Separate Tests. */
  groupKey: string;
  /** The printed name of the latest result. */
  name: string;
  panel: string | null;
  latest: LabResult;
  /** Newest first. */
  results: LabResult[];
  count: number;
  /** Present only when more than one printed name is joined here. */
  members: Array<{ testKey: string; printedNames: string[]; count: number }>;
}

const field = (fields: Array<{ key: string; readValue: string | null; userValue: string | null; source: string }>, key: string): string | null => {
  const f = fields.find((x) => x.key === key);
  const v = f ? effectiveValue(f)?.trim() : null;
  return v ? v : null;
};

/** Every checked lab result the rules allow, with the key of the printed test name. */
export async function eligibleLabResults(db: Db, pid: string): Promise<Array<LabResult & { testKey: string }>> {
  const rows = await db.recordReadingItem.findMany({
    where: {
      patientProfileId: pid,
      kind: 'result',
      groupKey: 'results',
      state: { in: CHECKED_STATES },
      reading: { supersededAt: null },
      record: { patientProfileId: pid, deletedAt: null, savedAt: { not: null }, isRestricted: false, documentType: 'laboratory_report', nextVersions: { none: { deletedAt: null, savedAt: { not: null } } } },
      // T5-20: a record the person replaced with an "updated copy" no longer counts; the newer copy's results do.
    },
    select: {
      id: true,
      recordId: true,
      section: true,
      position: true,
      fields: { select: { key: true, readValue: true, userValue: true, source: true } },
      record: { select: { title: true, createdAt: true, documentDate: true } },
    },
    orderBy: [{ recordId: 'asc' }, { position: 'asc' }],
  });
  if (rows.length === 0) return [];
  const recordIds = [...new Set(rows.map((r) => r.recordId))];
  const details = await db.recordReadingItem.findMany({
    where: { patientProfileId: pid, recordId: { in: recordIds }, kind: 'details', state: { in: CHECKED_STATES }, reading: { supersededAt: null } },
    select: { recordId: true, fields: { where: { key: 'labName' }, select: { key: true, readValue: true, userValue: true, source: true } } },
  });
  const labs = new Map(details.map((d) => [d.recordId, field(d.fields, 'labName')]));
  const out: Array<LabResult & { testKey: string }> = [];
  for (const r of rows) {
    const testName = field(r.fields, 'testName');
    const value = field(r.fields, 'result');
    // A result with no printed name or no printed value has nothing to list or to join on.
    if (!testName || !value) continue;
    const own = field(r.fields, 'testDate');
    const date = own && PARTIAL_DATE.test(own) ? own : r.record.documentDate ? r.record.documentDate.toISOString().slice(0, 10) : null;
    out.push({
      itemId: r.id,
      recordId: r.recordId,
      recordTitle: r.record.title ?? defaultRecordTitle(r.record.createdAt),
      testName,
      testKey: foldTestName(testName),
      value,
      unit: field(r.fields, 'unit'),
      referenceRange: field(r.fields, 'referenceRange'),
      flag: field(r.fields, 'flag'),
      panel: r.section?.trim() || null,
      labName: labs.get(r.recordId) ?? null,
      date,
    });
  }
  return out;
}

const byDateDesc = (a: { date: string | null; itemId: string }, b: { date: string | null; itemId: string }): number => {
  if (a.date !== b.date) return a.date === null ? 1 : b.date === null ? -1 : a.date < b.date ? 1 : -1;
  return a.itemId < b.itemId ? -1 : 1;
};

export interface LinkRow {
  testKey: string;
  joinedIntoKey: string;
}

/** The root key of a printed name, following the person's links (a chain is short; a loop cannot be made, and is cut anyway). */
export function resolveKey(links: Map<string, string>, key: string): string {
  let cur = key;
  for (let i = 0; i < 50; i++) {
    const next = links.get(cur);
    if (next === undefined) break;
    cur = next;
  }
  return cur;
}

export function groupTests(results: Array<LabResult & { testKey: string }>, links: LinkRow[]): LabTest[] {
  const map = new Map(links.map((l) => [l.testKey, l.joinedIntoKey]));
  const groups = new Map<string, Array<LabResult & { testKey: string }>>();
  for (const r of results) {
    const root = resolveKey(map, r.testKey);
    groups.set(root, [...(groups.get(root) ?? []), r]);
  }
  const tests: LabTest[] = [];
  for (const [groupKey, rs] of groups) {
    const sorted = [...rs].sort(byDateDesc);
    const latest = sorted[0]!;
    const keys = new Map<string, { names: Set<string>; count: number }>();
    for (const r of sorted) {
      const k = keys.get(r.testKey) ?? { names: new Set<string>(), count: 0 };
      k.names.add(r.testName);
      k.count += 1;
      keys.set(r.testKey, k);
    }
    const strip = ({ testKey: _k, ...rest }: LabResult & { testKey: string }): LabResult => rest;
    tests.push({
      groupKey,
      name: latest.testName,
      panel: latest.panel,
      latest: strip(latest),
      results: sorted.map(strip),
      count: sorted.length,
      members: keys.size > 1 ? [...keys].map(([testKey, v]) => ({ testKey, printedNames: [...v.names], count: v.count })) : [],
    });
  }
  // The tests of the latest reports first (HM-01 11.1), then by name.
  return tests.sort((a, b) => byDateDesc({ date: a.latest.date, itemId: a.name }, { date: b.latest.date, itemId: b.name }));
}

export class LabService {
  constructor(private readonly prisma: PrismaClient) {}

  private async load(db: Db, pid: string) {
    const [results, links] = await Promise.all([
      eligibleLabResults(db, pid),
      db.labTestLink.findMany({ where: { patientProfileId: pid }, select: { testKey: true, joinedIntoKey: true } }),
    ]);
    return { results, links, tests: groupTests(results, links) };
  }

  /** `GET /measurements/lab` */
  async list(pid: string) {
    const { tests } = await this.load(this.prisma, pid);
    return { tests, count: tests.reduce((n, t) => n + t.count, 0) };
  }

  /** "Same test as...": joins the group `groupKey` into the group `intoGroupKey`. Only the person's own tests can be joined. */
  async join(userId: string, pid: string, groupKey: string, intoGroupKey: string) {
    if (groupKey === intoGroupKey) throw new MeasurementError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: 'intoGroupKey', message: 'Choose a different test' }]);
    await runTransaction(this.prisma, async (tx) => {
      const { tests } = await this.load(tx, pid);
      const keys = new Set(tests.map((t) => t.groupKey));
      if (!keys.has(groupKey) || !keys.has(intoGroupKey)) throw new MeasurementError(404, 'NOT_FOUND', 'Test not found');
      const link = await tx.labTestLink.create({ data: { patientProfileId: pid, testKey: groupKey, joinedIntoKey: intoGroupKey } });
      await recordMeasurementAudit(tx, { userId, kind: 'LAB_TESTS_JOINED', resourceId: link.id });
    });
    return this.list(pid);
  }

  /** Separate Tests (the undo): every printed name joined into the group becomes its own test again. */
  async separate(userId: string, pid: string, groupKey: string) {
    await runTransaction(this.prisma, async (tx) => {
      const { tests, links } = await this.load(tx, pid);
      if (!tests.some((t) => t.groupKey === groupKey)) throw new MeasurementError(404, 'NOT_FOUND', 'Test not found');
      const map = new Map(links.map((l) => [l.testKey, l.joinedIntoKey]));
      const members = links.filter((l) => resolveKey(map, l.testKey) === groupKey).map((l) => l.testKey);
      if (members.length === 0) throw new MeasurementError(409, 'NOT_JOINED', 'Nothing is joined to this test');
      await tx.labTestLink.deleteMany({ where: { patientProfileId: pid, testKey: { in: members } } });
      await recordMeasurementAudit(tx, { userId, kind: 'LAB_TESTS_SEPARATED', resourceId: pid });
    });
    return this.list(pid);
  }
}

/** For `GET /records/summary`: a count and the latest date only, never a value. */
export async function labSummary(db: Db, pid: string): Promise<{ count: number; latestDate: string | null }> {
  const results = await eligibleLabResults(db, pid);
  const dates = results.map((r) => r.date).filter((d): d is string => d !== null).sort();
  return { count: results.length, latestDate: dates.length > 0 ? dates[dates.length - 1]! : null };
}
