import type { Prisma } from '@prisma/client';
import { GROUP_OF, type ItemType } from './items.js';

type Tx = Pick<Prisma.TransactionClient, 'notification'>;

export interface NewItem {
  patientProfileId: string;
  type: ItemType;
  /** One item per event: a second call with the same key changes nothing. */
  dedupeKey: string;
  params?: Prisma.InputJsonObject;
  recordId?: string | null;
  courseId?: string | null;
  deviceId?: string | null;
}

/**
 * Creates one feed item inside the caller's transaction (and so in the caller's patient scope). Safe to repeat.
 * Never writes anything but a notification row: no intake entry, no course, no reminder (rules 14 and 15).
 */
export async function createItem(tx: Tx, item: NewItem): Promise<void> {
  await tx.notification.createMany({
    data: [
      {
        patientProfileId: item.patientProfileId,
        type: item.type,
        groupKind: GROUP_OF[item.type],
        params: item.params ?? {},
        recordId: item.recordId ?? null,
        courseId: item.courseId ?? null,
        deviceId: item.deviceId ?? null,
        dedupeKey: item.dedupeKey,
      },
    ],
    skipDuplicates: true,
  });
}

/** A reading finished (D10). Items to check make an Attention item; nothing to check is an Updates item. */
export async function notifyReadingRead(
  tx: Prisma.TransactionClient,
  r: { patientProfileId: string; recordId: string; readingId: string; documentType: string | null; needsCheck: number },
): Promise<void> {
  // A record that read again no longer needs its earlier "couldn't read" item.
  await tx.notification.updateMany({
    where: { patientProfileId: r.patientProfileId, recordId: r.recordId, type: 'reading_failed', doneAt: null },
    data: { doneAt: new Date(), doneReason: 'read_again' },
  });
  // T1-25: one "ready" item per record. A newer reading replaces the earlier one's item.
  await tx.notification.updateMany({
    where: { patientProfileId: r.patientProfileId, recordId: r.recordId, type: { in: ['record_ready', 'reading_nothing_to_check'] }, dedupeKey: { not: `reading_read:${r.readingId}` }, doneAt: null },
    data: { doneAt: new Date(), doneReason: 'read_again' },
  });
  await createItem(tx, {
    patientProfileId: r.patientProfileId,
    type: r.needsCheck > 0 ? 'record_ready' : 'reading_nothing_to_check',
    dedupeKey: `reading_read:${r.readingId}`,
    recordId: r.recordId,
    params: { readingId: r.readingId, count: r.needsCheck, ...(r.documentType ? { documentType: r.documentType } : {}) },
  });
}

/** A reading failed (D10). Names the upload by its date and page count only, never its content. */
export async function notifyReadingFailed(
  tx: Prisma.TransactionClient,
  r: { patientProfileId: string; recordId: string; readingId: string },
): Promise<void> {
  const record = await tx.healthRecord.findFirst({
    where: { id: r.recordId, patientProfileId: r.patientProfileId },
    include: { pages: { orderBy: { position: 'asc' }, include: { document: { select: { mimeType: true, pageCount: true } } } } },
  });
  if (!record) return;
  const first = record.pages[0]?.document;
  const isPdf = first?.mimeType === 'application/pdf';
  const pageCount = isPdf ? (first?.pageCount ?? 1) : record.pages.length;
  await createItem(tx, {
    patientProfileId: r.patientProfileId,
    type: 'reading_failed',
    dedupeKey: `reading_failed:${r.readingId}`,
    recordId: r.recordId,
    params: { readingId: r.readingId, fileType: isPdf ? 'PDF' : 'IMAGES', pageCount, uploadedAt: record.createdAt.toISOString() },
  });
}
