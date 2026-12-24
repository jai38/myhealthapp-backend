import crypto from 'node:crypto';
import { NOTICE_TEXTS } from './notice-texts.js';

/**
 * EG-04: the server's own list of notice and consent versions. A consent receipt is only worth something if it
 * binds to a text, so the server (not the phone) says which versions exist. An unknown version is refused (400
 * `UNKNOWN_NOTICE_VERSION`) and every receipt stores the text hash and language of the version it accepted.
 *
 * `textSha256` is the SHA-256 of the exact wording of that version, kept in notice-texts.ts (which defines the
 * canonical form). The wording is still a draft until counsel signs it off: the final text is a NEW entry (new
 * version) and the old one stays, so old receipts keep resolving. Never edit the text of a version that people
 * have already accepted.
 *
 * Receipts written before the content hashes hold the SHA-256 of the label `ayoreni-notice:<kind>:<version>:<language>`
 * instead. Those rows are left as they are.
 */
export type NoticeKind = 'TERMS' | 'HEALTH_DATA' | 'AI_READING' | 'FAMILY_ACCESS';

export interface NoticeVersion {
  kind: NoticeKind;
  version: string;
  /** BCP 47 language of the text the person saw. */
  language: string;
  textSha256: string;
  /** ISO date the version became the current one. */
  effectiveFrom: string;
  /** Whether this is the version the app should show now (one per kind and language). */
  current: boolean;
  /** This health-data text also covers reading documents with AI: agreeing to it switches AI reading on. Not served. */
  coversAiReading?: true;
}

/** The exact text of a notice version, in its canonical form. Throws for a version listed without its text. */
export function noticeText(kind: NoticeKind, version: string): string {
  const lines = NOTICE_TEXTS[`${kind}:${version}`];
  if (!lines) throw new Error(`No text for notice ${kind}:${version}`);
  return lines.join('\n');
}

const sha256 = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function entry(kind: NoticeKind, version: string, effectiveFrom: string, current = true, language = 'en'): NoticeVersion {
  return { kind, version, language, textSha256: sha256(noticeText(kind, version)), effectiveFrom, current };
}

export const AI_READING_CONSENT_VERSION = 'ai-reading-1';

/** The health-data notice that includes AI reading: one consent at sign-up, no separate AI box. */
export const HEALTH_DATA_CONSENT_VERSION = '2026-12-health-data-v2';

export const NOTICE_VERSIONS: readonly NoticeVersion[] = [
  entry('TERMS', '2026-11-terms-privacy-v1', '2026-11-01'),
  // Kept so older receipts resolve and older app builds still work. It did not cover AI reading.
  entry('HEALTH_DATA', '2026-11-health-data-v1', '2026-11-01', false),
  // v2 covers processing health information, including AI reading of the documents a person adds: the pages are sent
  // to Google's Gemini (outside India today; Vertex AI in Mumbai is planned), and what it finds is a draft until the
  // person confirms it. It can be withdrawn on its own in Settings.
  // TO CONFIRM before the final text: the provider's current terms on retention and model training. Make no claim
  // about either until then.
  { ...entry('HEALTH_DATA', HEALTH_DATA_CONSENT_VERSION, '2026-12-23'), coversAiReading: true },
  entry('AI_READING', AI_READING_CONSENT_VERSION, '2026-11-01'),
  // T2-04: the notice a person sees when they allow a family member or guardian to manage their profile (family consent receipts).
  entry('FAMILY_ACCESS', '2026-12-family-v1', '2026-12-01'),
];

export function findNotice(kind: NoticeKind, version: string): NoticeVersion | null {
  return NOTICE_VERSIONS.find((n) => n.kind === kind && n.version === version) ?? null;
}

export function coversAiReading(healthDataVersion: string): boolean {
  return findNotice('HEALTH_DATA', healthDataVersion)?.coversAiReading === true;
}

/**
 * The notice a consent row is a receipt for. An AI_READING row written together with a health-data grant carries that
 * notice's version, so it binds to the same text the person agreed to.
 */
export function receiptNotice(kind: NoticeKind, version: string): NoticeVersion | null {
  return findNotice(kind, version) ?? (kind === 'AI_READING' && coversAiReading(version) ? findNotice('HEALTH_DATA', version) : null);
}

export function isKnownNotice(kind: NoticeKind, version: string): boolean {
  return findNotice(kind, version) !== null;
}

/** The public list served by `GET /legal/notices`. */
export function publicNotices(): Array<Pick<NoticeVersion, 'kind' | 'version' | 'language' | 'textSha256' | 'effectiveFrom' | 'current'>> {
  return NOTICE_VERSIONS.map(({ coversAiReading: _internal, ...n }) => n);
}
