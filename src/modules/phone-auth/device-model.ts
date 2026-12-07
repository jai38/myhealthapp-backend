import { PHONE_AUTH_LIMITS as L } from './limits.js';

/**
 * The phone's model name for the devices list ("Pixel 7"). It is a label only, so it is cleaned rather than
 * refused: control, format and line-separator characters are removed, spaces are tidied, and the rest is cut
 * to 64 characters (whole characters, never half of an emoji). Nothing usable left gives null.
 */
export function cleanDeviceModel(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = Array.from(cleaned).slice(0, L.maxDeviceModelLength).join('').trim();
  return cut.length > 0 ? cut : null;
}
