/**
 * Store review sign-in: one phone number that accepts one fixed code, only until a date.
 *
 * On only when REVIEWER_NUMBER, REVIEWER_CODE_HASH and REVIEWER_ACCESS_UNTIL are all set and the date is ahead (at most
 * 30 days). Otherwise the number is an ordinary number. The code is never configured, only its keyed hash. The account is
 * an ordinary one made by that sign-in: it can't be an account that existed before, takes part in no family link, and each
 * sign-in is audited (ids only).
 */
export const REVIEWER_ACCOUNT_CREATED = 'REVIEWER_ACCOUNT_CREATED';
export const REVIEWER_MAX_DAYS = 30;

const MAX_AHEAD_MS = REVIEWER_MAX_DAYS * 24 * 60 * 60 * 1000;
const E164 = /^\+[1-9]\d{7,14}$/;
const HASH = /^[0-9a-f]{64}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
/** Names someone might give the code itself. Any of them set is refused at startup. */
const PLAINTEXT_VARIABLES = ['REVIEWER_CODE', 'REVIEWER_OTP', 'REVIEWER_FIXED_CODE'];

export interface ReviewerAccess {
  number: string;
  codeHash: string;
  until: Date;
}

export interface ReviewerVariables {
  REVIEWER_NUMBER?: string;
  REVIEWER_CODE_HASH?: string;
  REVIEWER_ACCESS_UNTIL?: string;
}

/** Blank, or an infrastructure placeholder, counts as not set. */
const set = (v: string | undefined): string | null => {
  const t = v?.trim();
  return t && !t.includes('REPLACE_ME') ? t : null;
};

function until(value: string): Date | null {
  const t = ISO_DATETIME.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? null : new Date(t);
}

export function reviewerAccess(config: ReviewerVariables): ReviewerAccess | null {
  const number = set(config.REVIEWER_NUMBER);
  const codeHash = set(config.REVIEWER_CODE_HASH);
  const end = set(config.REVIEWER_ACCESS_UNTIL);
  const date = end ? until(end) : null;
  if (!number || !codeHash || !date || !E164.test(number) || !HASH.test(codeHash)) return null;
  return { number, codeHash, until: date };
}

/** Open before the date, and never more than 30 days ahead of now. */
export function reviewerWindowOpen(access: ReviewerAccess, now: Date): boolean {
  const left = access.until.getTime() - now.getTime();
  return left > 0 && left <= MAX_AHEAD_MS;
}

/** For validateProductionConfig: variable names only, never values. */
export function reviewerViolations(
  config: ReviewerVariables & { OTP_HMAC_SECRET?: string },
  processEnv: Record<string, string | undefined>,
  now: Date = new Date(),
): string[] {
  const out: string[] = [];
  for (const name of PLAINTEXT_VARIABLES) {
    if (processEnv[name]?.trim()) out.push(`${name} must not be set. Only REVIEWER_CODE_HASH is accepted, never the code.`);
  }
  const number = set(config.REVIEWER_NUMBER);
  const codeHash = set(config.REVIEWER_CODE_HASH);
  const end = set(config.REVIEWER_ACCESS_UNTIL);
  if (number && !E164.test(number)) out.push('REVIEWER_NUMBER must be an E.164 number.');
  if (codeHash && !HASH.test(codeHash)) out.push('REVIEWER_CODE_HASH must be the 64-character output of "npm run reviewer:hash", never the code.');
  if (end) {
    const date = until(end);
    if (!date) out.push('REVIEWER_ACCESS_UNTIL must be an ISO datetime with a time zone, like 2027-01-20T23:59:00+05:30.');
    else if (date.getTime() - now.getTime() > MAX_AHEAD_MS) out.push(`REVIEWER_ACCESS_UNTIL must be at most ${REVIEWER_MAX_DAYS} days ahead.`);
  }
  if (number && codeHash && end) {
    const secret = config.OTP_HMAC_SECRET;
    if (!secret || secret.length < 32 || secret.includes('dev-insecure')) out.push('OTP_HMAC_SECRET must be at least 32 random characters when reviewer sign-in is configured.');
  }
  return out;
}
