import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../../persistence/database.js';
import { runAsPatient, runAsSystem } from '../../persistence/patient-context.js';
import { createItem } from '../../notifications/events.js';
import type { MessageQueue } from '../../ai-extraction/message-queue.js';
import type { StorageProvider } from '../../storage/storage-provider.js';
import { StorageKeyError } from '../../storage/storage-keys.js';
import { collectExport } from './collect.js';
import { buildExportZip } from './builder.js';
import { exportKey, type ExportStore } from './export-store.js';

/**
 * Plan v2 Phase 10 D8, D16: "Download my data".
 *
 * - One export at a time per person; at most 3 requests a day.
 * - The ZIP is built in the background. EXPORT_MODE=inline (local, tests, dev) builds it inside the API process;
 *   EXPORT_MODE=sqs sends `{ exportId }` to the exports queue and the API's own consumer builds it. The extraction
 *   worker is not used: it holds no database access by design, and an export is all database reads.
 * - A ready file expires 7 days after it was made. A download link is signed for at most 900 seconds and never stored.
 * - Logs hold the export id, status codes, byte counts and times only: no file names, titles or contents (rule 8).
 */
export const EXPORT_DAILY_LIMIT = 3;
export const EXPORT_KEEP_DAYS = 7;
const DAY_MS = 86_400_000;
/**
 * A build that has said nothing for this long was abandoned (the process stopped mid-build). In sqs mode the message
 * comes back after its 15-minute visibility timeout and may claim it again; a new request treats it as failed.
 */
export const EXPORT_STALE_BUILD_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ExportStatus = 'queued' | 'building' | 'ready' | 'failed' | 'expired';

export class ExportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ExportView {
  id: string;
  status: ExportStatus;
  requestedAt: string;
  readyAt?: string;
  expiresAt?: string;
  sizeBytes?: number;
  includeGenetic: boolean;
  forDeletion: boolean;
}

interface Row {
  id: string;
  status: string;
  requestedAt: Date;
  readyAt: Date | null;
  expiresAt: Date | null;
  sizeBytes: bigint | null;
  includeGenetic: boolean;
  forDeletion: boolean;
}

export interface ExportServiceOptions {
  prisma: PrismaClient;
  store: ExportStore;
  documents: Pick<StorageProvider, 'getObjectBuffer'>;
  mode?: 'inline' | 'sqs';
  queue?: MessageQueue;
  now?: () => Date;
  log?: (line: string) => void;
}

export class ExportService {
  private readonly prisma: PrismaClient;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly running = new Set<Promise<void>>();
  /** The end of the inline build queue. */
  private lastBuild: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: ExportServiceOptions) {
    this.prisma = opts.prisma;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((line) => console.log(line));
    if (opts.mode === 'sqs' && !opts.queue) throw new Error('EXPORT_MODE=sqs needs the exports queue');
  }

  private view(r: Row): ExportView {
    return {
      id: r.id,
      status: r.status as ExportStatus,
      requestedAt: r.requestedAt.toISOString(),
      ...(r.readyAt ? { readyAt: r.readyAt.toISOString() } : {}),
      ...(r.expiresAt ? { expiresAt: r.expiresAt.toISOString() } : {}),
      ...(r.sizeBytes !== null ? { sizeBytes: Number(r.sizeBytes) } : {}),
      includeGenetic: r.includeGenetic,
      forDeletion: r.forDeletion,
    };
  }

  /** "About 180 MB · Wi-Fi recommended": the stored files plus 5%, and how many genetic records a switch would add. */
  async estimate(pid: string): Promise<{ sizeBytes: number; includesGeneticCount: number }> {
    const records = await this.prisma.healthRecord.findMany({
      where: { patientProfileId: pid },
      select: { isRestricted: true, pages: { where: { isSplitCopy: false }, select: { document: { select: { fileSizeBytes: true } } } } },
    });
    let bytes = 0;
    let genetic = 0;
    for (const r of records) {
      if (r.isRestricted) {
        genetic += 1;
        continue;
      }
      for (const p of r.pages) bytes += p.document.fileSizeBytes;
    }
    return { sizeBytes: Math.ceil(bytes * 1.05), includesGeneticCount: genetic };
  }

  async request(userId: string, pid: string, input: { includeGenetic: boolean; forDeletion?: boolean }): Promise<ExportView> {
    const now = this.now();
    const row = await runTransaction(this.prisma, async (tx) => {
      // Serialise this patient's requests so the in-progress and daily checks hold under concurrent taps.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'export:' + pid}))`;
      // An abandoned build (stale building) or a request whose dispatch never happened (stale queued) must not block the
      // person for good: it is marked failed and a new request goes ahead.
      const stale = new Date(now.getTime() - EXPORT_STALE_BUILD_MS);
      await tx.dataExport.updateMany({
        where: { patientProfileId: pid, OR: [{ status: 'building', startedAt: { lt: stale } }, { status: 'queued', requestedAt: { lt: stale } }] },
        data: { status: 'failed', failedAt: now },
      });
      const running = await tx.dataExport.findFirst({ where: { patientProfileId: pid, status: { in: ['queued', 'building'] } }, select: { id: true } });
      if (running) throw new ExportError(409, 'EXPORT_IN_PROGRESS', 'An export is already being prepared');
      const today = await tx.dataExport.count({ where: { patientProfileId: pid, requestedAt: { gt: new Date(now.getTime() - DAY_MS) } } });
      if (today >= EXPORT_DAILY_LIMIT) throw new ExportError(429, 'RATE_LIMITED', 'Too many export requests today');
      const created = await tx.dataExport.create({
        data: { patientProfileId: pid, userId, includeGenetic: input.includeGenetic, forDeletion: input.forDeletion === true, requestedAt: now },
      });
      await tx.auditEvent.create({ data: { userId, action: 'DATA_EXPORT_REQUESTED', resourceType: 'DATA_EXPORT', resourceId: created.id } });
      return created;
    });
    this.log(`export ${row.id} queued`);
    try {
      await this.dispatch(row.id);
    } catch (err) {
      // The queue refused the message: mark the request failed so asking again works, then report the error.
      await runAsSystem(() => this.prisma.dataExport.updateMany({ where: { id: row.id, status: 'queued' }, data: { status: 'failed', failedAt: this.now() } })).catch(() => undefined);
      this.log(`export ${row.id} failed code=DispatchFailed ms=0`);
      throw err;
    }
    return this.view(row);
  }

  private async dispatch(exportId: string): Promise<void> {
    if (this.opts.mode === 'sqs') {
      await this.opts.queue!.send(JSON.stringify({ exportId }));
      return;
    }
    // T7-06: one build at a time, and the next starts on a later turn of the event loop, so requests are served between.
    const p: Promise<void> = this.lastBuild
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(() => runAsSystem(() => this.build(exportId)))
      .finally(() => this.running.delete(p));
    this.lastBuild = p.catch(() => undefined);
    this.running.add(p);
  }

  /** Tests and the inline mode: wait for exports started from this process. */
  async whenIdle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  async latest(pid: string): Promise<ExportView | null> {
    await this.expireDue(pid);
    const row = await this.prisma.dataExport.findFirst({ where: { patientProfileId: pid }, orderBy: [{ requestedAt: 'desc' }, { createdAt: 'desc' }] });
    return row ? this.view(row) : null;
  }

  /** A fresh signed link on every Save. Another patient's id, or a malformed one, is 404 (rule 4); after 7 days, 410. */
  async downloadUrl(userId: string, pid: string, exportId: string): Promise<{ url: string; expiresInSeconds: number }> {
    if (!UUID.test(exportId)) throw new ExportError(404, 'NOT_FOUND', 'Not found');
    await this.expireDue(pid);
    const row = await this.prisma.dataExport.findFirst({ where: { id: exportId, patientProfileId: pid } });
    if (!row) throw new ExportError(404, 'NOT_FOUND', 'Not found');
    if (row.status === 'expired') throw new ExportError(410, 'EXPORT_EXPIRED', 'This file has expired');
    if (row.status !== 'ready' || !row.storageKey) throw new ExportError(409, 'EXPORT_NOT_READY', 'This file is not ready');
    const d = row.readyAt ?? this.now();
    const ist = new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    let url: string;
    try {
      url = await this.opts.store.signedDownloadUrl(row.storageKey, pid, `ayoreni-export-${ist}.zip`);
    } catch (err) {
      if (err instanceof StorageKeyError) throw new ExportError(404, 'NOT_FOUND', 'Not found');
      throw err;
    }
    await runTransaction(this.prisma, async (tx) => {
      await tx.dataExport.updateMany({ where: { id: row.id, downloadedAt: null }, data: { downloadedAt: this.now() } });
      await tx.notification.updateMany({ where: { patientProfileId: pid, type: 'download_ready', dedupeKey: `download_ready:${row.id}`, doneAt: null }, data: { doneAt: this.now(), doneReason: 'downloaded' } });
      await tx.auditEvent.create({ data: { userId, action: 'DATA_EXPORT_DOWNLOADED', resourceType: 'DATA_EXPORT', resourceId: row.id } });
      // EG-07: every issued link is audited the same way (ids only), here in the same transaction as the download mark.
      await tx.auditEvent.create({ data: { userId, action: 'DOCUMENT_URL_ISSUED', resourceType: 'DATA_EXPORT', resourceId: row.id, patientProfileId: pid } });
    });
    return { url, expiresInSeconds: 900 };
  }

  /** Marks this patient's ready files past their 7 days as expired, and deletes them. The purge job does all patients. */
  private async expireDue(pid: string): Promise<void> {
    const due = await this.prisma.dataExport.findMany({ where: { patientProfileId: pid, status: 'ready', expiresAt: { lte: this.now() } }, select: { id: true, storageKey: true } });
    for (const d of due) await this.expireOne(pid, d);
  }

  private async expireOne(pid: string, d: { id: string; storageKey: string | null }): Promise<void> {
    if (d.storageKey) await this.opts.store.delete(d.storageKey, pid);
    await runTransaction(this.prisma, async (tx) => {
      await tx.dataExport.update({ where: { id: d.id }, data: { status: 'expired' } });
      await tx.notification.updateMany({ where: { patientProfileId: pid, type: 'download_ready', dedupeKey: `download_ready:${d.id}`, doneAt: null }, data: { doneAt: this.now(), doneReason: 'expired' } });
    });
  }

  /** The purge job's step (D10): every patient's files past their 7 days. Returns how many were expired. */
  async expireAllDue(): Promise<number> {
    return runAsSystem(async () => {
      const due = await this.prisma.dataExport.findMany({ where: { status: 'ready', expiresAt: { lte: this.now() } }, select: { id: true, storageKey: true, patientProfileId: true } });
      let n = 0;
      for (const d of due) {
        await runAsPatient(d.patientProfileId, () => this.expireOne(d.patientProfileId, d));
        n += 1;
      }
      return n;
    });
  }

  /** D3: the "Deletion waiting for your file" banner. A for-deletion file asked for since the last Cancel, while active. */
  async deletionWaiting(userId: string): Promise<{ exportId: string } | null> {
    return runAsSystem(async () => {
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { accountState: true, deletionWaitingCancelledAt: true } });
      if (!user || user.accountState !== 'ACTIVE') return null;
      const row = await this.prisma.dataExport.findFirst({
        where: {
          userId,
          forDeletion: true,
          status: { in: ['queued', 'building', 'ready'] },
          ...(user.deletionWaitingCancelledAt ? { requestedAt: { gt: user.deletionWaitingCancelledAt } } : {}),
        },
        orderBy: { requestedAt: 'desc' },
        select: { id: true },
      });
      return row ? { exportId: row.id } : null;
    });
  }

  /**
   * Builds one export. Trusted code (run as system); it reads the patient inside the patient's own scope. Safe to call
   * twice: only a queued export is claimed.
   */
  async build(exportId: string): Promise<void> {
    const claimed = await runAsSystem(async () => {
      const row = await this.prisma.dataExport.findUnique({ where: { id: exportId } });
      if (!row) return null;
      // A redelivered message may take over a build that was abandoned mid-way (the process stopped).
      const stale = new Date(this.now().getTime() - EXPORT_STALE_BUILD_MS);
      const claimable = row.status === 'queued' || (row.status === 'building' && row.startedAt !== null && row.startedAt < stale);
      if (!claimable) return null;
      const ok = await this.prisma.dataExport.updateMany({
        where: { id: exportId, OR: [{ status: 'queued' }, { status: 'building', startedAt: { lt: stale } }] },
        data: { status: 'building', startedAt: this.now(), attempts: { increment: 1 } },
      });
      return ok.count === 1 ? row : null;
    });
    if (!claimed) return;
    const pid = claimed.patientProfileId;
    const started = Date.now();
    try {
      const data = await collectExport(this.prisma, { userId: claimed.userId, patientProfileId: pid, includeGenetic: claimed.includeGenetic, now: this.now() });
      const key = exportKey(pid, exportId);
      // The summary PDF is drawn in one go: let waiting requests run first.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const zip = buildExportZip(data, (f) => this.opts.documents.getObjectBuffer(f.storageKey, pid));
      const bytes = await this.opts.store.put(key, pid, zip);
      const readyAt = this.now();
      await runAsPatient(pid, () =>
        runTransaction(this.prisma, async (tx) => {
          await tx.dataExport.update({ where: { id: exportId }, data: { status: 'ready', storageKey: key, sizeBytes: BigInt(bytes), readyAt, expiresAt: new Date(readyAt.getTime() + EXPORT_KEEP_DAYS * DAY_MS) } });
          await createItem(tx, { patientProfileId: pid, type: 'download_ready', dedupeKey: `download_ready:${exportId}` });
        }),
      );
      this.log(`export ${exportId} ready bytes=${bytes} ms=${Date.now() - started}`);
    } catch (err) {
      const code = err instanceof Error ? err.name : 'Error';
      this.log(`export ${exportId} failed code=${code} ms=${Date.now() - started}`);
      // updateMany: the row may be gone if the account was purged meanwhile.
      await runAsSystem(() => this.prisma.dataExport.updateMany({ where: { id: exportId, status: 'building' }, data: { status: 'failed', failedAt: this.now() } })).catch(() => {
        this.log(`export ${exportId} failed code=StatusNotSaved ms=${Date.now() - started}`);
      });
    }
  }

  /** EXPORT_MODE=sqs: the API process takes `{ exportId }` messages and builds them. Returns a stop function. */
  startConsumer(): () => void {
    const queue = this.opts.queue;
    if (!queue) throw new Error('No exports queue');
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        try {
          // A build can take minutes: keep the message hidden for 15 minutes; it is deleted once handled.
          const batch = await queue.receive({ maxMessages: 1, waitSeconds: 20, visibilityTimeoutSeconds: 900 });
          for (const m of batch) {
            let id: unknown;
            try {
              id = (JSON.parse(m.body) as { exportId?: unknown }).exportId;
            } catch {
              id = null;
            }
            if (typeof id === 'string' && UUID.test(id)) await runAsSystem(() => this.build(id as string));
            await queue.delete(m.receipt);
          }
        } catch {
          this.log('export consumer receive failed');
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
    };
    void loop();
    return () => {
      stopped = true;
    };
  }
}
