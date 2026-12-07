import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

/**
 * Indian mobile numbers only, at launch (S01): 10 digits starting 6-9. A pasted +91, 91 or leading
 * 0 and any spaces, dashes or brackets are removed. Returns E.164 (+91XXXXXXXXXX) or null.
 */
export function normalizeIndianMobile(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 32) return null;
  let digits = input.replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) {
    if (!digits.startsWith('+91')) return null;
    digits = digits.slice(3);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return `+91${digits}`;
}

export interface ParsedPhone {
  /** E.164, for example +919876543210. */
  e164: string;
  /** ISO 3166-1 alpha-2, for example IN. */
  country: string;
}

/** `null` when the input is not a valid mobile number; `UNSUPPORTED_COUNTRY` when it is valid but outside the allow-list. */
export type PhoneParseResult = { ok: true; phone: ParsedPhone } | { ok: false; error: 'INVALID_PHONE' | 'UNSUPPORTED_COUNTRY' };

/**
 * Parses a number typed or pasted in S01 (v1.2) with libphonenumber-js. A number that starts with "+" is
 * read as international (E.164, any country); anything else is read as an Indian number, so the earlier
 * contract (10 digits, a pasted 91 or a leading 0) keeps working. The result must be a valid mobile
 * number in a country on the allow-list. Nothing here logs or throws on bad input.
 */
export function parsePhone(input: unknown, allowedCountries: readonly string[]): PhoneParseResult {
  const parsed = parseAnyPhone(input);
  if (!parsed.ok) return parsed;
  if (!allowedCountries.includes(parsed.phone.country)) return { ok: false, error: 'UNSUPPORTED_COUNTRY' };
  return parsed;
}

/** As parsePhone, but any country: for finding an account by the number it already has (recovery). */
export function parseAnyPhone(input: unknown): { ok: true; phone: ParsedPhone } | { ok: false; error: 'INVALID_PHONE' } {
  if (typeof input !== 'string' || input.length === 0 || input.length > 32) return { ok: false, error: 'INVALID_PHONE' };
  const text = input.trim();
  // Only digits and the usual separators; anything else (letters, extensions) is not a number we accept.
  if (!/^\+?[\d\s\-().]+$/.test(text)) return { ok: false, error: 'INVALID_PHONE' };

  let parsed;
  try {
    if (text.startsWith('+')) {
      parsed = parsePhoneNumberFromString(text);
    } else {
      // Indian numbers without "+": 10 digits, 91 + 10 digits, or 0 + 10 digits.
      const digits = text.replace(/\D/g, '');
      const national = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
      parsed = parsePhoneNumberFromString(national, 'IN');
    }
  } catch {
    return { ok: false, error: 'INVALID_PHONE' };
  }
  if (!parsed || !parsed.isValid()) return { ok: false, error: 'INVALID_PHONE' };
  const type = parsed.getType();
  if (type !== undefined && type !== 'MOBILE' && type !== 'FIXED_LINE_OR_MOBILE') return { ok: false, error: 'INVALID_PHONE' };
  const country = parsed.country;
  if (!country) return { ok: false, error: 'INVALID_PHONE' };
  return { ok: true, phone: { e164: parsed.number, country } };
}

/** The country of a stored E.164 number, or undefined. */
export function countryOf(e164: string): string | undefined {
  try {
    return parsePhoneNumberFromString(e164)?.country;
  } catch {
    return undefined;
  }
}

/** Reads a comma-separated list of ISO country codes (config) into upper-case codes. */
export function parseCountryList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
}
