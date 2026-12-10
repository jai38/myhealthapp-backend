import type { DocumentType } from './document-types.js';

/**
 * The model-facing side of reading (Plan v2 Phase 5). A provider only turns pages into the model's raw JSON;
 * `reading-output.ts` checks and cleans everything it says. Tests use a fake provider and never call a model.
 */

export interface ReadingPage {
  mimeType: string;
  data: Buffer;
}

export interface ReadingInput {
  /** The record's pages, in order: one PDF, or 1 to 10 images. */
  pages: ReadingPage[];
  /** Pages in the record (images, or the PDF's pages) that the reading covers, 1-based. */
  pageCount: number;
  /** A split record covers part of a PDF: only these pages are to be read. */
  pageRange?: { from: number; to: number };
}

export interface ReadingProvider {
  readonly providerName: string;
  /** Raw JSON: { type, segments? }. */
  classify(input: ReadingInput): Promise<unknown>;
  /** Raw JSON: { sections, items }. */
  extract(input: ReadingInput, type: DocumentType): Promise<unknown>;
}

/**
 * Stand-in used by the API when reading runs in the separate worker. It only supplies the provider name
 * recorded on the reading; the API process never calls a model itself.
 */
export class QueuedReadingProvider implements ReadingProvider {
  constructor(readonly providerName: string) {}
  async classify(): Promise<unknown> {
    throw new Error('Reading runs in the worker; the API process does not call the provider');
  }
  async extract(): Promise<unknown> {
    throw new Error('Reading runs in the worker; the API process does not call the provider');
  }
}
