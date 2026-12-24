import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { StorageProvider } from '../storage/storage-provider.js';
import { RenderUnavailableError, type PdfPageRenderer } from './page-render.js';

/**
 * The original of one part of a split PDF: a PDF holding only that part's pages. The upload stays whole in storage, and
 * its signed link is never given for a part, because it would carry the other parts' pages (a genetic report among them).
 *
 * The pages are drawn as pictures and put into a new file. Copying PDF page objects instead can carry shared resources
 * and link targets of the other pages along with them, so nothing of the source file's structure is reused.
 */

const PART_LONG_SIDE_PX = 2000;
/** The longer side of a page in PDF points (A4). */
const PAGE_LONG_SIDE_PT = 842;
const MAX_PART_BYTES = 15 * 1024 * 1024;

export async function buildPartOriginal(renderer: PdfPageRenderer, pdf: Buffer, from: number, to: number): Promise<Buffer> {
  const out = await PDFDocument.create();
  for (let page = from; page <= to; page++) {
    const image = await renderer.render(pdf, page, { format: 'jpeg', longSide: PART_LONG_SIDE_PX });
    const embedded = image[0] === 0xff ? await out.embedJpg(image) : await out.embedPng(image);
    const scale = PAGE_LONG_SIDE_PT / Math.max(embedded.width, embedded.height);
    const size: [number, number] = [embedded.width * scale, embedded.height * scale];
    out.addPage(size).drawImage(embedded, { x: 0, y: 0, width: size[0], height: size[1] });
  }
  const bytes = Buffer.from(await out.save());
  if (bytes.length > MAX_PART_BYTES) throw new RenderUnavailableError('The part is too large to prepare');
  return bytes;
}

/**
 * The stored key of a part's own file, making it first if needed. It is what the person is given as the part's original
 * and what the reading provider is sent: neither ever gets the whole upload of a split PDF (CLR-08).
 */
export async function ensurePartOriginal(
  storage: StorageProvider,
  renderer: PdfPageRenderer,
  patientProfileId: string,
  part: { documentId: string; sourceKey: string; from: number; to: number },
): Promise<string> {
  const key = partStorageKey(patientProfileId, part.documentId, part.from, part.to);
  if (!(await storage.checkObjectExists(key, patientProfileId)).exists) {
    const whole = await storage.getObjectBuffer(part.sourceKey, patientProfileId);
    await storage.putObject(key, patientProfileId, await buildPartOriginal(renderer, whole, part.from, part.to), 'application/pdf');
  }
  return key;
}

/** documents/<patientProfileId>/<uuid>, the uuid derived from the upload and the page range, like the page pictures. */
export function partStorageKey(patientProfileId: string, documentId: string, from: number, to: number): string {
  const h = crypto.createHash('sha256').update(`part-v1|${documentId}|${from}|${to}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `documents/${patientProfileId}/${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
