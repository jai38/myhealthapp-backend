/**
 * Dev-only block of fictional sign-in numbers, set as OTP_TEST_NUMBER_RANGE="<from>-<to>" in E.164, for example
 * "+919999900000-+919999909999". Both ends must sit in the block set aside for dev test numbers, +91 99999 0xxxx (not reserved by the numbering plan; synthetic accounts on dev only).
 * validateProductionConfig refuses the setting anywhere except the dev deployment on dev data.
 */
export const RESERVED_TEST_NUMBER = /^\+91999990\d{4}$/;

export interface TestNumberRange {
  from: string;
  to: string;
}

/** Returns the range, or null when the text is empty or not a valid range inside the reserved block. */
export function parseTestNumberRange(text: string | undefined): TestNumberRange | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  const parts = t.split('-').map((p) => p.trim());
  if (parts.length !== 2) return null;
  const [from, to] = parts as [string, string];
  if (!RESERVED_TEST_NUMBER.test(from) || !RESERVED_TEST_NUMBER.test(to) || from > to) return null;
  return { from, to };
}

/** All reserved numbers have the same length, so a string compare is a numeric compare. */
export function inTestNumberRange(range: TestNumberRange | null | undefined, phoneE164: string): boolean {
  return Boolean(range) && RESERVED_TEST_NUMBER.test(phoneE164) && phoneE164 >= range!.from && phoneE164 <= range!.to;
}
