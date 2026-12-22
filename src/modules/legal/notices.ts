import crypto from 'node:crypto';

/**
 * EG-04: the server's own list of notice and consent versions. A consent receipt is only worth something if it
 * binds to a text, so the server (not the phone) says which versions exist. An unknown version is refused (400
 * `UNKNOWN_NOTICE_VERSION`) and every receipt stores the text hash and language of the version it accepted.
 *
 * `textSha256` is the SHA-256 of the canonical text of that version. Until counsel signs off the final wording
 * the hash is taken over a fixed registry label (`registryLabel`), so a receipt already names a stable entry.
 * When the final text is approved, add a NEW entry (new version, real hash) and keep the old one: old receipts
 * must keep resolving. Never edit the hash of a version that people have already accepted.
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
}

const registryLabel = (kind: NoticeKind, version: string, language: string): string => `ayoreni-notice:${kind}:${version}:${language}`;
const sha256 = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function entry(kind: NoticeKind, version: string, effectiveFrom: string, current = true, language = 'en'): NoticeVersion {
  return { kind, version, language, textSha256: sha256(registryLabel(kind, version, language)), effectiveFrom, current };
}

export const AI_READING_CONSENT_VERSION = 'ai-reading-1';

export const NOTICE_VERSIONS: readonly NoticeVersion[] = [
  entry('TERMS', '2026-11-terms-privacy-v1', '2026-11-01'),
  entry('HEALTH_DATA', '2026-11-health-data-v1', '2026-11-01'),
  entry('AI_READING', AI_READING_CONSENT_VERSION, '2026-11-01'),
  // T2-04: the notice a person sees when they allow a family member or guardian to manage their profile (family consent receipts).
  entry('FAMILY_ACCESS', '2026-12-family-v1', '2026-12-01'),
];

export function findNotice(kind: NoticeKind, version: string): NoticeVersion | null {
  return NOTICE_VERSIONS.find((n) => n.kind === kind && n.version === version) ?? null;
}

export function isKnownNotice(kind: NoticeKind, version: string): boolean {
  return findNotice(kind, version) !== null;
}

/** The public list served by `GET /legal/notices`. */
export function publicNotices(): Array<Pick<NoticeVersion, 'kind' | 'version' | 'language' | 'textSha256' | 'effectiveFrom' | 'current'>> {
  return NOTICE_VERSIONS.map((n) => ({ ...n }));
}
