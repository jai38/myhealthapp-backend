import { Router, type NextFunction, type Request, type Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { requireUuidParams } from '../../middleware/ids.js';
import { isDocumentType, type DocumentType } from '../ai-extraction/document-types.js';
import { defaultRecordTitle } from './records.js';

/**
 * R-DOC-02 "Linked records": the other saved records that are connected to this one by something the person (or
 * their saved decisions) already made. Nothing is guessed from a document's text and nothing is stored here.
 *
 * What counts as a link (the data model holds no bill-to-prescription link, so none is invented):
 *   previous_version / newer_version   a record saved as "an updated copy" of another (previousVersionId)
 *   split_from / split_into            a record made by splitting a mixed file (splitFromRecordId)
 *   same_condition                     both are linked to the same condition (a person's own condition link), or one is the condition's source
 *   same_medicine                      a reconcile decision on both records points at the same course (track, change, restart, new course, link, keep, record only)
 * "Same test as" is a link between test names, not between records, so it is not a record link.
 */
export type LinkRelation = 'previous_version' | 'newer_version' | 'split_from' | 'split_into' | 'same_condition' | 'same_medicine';

export interface RecordLink {
  recordId: string;
  title: string;
  documentType: DocumentType | null;
  documentDate: string | null;
  relation: LinkRelation;
}

const RELATION_ORDER: readonly LinkRelation[] = ['previous_version', 'newer_version', 'split_from', 'split_into', 'same_condition', 'same_medicine'];

export class RecordLinksService {
  constructor(private readonly prisma: PrismaClient) {}

  /** null = 404: unknown, deleted or another patient's record. */
  async list(pid: string, recordId: string): Promise<RecordLink[] | null> {
    const self = await this.prisma.healthRecord.findFirst({
      where: { id: recordId, patientProfileId: pid, deletedAt: null },
      select: { id: true, previousVersionId: true, splitFromRecordId: true },
    });
    if (!self) return null;

    const [newer, splitInto, conditionLinks, ownCondition, decisions] = await Promise.all([
      this.prisma.healthRecord.findMany({ where: { patientProfileId: pid, previousVersionId: recordId }, select: { id: true } }),
      this.prisma.healthRecord.findMany({ where: { patientProfileId: pid, splitFromRecordId: recordId }, select: { id: true } }),
      this.prisma.conditionRecordLink.findMany({ where: { patientProfileId: pid, recordId, condition: { deletedAt: null, mergedIntoId: null } }, select: { conditionId: true } }),
      this.prisma.condition.findMany({ where: { patientProfileId: pid, sourceRecordId: recordId, deletedAt: null, mergedIntoId: null }, select: { id: true } }),
      this.prisma.reconcileDecision.findMany({ where: { patientProfileId: pid, recordId, courseId: { not: null } }, select: { courseId: true } }),
    ]);
    const conditionIds = [...new Set([...conditionLinks.map((l) => l.conditionId), ...ownCondition.map((c) => c.id)])];
    const courseIds = [...new Set(decisions.map((d) => d.courseId!))];

    const [viaCondition, viaConditionSource, viaCourse] = await Promise.all([
      conditionIds.length ? this.prisma.conditionRecordLink.findMany({ where: { patientProfileId: pid, conditionId: { in: conditionIds }, recordId: { not: recordId } }, select: { recordId: true } }) : [],
      conditionIds.length ? this.prisma.condition.findMany({ where: { patientProfileId: pid, id: { in: conditionIds }, sourceRecordId: { not: null } }, select: { sourceRecordId: true } }) : [],
      courseIds.length ? this.prisma.reconcileDecision.findMany({ where: { patientProfileId: pid, courseId: { in: courseIds }, recordId: { not: recordId } }, select: { recordId: true } }) : [],
    ]);

    const found = new Map<LinkRelation, Set<string>>();
    const add = (relation: LinkRelation, id: string | null | undefined) => {
      if (!id || id === recordId) return;
      (found.get(relation) ?? found.set(relation, new Set()).get(relation)!).add(id);
    };
    add('previous_version', self.previousVersionId);
    newer.forEach((r) => add('newer_version', r.id));
    add('split_from', self.splitFromRecordId);
    splitInto.forEach((r) => add('split_into', r.id));
    viaCondition.forEach((r) => add('same_condition', r.recordId));
    viaConditionSource.forEach((c) => add('same_condition', c.sourceRecordId));
    viaCourse.forEach((r) => add('same_medicine', r.recordId));

    const ids = [...new Set([...found.values()].flatMap((s) => [...s]))];
    if (ids.length === 0) return [];
    // Only the person's own, saved, not deleted records. A restricted one is named as the list names it (CLR-08).
    const rows = await this.prisma.healthRecord.findMany({
      where: { id: { in: ids }, patientProfileId: pid, deletedAt: null, savedAt: { not: null } },
      select: { id: true, title: true, createdAt: true, documentType: true, documentDate: true, isRestricted: true, savedAt: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: Array<RecordLink & { sort: string }> = [];
    for (const relation of RELATION_ORDER) {
      for (const id of found.get(relation) ?? []) {
        const r = byId.get(id);
        if (!r) continue;
        out.push({
          recordId: r.id,
          title: r.isRestricted ? 'Restricted record' : (r.title ?? defaultRecordTitle(r.createdAt)),
          documentType: r.documentType && isDocumentType(r.documentType) ? r.documentType : null,
          documentDate: r.isRestricted || !r.documentDate ? null : r.documentDate.toISOString().slice(0, 10),
          relation,
          sort: `${RELATION_ORDER.indexOf(relation)}|${(r.documentDate ?? r.createdAt).toISOString()}`,
        });
      }
    }
    // Relation order first, then the newest document (or upload) first within a relation.
    out.sort((x, y) => {
      const [xr, xd] = x.sort.split('|');
      const [yr, yd] = y.sort.split('|');
      return xr !== yr ? Number(xr) - Number(yr) : yd! < xd! ? -1 : yd! > xd! ? 1 : 0;
    });
    return out.map(({ sort: _sort, ...l }) => l);
  }
}

/** Mounted at /records behind the access guard. Identity is the token's; a malformed or foreign id is a 404 (rule 4). */
export function createRecordLinksRouter(service: RecordLinksService): Router {
  const router = Router();
  requireUuidParams(router, ['id'], { code: 'NOT_FOUND', message: 'Record not found' });
  router.get('/:id/links', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await service.list(req.authContext!.patientProfileId, String(req.params.id));
      if (!data) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
        return;
      }
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });
  return router;
}
