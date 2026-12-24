import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * A PDF page as a PNG, so the phone can draw a page and a crop box (D11) without a PDF library of its own.
 *
 * The renderer is `pdftoppm` from poppler-utils (the API image installs it). It runs without a shell, with a
 * time limit, a bounded output size and a capped pixel size, on a private temporary folder that is removed
 * afterwards. If it is missing or fails, the route answers 503 and nothing else changes (fail closed).
 */

export const RENDER_LONG_SIDE_PX = 1400;
const RENDER_TIMEOUT_MS = 20_000;
const MAX_PNG_BYTES = 12 * 1024 * 1024;
const MAX_CONCURRENT = 2;

export interface PdfPageRenderer {
  /** `page` is 1-based and already checked against the file's page count. Returns PNG bytes. */
  render(pdf: Buffer, page: number, options?: RenderOptions): Promise<Buffer>;
}

export interface RenderOptions {
  format?: 'png' | 'jpeg';
  /** The longer side of the picture in pixels. */
  longSide?: number;
}

export class RenderUnavailableError extends Error {}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

class Gate {
  private active = 0;
  private waiting: Array<() => void> = [];
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_CONCURRENT) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

export class PopplerPageRenderer implements PdfPageRenderer {
  private readonly gate = new Gate();

  constructor(private readonly binary: string = process.env.PDFTOPPM_PATH || 'pdftoppm') {}

  render(pdf: Buffer, page: number, options: RenderOptions = {}): Promise<Buffer> {
    const jpeg = options.format === 'jpeg';
    const magic = jpeg ? JPEG_MAGIC : PNG_MAGIC;
    return this.gate.run(async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ayoreni-render-'));
      try {
        const input = path.join(dir, 'in.pdf');
        await fs.writeFile(input, pdf, { mode: 0o600 });
        await new Promise<void>((resolve, reject) => {
          execFile(
            this.binary,
            [jpeg ? '-jpeg' : '-png', '-singlefile', '-f', String(page), '-l', String(page), '-scale-to', String(options.longSide ?? RENDER_LONG_SIDE_PX), input, path.join(dir, 'out')],
            { timeout: RENDER_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
            (err) => (err ? reject(new RenderUnavailableError('PDF page could not be rendered')) : resolve()),
          );
        });
        const image = await fs.readFile(path.join(dir, jpeg ? 'out.jpg' : 'out.png'));
        if (image.length === 0 || image.length > MAX_PNG_BYTES || !image.subarray(0, magic.length).equals(magic)) {
          throw new RenderUnavailableError('PDF page could not be rendered');
        }
        return image;
      } catch (err) {
        throw err instanceof RenderUnavailableError ? err : new RenderUnavailableError('PDF page could not be rendered');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  }
}

/**
 * The cached image of one page of one uploaded file. Same key format as every stored object,
 * documents/<patientProfileId>/<uuid>: the uuid is derived from the upload and the page (never random, never
 * the file name), so a second request finds the image without a lookup table.
 */
export function renderStorageKey(patientProfileId: string, documentId: string, page: number): string {
  const h = crypto.createHash('sha256').update(`render-v1|${documentId}|${page}|${RENDER_LONG_SIDE_PX}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50; // version 5 style
  h[8] = (h[8]! & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return `documents/${patientProfileId}/${uuid}`;
}
