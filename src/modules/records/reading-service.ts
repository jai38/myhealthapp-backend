import crypto from 'node:crypto';
import { aiReadingState } from '../legal/ai-reading.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { runAsPatient, runAsSystem } from '../persistence/patient-context.js';
import type { StorageProvider } from '../storage/storage-provider.js';
import type { ReadingProvider, ReadingInput } from '../ai-extraction/provider.js';
import { runReading } from '../ai-extraction/pipeline.js';
import { describeFailure } from '../ai-extraction/extraction-worker.js';
import type { ReadingDispatcher, ReadingResultMessage, ReadingWorkMessage, FailureCode } from '../ai-extraction/messages.js';
import { emptyDetailsItem, reparseReadingOutput, type ReadingOutput } from '../ai-extraction/reading-output.js';
import { typeDef, isDocumentType, type DocumentType } from '../ai-extraction/document-types.js';
import { recordAudit } from './audit.js';
import { PopplerPageRenderer, type PdfPageRenderer } from './page-render.js';
import { ensurePartOriginal } from './part-original.js';
import { computeVerification, documentDateOf } from './review-rules.js';
import { notifyReadingFailed, notifyReadingRead } from '../notifications/events.js';
import { itemsAsLike, sectionsOf, typeOrNull, type ReadingRow } from './reading-view.js';
import { guardianAccessEnded } from '../family/age.js';

/**
 * Plan v2 Phase 5 T1: the life of a reading (D2).
 *
 *   queued -> reading -> read | failed
 *
 * `POST /records` queues one. Inline (dev) it runs as a background task of the API process; in queue mode
 * (production) a message goes to the worker and the result comes back through the result consumer. Both paths
 * end in `apply`, which re-checks everything the worker said before storing it. A reading that was replaced
 * (type changed, Try Again) is out of date; a late result for it is dropped.
 */

export const MAX_ATTEMPTS = 3;
const STALE_MS = 10 * 60_000;

type Tx = Prisma.TransactionClient;

export interface ReadingServiceOptions {
  provider: ReadingProvider;
  /** When set, reading runs in the worker; otherwise inline in this process. */
  dispatcher?: ReadingDispatcher;
  /** Tests that drive reading by hand turn the automatic start off. */
  autoStart?: boolean;
  log?: (line: string) => void;
  /** Draws a split part's own pages, which is all the provider is sent for it. */
  renderer?: PdfPageRenderer;
}

export interface NewReading {
  recordId: string;
  patientProfileId: string;
  userId: string;
  /** The confirmed type, or null to classify first. */
  requestedType: DocumentType | null;
  /** A reading made for a confirmed type keeps the earlier suggestion for 3B. */
  carry?: { suggestedType: string | null; typeUncertain: boolean; mixedSegments?: Prisma.JsonValue };
}

export class ReadingService {
  private readonly inflight = new Set<Promise<void>>();
  private readonly autoStart: boolean;
  private readonly log: (line: string) => void;
  private readonly renderer: PdfPageRenderer;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageProvider,
    private readonly options: ReadingServiceOptions,
  ) {
    this.autoStart = options.autoStart ?? true;
    this.log = options.log ?? (() => {});
    this.renderer = options.renderer ?? new PopplerPageRenderer();
  }

  get providerName(): string {
    return this.options.provider.providerName;
  }

  get queueMode(): boolean {
    return Boolean(this.options.dispatcher);
  }

  /** Resolves when every background reading has finished (tests, and a clean shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /**
   * Creates the reading row inside the caller's transaction. A genetic type is read at once with nothing to
   * read: an empty details card for the person to fill (CLR-08). Returns the id and whether a job must start.
   */
  /**
   * Whether the person has AI reading on (Phase 10 D7; aiReadingState). The latest AI_READING consent row decides; with no
   * row, only a granted health-data notice that covers AI reading switches it on. Otherwise nothing is sent to the AI
   * provider (DPDP s.6, SPDI r.5).
   */
  async aiReadingOn(tx: Pick<Tx, 'consentRecord' | 'patientProfile'>, userId: string, patientProfileId?: string): Promise<boolean> {
    // Phase 12: the switch that counts belongs to the profile's person. A dependent has no login, so its guardian's switch
    // on the profile decides (off by default); a managed adult's own consent decides, not the manager's.
    if (patientProfileId) {
      const profile = await tx.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true, kind: true, aiReadingEnabled: true, dateOfBirth: true } });
      // A guardian's switch stops counting on the 18th birthday: nothing more is read until the young adult claims.
      if (profile?.kind === 'DEPENDENT' && !profile.userId) return profile.aiReadingEnabled && !guardianAccessEnded(profile.dateOfBirth, new Date());
      if (profile?.userId) userId = profile.userId;
    }
    const latest = (kind: 'AI_READING' | 'HEALTH_DATA') =>
      tx.consentRecord.findFirst({ where: { userId, kind }, orderBy: [{ acceptedAt: 'desc' }, { action: 'desc' }], select: { action: true, version: true, acceptedAt: true } });
    const ai = await latest('AI_READING');
    return aiReadingState(ai, ai ? null : await latest('HEALTH_DATA')).enabled;
  }

  /**
   * T01-21: whether a reading asked for at `since` may still go on. Consent must be on now, and neither AI reading nor
   * the health-data consent may have been withdrawn since it was asked for (agreeing again does not revive it).
   */
  private async consentStillStands(tx: Tx, userId: string, patientProfileId: string, since: Date): Promise<boolean> {
    if (!(await this.aiReadingOn(tx, userId, patientProfileId))) return false;
    const profile = await tx.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true } });
    // The person the record is about; a dependent has no login, so the guardian who asked.
    const subject = profile?.userId ?? userId;
    const health = await tx.consentRecord.findFirst({ where: { userId: subject, kind: 'HEALTH_DATA' }, orderBy: [{ acceptedAt: 'desc' }, { action: 'desc' }], select: { action: true } });
    if (health?.action === 'WITHDRAWN') return false;
    const withdrawn = await tx.consentRecord.findFirst({
      where: { userId: subject, kind: { in: ['HEALTH_DATA', 'AI_READING'] }, action: 'WITHDRAWN', acceptedAt: { gte: since } },
      select: { id: true },
    });
    return !withdrawn;
  }

  /** Ends a reading that lost its consent: nothing it found is kept. The same state as "AI reading is off". */
  private async cancelForConsent(tx: Tx, readingId: string, recordId: string): Promise<void> {
    await tx.recordReading.update({ where: { id: readingId }, data: { status: 'failed', failureCode: 'AI_READING_OFF', completedAt: new Date() } });
    await syncRecord(tx, recordId);
    this.log(`reading ${readingId} cancelled: consent withdrawn`);
  }

  /** Checked right before each call to the provider. False: the reading has been cancelled (or is no longer running). */
  private async mayCallProvider(readingId: string, patientProfileId: string): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const reading = await tx.recordReading.findFirst({ where: { id: readingId, patientProfileId, supersededAt: null, status: 'reading' } });
      if (!reading) return false;
      if (await this.consentStillStands(tx, reading.requestedByUserId, patientProfileId, reading.createdAt)) return true;
      await this.cancelForConsent(tx, reading.id, reading.recordId);
      return false;
    });
  }

  async createReading(tx: Tx, input: NewReading): Promise<{ id: string; needsJob: boolean }> {
    const id = crypto.randomUUID();
    const { readingDeclined: declined, isRestricted } = await tx.healthRecord.findUniqueOrThrow({ where: { id: input.recordId }, select: { readingDeclined: true, isRestricted: true } });
    // CLR-08: a genetic report, or any record kept restricted, is never sent to the provider. With a type confirmed the
    // person types the details; with none, they choose the type themselves.
    const closed = isRestricted || (input.requestedType !== null && !typeDef(input.requestedType).contentRead);
    const manual = closed && input.requestedType !== null;
    // D7: with AI reading off, nothing is queued. The reading is made already failed (AI_READING_OFF), which is the state
    // the existing "Save Without Reading" path works from: the person types the details themselves.
    // A record the person asked not to be read is never queued either; it carries no failure code, so "Try Again"
    // (POST /records/:id/read) stays available.
    const off = !closed && !declined && !(await this.aiReadingOn(tx, input.userId, input.patientProfileId));
    const skip = !closed && (declined || off);
    const now = new Date();
    await tx.recordReading.create({
      data: {
        id,
        recordId: input.recordId,
        patientProfileId: input.patientProfileId,
        requestedByUserId: input.userId,
        status: closed ? 'read' : skip ? 'failed' : 'queued',
        requestedType: input.requestedType,
        suggestedType: input.carry?.suggestedType ?? (manual ? input.requestedType : null),
        typeUncertain: input.carry?.typeUncertain ?? false,
        extractedType: manual ? input.requestedType : null,
        ...(closed && !manual && input.carry?.mixedSegments ? { mixedSegments: input.carry.mixedSegments as Prisma.InputJsonValue } : {}),
        contentRead: false,
        providerName: this.providerName,
        failureCode: off ? 'AI_READING_OFF' : null,
        completedAt: closed || skip ? now : null,
      },
    });
    if (manual && input.requestedType) {
      await this.writeItems(tx, { id, recordId: input.recordId, patientProfileId: input.patientProfileId }, [emptyDetailsItem(input.requestedType)]);
      await tx.healthRecord.update({ where: { id: input.recordId }, data: { isRestricted: true } });
    } else if (!closed && !skip) {
      await recordAudit(tx, { userId: input.userId, kind: 'READING_QUEUED', resourceId: input.recordId });
    }
    return { id, needsJob: !closed && !skip };
  }

  /** Starts a created reading after its transaction committed. Never throws. */
  kick(readingId: string, patientProfileId: string): void {
    if (!this.autoStart) return;
    const task = this.runOne(readingId, patientProfileId)
      .catch(() => this.log('reading start failed'))
      .finally(() => this.inflight.delete(task));
    this.inflight.add(task);
  }

  /** Runs (or dispatches) one queued reading. */
  async runOne(readingId: string, patientProfileId: string): Promise<void> {
    await runAsPatient(patientProfileId, async () => {
      const claimed = await runTransaction(this.prisma, async (tx) => {
        const reading = await tx.recordReading.findFirst({ where: { id: readingId, patientProfileId, supersededAt: null, status: 'queued' } });
        if (!reading) return null;
        const record = await tx.healthRecord.findFirst({
          where: { id: reading.recordId, patientProfileId },
          include: { pages: { orderBy: { position: 'asc' }, include: { document: true } } },
        });
        if (!record) return null;
        // D7: a job queued before AI reading was switched off must not start. Checked here, in the same transaction that
        // claims it, so nothing is dispatched and no provider is called (retries and the stale sweep come through here too).
        if (!(await this.consentStillStands(tx, reading.requestedByUserId, patientProfileId, reading.createdAt))) {
          await this.cancelForConsent(tx, readingId, record.id);
          return null;
        }
        await tx.recordReading.update({
          where: { id: readingId },
          data: { status: 'reading', startedAt: new Date(), attempts: { increment: 1 }, providerName: this.providerName },
        });
        return { reading, record };
      });
      if (!claimed) return;
      const { reading, record } = claimed;

      const first = record.pages[0]?.document;
      const isPdf = first?.mimeType === 'application/pdf';
      const part = splitPartOf(record.pages);
      const pageCount = part ? part.to - part.from + 1 : isPdf ? (first?.pageCount ?? 1) : record.pages.length;
      const requestedType = isDocumentType(reading.requestedType) ? reading.requestedType : null;
      // A part of a split PDF is read from a file of its own pages: the upload, with the other parts, is never sent.
      const sources = async () =>
        part
          ? [{ mimeType: 'application/pdf' as const, storageKey: await ensurePartOriginal(this.storage, this.renderer, patientProfileId, part) }]
          : record.pages.map((p) => ({ storageKey: p.document.storageKey, mimeType: p.document.mimeType as 'image/jpeg' | 'image/png' | 'application/pdf' }));

      if (this.options.dispatcher) {
        try {
          const message: ReadingWorkMessage = { version: 2, readingId, patientProfileId, requestedType, pageCount, pages: await sources() };
          await this.options.dispatcher.dispatch(message);
        } catch {
          // Back to queued: the sweep sends it again.
          await this.setStatus(readingId, 'queued');
        }
        return;
      }

      // T01-21: consent is asked again right before each call to the provider (classify, then read).
      const cancelled = new Error('cancelled');
      const guard = async () => {
        if (!(await this.mayCallProvider(readingId, patientProfileId))) throw cancelled;
      };
      const inner = this.options.provider;
      const provider: ReadingProvider = {
        providerName: inner.providerName,
        classify: async (input) => {
          await guard();
          return inner.classify(input);
        },
        extract: async (input, type) => {
          await guard();
          return inner.extract(input, type);
        },
      };

      let result: ReadingResultMessage;
      try {
        const pages: ReadingInput['pages'] = [];
        for (const p of await sources()) pages.push({ mimeType: p.mimeType, data: await this.storage.getObjectBuffer(p.storageKey, patientProfileId) });
        const payload = await runReading(provider, { pages, pageCount }, requestedType);
        result = { version: 2, readingId, patientProfileId, outcome: 'SUCCEEDED', payload };
      } catch (err) {
        if (err === cancelled) return;
        result = { version: 2, readingId, patientProfileId, outcome: 'FAILED', failureCode: describeFailure(err) };
      }
      await this.applyResult(result);
    });
  }

  private async setStatus(readingId: string, status: 'queued' | 'reading'): Promise<void> {
    await runTransaction(this.prisma, (tx) => tx.recordReading.updateMany({ where: { id: readingId, supersededAt: null }, data: { status } }));
  }

  /**
   * Records a worker's (or the inline run's) outcome. Dropped when the reading is out of date or already
   * finished. The payload is checked and cleaned again here: the worker is not trusted to have done it.
   */
  async applyResult(message: ReadingResultMessage): Promise<boolean> {
    return runAsPatient(message.patientProfileId, async () => {
      try {
        return await runTransaction(this.prisma, async (tx) => {
          // Record first, then reading: the order a change of type takes them, so the two can't deadlock.
          await tx.$queryRaw`SELECT 1 FROM health_records WHERE id = (SELECT record_id FROM record_readings WHERE id = ${message.readingId}::uuid AND patient_profile_id = ${message.patientProfileId}::uuid) FOR UPDATE`;
          const reading = await tx.recordReading.findFirst({
            where: { id: message.readingId, patientProfileId: message.patientProfileId, supersededAt: null },
          });
          if (!reading || (reading.status !== 'reading' && reading.status !== 'queued')) return false;
          const record = await tx.healthRecord.findFirst({
            where: { id: reading.recordId, patientProfileId: message.patientProfileId },
            include: { pages: { orderBy: { position: 'asc' }, include: { document: true } } },
          });
          if (!record) return false;
          // T01-21: nothing the provider found is written once consent is withdrawn (worker and inline alike).
          if (!(await this.consentStillStands(tx, reading.requestedByUserId, record.patientProfileId, reading.createdAt))) {
            await this.cancelForConsent(tx, reading.id, record.id);
            return true;
          }
          const first = record.pages[0]?.document;
          const part = splitPartOf(record.pages);
          const pageCount = part ? part.to - part.from + 1 : first?.mimeType === 'application/pdf' ? (first.pageCount ?? 1) : record.pages.length;

          let output: ReadingOutput | null = null;
          let failure: FailureCode | null = null;
          if (message.outcome === 'FAILED') {
            failure = message.failureCode;
          } else {
            try {
              output = reparseReadingOutput(message.payload, pageCount);
              // The provider numbered the part's pages from 1; items keep the upload's page numbers, as `render` takes them.
              if (part) output.items = output.items.map((i) => (i.sourcePage === null ? i : { ...i, sourcePage: i.sourcePage + part.from - 1 }));
              // A reading made for a confirmed type must be for that type.
              if (reading.requestedType && output.extractedType !== reading.requestedType) failure = 'INVALID_OUTPUT';
            } catch {
              failure = 'INVALID_OUTPUT';
            }
          }

          if (failure || !output) {
            await tx.recordReading.update({ where: { id: reading.id }, data: { status: 'failed', failureCode: failure ?? 'INVALID_OUTPUT', completedAt: new Date() } });
            await recordAudit(tx, { userId: reading.requestedByUserId, kind: 'READING_FAILED', resourceId: record.id, patientProfileId: record.patientProfileId });
            await notifyReadingFailed(tx, { patientProfileId: record.patientProfileId, recordId: record.id, readingId: reading.id });
            return true;
          }

          const sections: Record<string, { found: string; decision: null }> = {};
          for (const [g, found] of Object.entries(output.sections)) sections[g] = { found, decision: null };
          const classified = reading.requestedType === null;
          await tx.recordReading.update({
            where: { id: reading.id },
            data: {
              status: 'read',
              failureCode: null,
              completedAt: new Date(),
              ...(classified ? { suggestedType: output.suggestedType, typeUncertain: output.typeUncertain } : {}),
              extractedType: output.extractedType,
              contentRead: output.contentRead,
              mixedSegments: output.segments ? (output.segments as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
              sections,
            },
          });
          await this.writeItems(tx, { id: reading.id, recordId: record.id, patientProfileId: record.patientProfileId }, output.items);
          // Genetic is private by default from the moment it is suggested (CLR-08).
          // So is a mixed file with a genetic part: kept as one record it is never read for content (split parts get their own).
          const suggested = [output.suggestedType, ...(output.segments ?? []).map((x) => x.type)];
          if (suggested.some((t) => t !== null && !typeDef(t).contentRead) && !record.isRestricted) {
            await tx.healthRecord.update({ where: { id: record.id }, data: { isRestricted: true } });
          }
          await recordAudit(tx, { userId: reading.requestedByUserId, kind: 'READ', resourceId: record.id, patientProfileId: record.patientProfileId });
          await syncRecord(tx, record.id);
          const needsCheck = await tx.recordReadingItem.count({ where: { readingId: reading.id, state: 'needs_check' } });
          await notifyReadingRead(tx, { patientProfileId: record.patientProfileId, recordId: record.id, readingId: reading.id, documentType: output.extractedType, needsCheck });
          return true;
        });
      } catch {
        this.log('reading result could not be recorded');
        return false;
      }
    });
  }

  /** Writes items and their fields for a reading. */
  async writeItems(
    tx: Tx,
    reading: { id: string; recordId: string; patientProfileId: string },
    items: ReadingOutput['items'],
    startPosition = 0,
  ): Promise<void> {
    const positions = new Map<string, number>();
    const itemRows: Prisma.RecordReadingItemCreateManyInput[] = [];
    const fieldRows: Prisma.RecordReadingFieldCreateManyInput[] = [];
    for (const item of items) {
      const position = positions.get(item.group) ?? startPosition;
      positions.set(item.group, position + 1);
      const itemId = crypto.randomUUID();
      itemRows.push({
        id: itemId,
        readingId: reading.id,
        recordId: reading.recordId,
        patientProfileId: reading.patientProfileId,
        groupKey: item.group,
        kind: item.kind,
        position,
        section: item.section,
        sourcePage: item.sourcePage,
        crop: item.crop ?? Prisma.DbNull,
        asWritten: item.asWritten,
        state: 'needs_check',
        origin: 'read',
      });
      item.fields.forEach((f, i) => {
        fieldRows.push({
          id: crypto.randomUUID(),
          itemId,
          recordId: reading.recordId,
          patientProfileId: reading.patientProfileId,
          key: f.key,
          position: i,
          asWritten: f.asWritten,
          readValue: f.readValue,
          source: 'read',
          unclear: f.unclear,
          history: [],
        });
      });
    }
    if (itemRows.length) await tx.recordReadingItem.createMany({ data: itemRows });
    if (fieldRows.length) await tx.recordReadingField.createMany({ data: fieldRows });
  }

  /**
   * Readings that never got an answer (worker gone, message lost): sent again up to MAX_ATTEMPTS times, then
   * failed. Runs as trusted system code across patients, never for a patient request.
   */
  async recoverStale(staleMs: number = STALE_MS): Promise<number> {
    return runAsSystem(async () => {
      const cutoff = new Date(Date.now() - staleMs);
      const stale = await this.prisma.recordReading.findMany({
        where: { supersededAt: null, status: { in: ['queued', 'reading'] }, updatedAt: { lt: cutoff } },
        select: { id: true, patientProfileId: true, attempts: true, recordId: true, requestedByUserId: true },
        take: 50,
      });
      let n = 0;
      for (const r of stale) {
        if (r.attempts >= MAX_ATTEMPTS) {
          await runAsPatient(r.patientProfileId, () =>
            runTransaction(this.prisma, async (tx) => {
              const changed = await tx.recordReading.updateMany({
                where: { id: r.id, supersededAt: null, status: { in: ['queued', 'reading'] } },
                data: { status: 'failed', failureCode: 'TIMEOUT', completedAt: new Date() },
              });
              if (changed.count === 1) {
                await recordAudit(tx, { userId: r.requestedByUserId, kind: 'READING_FAILED', resourceId: r.recordId, patientProfileId: r.patientProfileId });
                await notifyReadingFailed(tx, { patientProfileId: r.patientProfileId, recordId: r.recordId, readingId: r.id });
              }
            }),
          );
        } else {
          await runAsPatient(r.patientProfileId, async () => {
            await runTransaction(this.prisma, (tx) => tx.recordReading.updateMany({ where: { id: r.id, status: 'reading', supersededAt: null }, data: { status: 'queued' } }));
            await this.runOne(r.id, r.patientProfileId);
          });
        }
        n += 1;
      }
      return n;
    });
  }
}

/** The page range of a record that is one part of a split PDF; null for any other record. */
function splitPartOf(pages: ReadonlyArray<{ pdfPageFrom: number | null; pdfPageTo: number | null; document: { id: string; storageKey: string; mimeType: string } }>): { documentId: string; sourceKey: string; from: number; to: number } | null {
  const p = pages[0];
  if (!p || p.document.mimeType !== 'application/pdf' || !p.pdfPageFrom || !p.pdfPageTo) return null;
  return { documentId: p.document.id, sourceKey: p.document.storageKey, from: p.pdfPageFrom, to: p.pdfPageTo };
}

/**
 * Recomputes what the record itself carries from its current reading: the verification status (RX-VER-01) and
 * the document date, which comes only from a details card the person has checked (B3). Called after every
 * change that can move either.
 */
export async function syncRecord(tx: Tx, recordId: string): Promise<{ status: string; documentDate: string | null }> {
  const record = await tx.healthRecord.findUniqueOrThrow({ where: { id: recordId }, select: { documentType: true } });
  const type = typeOrNull(record.documentType);
  const reading = await tx.recordReading.findFirst({
    where: { recordId, supersededAt: null },
    include: { items: { include: { fields: true } } },
  });
  let status = 'unverified';
  let documentDate: string | null = null;
  if (type && reading && reading.extractedType === type) {
    const like = itemsAsLike((reading as ReadingRow).items);
    status = computeVerification(type, like, sectionsOf(reading)).status;
    documentDate = documentDateOf(type, like, true);
  }
  await tx.healthRecord.update({
    where: { id: recordId },
    // A fully checked record needs no "finish checking" reminder (Phase 8 D13).
    data: { verificationStatus: status, documentDate: documentDate ? new Date(`${documentDate}T00:00:00.000Z`) : null, ...(status === 'verified' ? { checkReminderAt: null } : {}) },
  });
  return { status, documentDate };
}
