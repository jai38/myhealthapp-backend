import type { PrismaClient } from '@prisma/client';
import { defaultRecordTitle } from '../records/records.js';
import { inOneScope } from '../persistence/database.js';
import { eligibleItems } from './suggestions.js';
import { measurementsSummary } from '../measurements/summary.js';
import { timelineSummary } from '../medical-timeline/summary.js';

/**
 * `GET /records/summary`, first cut (Plan v2 Phase 9 D20, D1): counts and the three newest saved records. Every
 * value is the person's own, a record-level value the server already gates on checking (`documentDate`,
 * `verificationStatus`), or a count. Never a condition name, a value, a result or a judgement.
 */
export function recordsSummary(prisma: PrismaClient, pid: string, now: Date = new Date()) {
  return inOneScope(prisma, () => summarise(prisma, pid, now));
}

async function summarise(prisma: PrismaClient, pid: string, now: Date) {
  const [documentsCount, unsavedCount, recent, conditions, items, measurements, timeline] = await Promise.all([
    prisma.healthRecord.count({ where: { patientProfileId: pid, deletedAt: null, savedAt: { not: null } } }),
    prisma.healthRecord.count({ where: { patientProfileId: pid, deletedAt: null, savedAt: null } }),
    prisma.healthRecord.findMany({
      where: { patientProfileId: pid, deletedAt: null, savedAt: { not: null } },
      orderBy: [{ savedAt: 'desc' }, { id: 'asc' }],
      take: 3,
      select: { id: true, title: true, createdAt: true, documentType: true, documentDate: true, verificationStatus: true, isRestricted: true, savedAt: true },
    }),
    prisma.condition.groupBy({ by: ['status'], where: { patientProfileId: pid, deletedAt: null, mergedIntoId: null }, _count: { _all: true } }),
    eligibleItems(prisma, pid),
    measurementsSummary(prisma, pid),
    timelineSummary(prisma, pid, now),
  ]);
  const n = (s: string) => conditions.find((c) => c.status === s)?._count._all ?? 0;
  return {
    /** `unsaved`: uploads not saved yet. GET /records lists them, so the home is not empty when only they exist (R2-06). */
    documents: { count: documentsCount, unsaved: unsavedCount },
    conditions: {
      current: n('CURRENT'),
      notSure: n('NOT_SURE'),
      past: n('PAST'),
      /** Wordings waiting in "Check what your doctors wrote": not linked, not dismissed. */
      toReview: items.filter((i) => !i.linked && !i.dismissed).length,
    },
    /** Plan v2 Phase 9 T2: readings and checked lab results, counts and the latest entry's type and date only. */
    measurements,
    /** Plan v2 Phase 9 T3: the count and the newest dated entry's type and date only (R-00 "Latest: Hospital stay · 3–7 Nov"). */
    timeline,
    recent: recent.map((r) => ({
      id: r.id,
      title: r.isRestricted ? 'Restricted record' : (r.title ?? defaultRecordTitle(r.createdAt)),
      documentType: r.documentType,
      documentDate: r.isRestricted || !r.documentDate ? null : r.documentDate.toISOString().slice(0, 10),
      verificationStatus: r.verificationStatus,
      isRestricted: r.isRestricted,
      savedAt: r.savedAt!.toISOString(),
    })),
  };
}
