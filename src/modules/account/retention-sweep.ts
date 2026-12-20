import type { PrismaClient } from '@prisma/client';
import { runAsSystem } from '../persistence/patient-context.js';
import { runTransaction } from '../persistence/database.js';
import { renderStorageKey } from '../records/page-render.js';

/**
 * EG-02 (data-protection pack): the retention sweep. A record the person deleted, or marked "Not mine", is hidden at once
 * (`deleted_at`). After RETENTION_DAYS (30) the sweep removes it for good: its stored files first (the original document
 * and any cached page image), then its rows (pages, readings, items and links cascade), with a `RECORD_PURGED` audit row
 * (ids and a code only). Soft-deleted allergies, implants, conditions and measurements go the same way.
 *
 * Rules:
 * - Files go first and fail closed. Each key is deleted through the storage provider, which checks it is exactly
 *   documents/<patientProfileId>/<uuid> for this patient. If one delete fails, that record's rows stay and the next run
 *   tries again; nothing is half-removed.
 * - A document that another record still uses (a split record, a copy not yet deleted), or a prescription or timeline event
 *   points at, is kept: only a file nobody else needs is deleted.
 * - Day 29 is kept, day 31 is gone: the cutoff is `now - 30 days`, strictly older.
 * - Idempotent and one record at a time, like the account purge. Logs and metrics hold counts only (rule 8).
 */
export const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
/** The audit actor when the profile has no login (a dependent): the nil id, meaning "the system". */
const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000000';

export interface SweepDeps {
  prisma: PrismaClient;
  /** Deletes one stored object of the patient. Must throw when the key is not the patient's own or the delete failed. */
  deleteObject: (patientProfileId: string, storageKey: string) => Promise<void>;
  now?: () => Date;
}

export interface SweepResult {
  recordsPurged: number;
  filesDeleted: number;
  itemsPurged: number;
  failures: number;
}

const ITEM_TABLES = ['allergy', 'implant', 'condition', 'measurement'] as const;
const ITEM_RESOURCE: Record<(typeof ITEM_TABLES)[number], string> = {
  allergy: 'ALLERGY',
  implant: 'IMPLANT',
  condition: 'CONDITION',
  measurement: 'MEASUREMENT',
};

export async function sweepDeleted(deps: SweepDeps): Promise<SweepResult> {
  // The whole sweep runs as trusted system code. Prisma queries start when awaited, so the scope must wrap the awaits.
  return runAsSystem(() => sweepAsSystem(deps));
}

async function sweepAsSystem(deps: SweepDeps): Promise<SweepResult> {
  const now = (deps.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
  const result: SweepResult = { recordsPurged: 0, filesDeleted: 0, itemsPurged: 0, failures: 0 };

  const due = await runAsSystem(() =>
    deps.prisma.healthRecord.findMany({
      where: { deletedAt: { lt: cutoff } },
      orderBy: { deletedAt: 'asc' },
      select: { id: true, patientProfileId: true, createdByUserId: true, patientProfile: { select: { userId: true } }, pages: { select: { documentId: true } } },
    }),
  );

  for (const rec of due) {
    try {
      const pid = rec.patientProfileId;
      const docIds = [...new Set(rec.pages.map((p) => p.documentId))];
      // A document is orphaned when no page of another record (alive or not yet due) and no prescription, item or timeline
      // event still needs it.
      const orphaned: Array<{ id: string; storageKey: string; pageCount: number | null }> = [];
      for (const documentId of docIds) {
        const doc = await runAsSystem(() =>
          deps.prisma.document.findFirst({
            where: { id: documentId, patientProfileId: pid },
            select: {
              id: true,
              storageKey: true,
              pageCount: true,
              _count: { select: { prescriptions: true, prescriptionItems: true, timelineEvents: true } },
            },
          }),
        );
        if (!doc) continue;
        const others = await runAsSystem(() => deps.prisma.healthRecordPage.count({ where: { documentId, recordId: { not: rec.id } } }));
        const used = doc._count.prescriptions + doc._count.prescriptionItems + doc._count.timelineEvents;
        if (others === 0 && used === 0) orphaned.push({ id: doc.id, storageKey: doc.storageKey, pageCount: doc.pageCount });
      }

      // Files first. A failure here leaves every row in place for the next run.
      for (const doc of orphaned) {
        await deps.deleteObject(pid, doc.storageKey);
        result.filesDeleted += 1;
        // The cached page images of a PDF (made for the crop view) live at deterministic keys of their own.
        for (let page = 1; page <= (doc.pageCount ?? 0); page++) await deps.deleteObject(pid, renderStorageKey(pid, doc.id, page));
      }

      await runAsSystem(() =>
        runTransaction(deps.prisma, async (tx) => {
          await tx.healthRecord.delete({ where: { id: rec.id } });
          if (orphaned.length > 0) {
            await tx.uploadIntent.deleteMany({ where: { storageKey: { in: orphaned.map((d) => d.storageKey) } } });
            await tx.document.deleteMany({ where: { id: { in: orphaned.map((d) => d.id) }, patientProfileId: pid } });
          }
          await tx.auditEvent.create({
            data: { userId: rec.patientProfile.userId ?? rec.createdByUserId ?? SYSTEM_ACTOR, action: 'RECORD_PURGED', resourceType: 'HEALTH_RECORD', resourceId: rec.id, patientProfileId: pid },
          });
        }),
      );
      result.recordsPurged += 1;
    } catch {
      result.failures += 1;
    }
  }

  for (const table of ITEM_TABLES) {
    try {
      const rows = await runAsSystem(() =>
        (deps.prisma[table] as unknown as { findMany(args: object): Promise<Array<{ id: string; patientProfileId: string; patientProfile: { userId: string | null } }>> }).findMany({
          where: { deletedAt: { lt: cutoff } },
          select: { id: true, patientProfileId: true, patientProfile: { select: { userId: true } } },
        }),
      );
      for (const row of rows) {
        try {
          await runAsSystem(() =>
            runTransaction(deps.prisma, async (tx) => {
              await (tx[table] as unknown as { delete(args: object): Promise<unknown> }).delete({ where: { id: row.id } });
              await tx.auditEvent.create({
                data: { userId: row.patientProfile.userId ?? SYSTEM_ACTOR, action: 'HEALTH_ITEM_PURGED', resourceType: ITEM_RESOURCE[table], resourceId: row.id, patientProfileId: row.patientProfileId },
              });
            }),
          );
          result.itemsPurged += 1;
        } catch {
          result.failures += 1;
        }
      }
    } catch {
      result.failures += 1;
    }
  }
  return result;
}
