import type { DocumentType } from './document-types.js';
import { typeDef } from './document-types.js';
import {
  emptyDetailsItem,
  normalizeClassification,
  normalizeExtraction,
  readNothing,
  type ReadingOutput,
} from './reading-output.js';
import type { ReadingInput, ReadingProvider } from './provider.js';

/** Mapped to the UNREADABLE_FILE failure code by describeFailure. */
export const UNREADABLE_PAGES = 'Nothing could be read from the pages';

/**
 * One reading, start to finish (D2): classify, then read the content for the type. The same function runs
 * inline in the API (dev) and in the worker (prod), so both paths behave alike.
 *
 *   - `requestedType` set: the person already confirmed it. No classification; read for that type.
 *   - not set: classify. "Can't tell" and mixed files stop there (nothing is read until a type is confirmed or
 *     the file is split). A genetic report stops there too: classified only (CLR-08, D5).
 */
export async function runReading(
  provider: ReadingProvider,
  input: ReadingInput,
  requestedType: DocumentType | null,
): Promise<ReadingOutput> {
  let type = requestedType;
  let uncertain = false;

  if (!type) {
    const answer = await provider.classify(input);
    if ((answer as { type?: unknown } | null)?.type === 'unreadable') throw new Error(UNREADABLE_PAGES);
    const cls = normalizeClassification(answer, input.pageCount);
    if (cls.segments) {
      return { suggestedType: null, typeUncertain: false, segments: cls.segments, extractedType: null, contentRead: false, sections: {}, items: [] };
    }
    if (!cls.suggestedType) {
      return { suggestedType: null, typeUncertain: true, segments: null, extractedType: null, contentRead: false, sections: {}, items: [] };
    }
    type = cls.suggestedType;
    uncertain = cls.typeUncertain;
  }

  if (!typeDef(type).contentRead) {
    // Genetic: the pages are never sent for content reading. An empty details card is there for the person to fill.
    return {
      suggestedType: type, typeUncertain: uncertain, segments: null, extractedType: type, contentRead: false,
      sections: {}, items: [emptyDetailsItem(type)],
    };
  }

  const raw = await provider.extract(input, type);
  const { sections, items } = normalizeExtraction(type, raw, input.pageCount);
  // Blank or broken pages fail the reading (UNREADABLE_FILE), so nobody is offered "no medicines" for them.
  if (readNothing(raw, items)) throw new Error(UNREADABLE_PAGES);
  return { suggestedType: type, typeUncertain: uncertain, segments: null, extractedType: type, contentRead: true, sections, items };
}
