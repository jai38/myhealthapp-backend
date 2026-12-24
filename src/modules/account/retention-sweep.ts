import type { PrismaClient } from '@prisma/client';
import { runAsSystem } from '../persistence/patient-context.js';
import { runTransaction } from '../persistence/database.js';
import { renderStorageKey } from '../records/page-render.js';
import { partStorageKey } from '../records/part-original.js';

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
      select: { id: true, patientProfileId: true, createdByUserId: true, patientProfile: { select: { userId: true } }, pages: { select: { documentId: true, pdfPageFrom: true, pdfPageTo: true } } },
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
      // A split part's own original goes with its record, even while the shared upload stays for the other parts.
      for (const p of rec.pages) {
        if (p.pdfPageFrom && p.pdfPageTo) await deps.deleteObject(pid, partStorageKey(pid, p.documentId, p.pdfPageFrom, p.pdfPageTo));
      }
      for (const doc of orphaned) {
        await deps.deleteObject(pid, doc.storageKey);
        result.filesDeleted += 1;
        // The cached page images of a PDF (made for the crop view) live at deterministic keys of their own.
        for (const key of derivedKeys(pid, doc)) await deps.deleteObject(pid, key);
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

/**
 * Backend review M4 (beyond EG-02): objects nobody owns any more.
 *
 * - An upload intent that was never confirmed (the person left, the app crashed, the file was rejected) keeps its stored
 *   object. After ORPHAN_GRACE_HOURS (24) the object and the intent row go.
 * - A document that no record page, prescription, prescription line or timeline event points at (a confirmed upload that
 *   never became a record, or whose record was removed) goes the same way after the same wait, so an upload in the middle of
 *   being made into a record is never touched.
 *
 * Objects are deleted through the storage provider (`deleteObject`), which refuses any key that is not exactly
 * documents/<patientProfileId>/<uuid> for that patient, and a failed delete leaves the row for the next run. Audit rows hold
 * ids and a code only.
 */
export const ORPHAN_GRACE_HOURS = 24;

/** Files made from an upload, at their deterministic keys: the page pictures and the originals of split parts (any range). */
function derivedKeys(patientProfileId: string, doc: { id: string; pageCount: number | null }): string[] {
  const keys: string[] = [];
  for (let from = 1; from <= (doc.pageCount ?? 0); from++) {
    keys.push(renderStorageKey(patientProfileId, doc.id, from));
    for (let to = from; to <= doc.pageCount!; to++) keys.push(partStorageKey(patientProfileId, doc.id, from, to));
  }
  return keys;
}
const HOUR_MS = 3_600_000;

export interface OrphanSweepResult {
  intentsPurged: number;
  documentsPurged: number;
  failures: number;
}

export async function sweepOrphans(deps: SweepDeps): Promise<OrphanSweepResult> {
  return runAsSystem(() => sweepOrphansAsSystem(deps));
}

async function sweepOrphansAsSystem(deps: SweepDeps): Promise<OrphanSweepResult> {
  const now = (deps.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - ORPHAN_GRACE_HOURS * HOUR_MS);
  const result: OrphanSweepResult = { intentsPurged: 0, documentsPurged: 0, failures: 0 };
  const actorOf = async (pid: string) => (await runAsSystem(() => deps.prisma.patientProfile.findUnique({ where: { id: pid }, select: { userId: true } })))?.userId ?? SYSTEM_ACTOR;

  const intents = await runAsSystem(() =>
    deps.prisma.uploadIntent.findMany({ where: { consumed: false, createdAt: { lt: cutoff } }, orderBy: { createdAt: 'asc' }, select: { id: true, storageKey: true, patientProfileId: true } }),
  );
  for (const intent of intents) {
    try {
      // A confirmed upload has a document row on the same key; that is the document sweep's business, not this one's.
      if (await runAsSystem(() => deps.prisma.document.findUnique({ where: { storageKey: intent.storageKey }, select: { id: true } }))) continue;
      await deps.deleteObject(intent.patientProfileId, intent.storageKey);
      const userId = await actorOf(intent.patientProfileId);
      await runAsSystem(() =>
        runTransaction(deps.prisma, async (tx) => {
          await tx.uploadIntent.delete({ where: { id: intent.id } });
          await tx.auditEvent.create({ data: { userId, action: 'UPLOAD_INTENT_PURGED', resourceType: 'UPLOAD_INTENT', resourceId: intent.id, patientProfileId: intent.patientProfileId } });
        }),
      );
      result.intentsPurged += 1;
    } catch {
      result.failures += 1;
    }
  }

  const docs = await runAsSystem(() =>
    deps.prisma.document.findMany({
      where: { kind: 'UPLOAD', uploadedAt: { lt: cutoff }, recordPages: { none: {} }, prescriptions: { none: {} }, prescriptionItems: { none: {} }, timelineEvents: { none: {} } },
      orderBy: { uploadedAt: 'asc' },
      select: { id: true, storageKey: true, patientProfileId: true, pageCount: true },
    }),
  );
  for (const doc of docs) {
    try {
      await deps.deleteObject(doc.patientProfileId, doc.storageKey);
      for (const key of derivedKeys(doc.patientProfileId, doc)) await deps.deleteObject(doc.patientProfileId, key);
      const userId = await actorOf(doc.patientProfileId);
      await runAsSystem(() =>
        runTransaction(deps.prisma, async (tx) => {
          await tx.uploadIntent.deleteMany({ where: { storageKey: doc.storageKey } });
          await tx.document.delete({ where: { id: doc.id } });
          await tx.auditEvent.create({ data: { userId, action: 'DOCUMENT_ORPHAN_PURGED', resourceType: 'DOCUMENT', resourceId: doc.id, patientProfileId: doc.patientProfileId } });
        }),
      );
      result.documentsPurged += 1;
    } catch {
      result.failures += 1;
    }
  }
  return result;
}

/** EG-09: how long audit rows are kept after the account (or dependent profile) they are about is purged. */
export const AUDIT_RETENTION_DAYS = 365;
/** The rows that say when a subject was purged: the retention clock starts at their time. */
const PURGE_MARKERS = ['DEPENDENT_PURGED', 'ACCOUNT_PURGED'];

/**
 * EG-09: deletes the audit rows of a purged subject once `retentionDays` have passed since the purge, the purge's own row
 * included. Every action code is treated the same: security events (RECOVERY_CODE_*, ACCOUNT_DELETION_*) are neither
 * dropped earlier nor kept longer. Rows of an account that still exists are never touched by age.
 *
 * A subject's rows are those it acted in (`user_id`) and those about its profile (`patient_profile_id`, which covers what
 * a manager did on it). Returns the number of rows deleted.
 */
export async function sweepAudit(prisma: PrismaClient, now: Date, retentionDays: number = AUDIT_RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  return runAsSystem(async () => {
    const markers = await prisma.auditEvent.findMany({
      where: { action: { in: PURGE_MARKERS }, createdAt: { lt: cutoff } },
      select: { action: true, userId: true, resourceId: true, patientProfileId: true },
    });
    let deleted = 0;
    // Dependents first: their marker carries the guardian's user id, so the guardian's own step would remove it.
    for (const m of [...markers].sort((a, b) => PURGE_MARKERS.indexOf(a.action) - PURGE_MARKERS.indexOf(b.action))) {
      const where =
        m.action === 'DEPENDENT_PURGED'
          ? m.resourceId ? { patientProfileId: m.resourceId } : null
          : { OR: [{ userId: m.userId }, ...(m.patientProfileId ? [{ patientProfileId: m.patientProfileId }] : [])] };
      if (where) deleted += (await prisma.auditEvent.deleteMany({ where })).count;
    }
    return deleted;
  });
}
