/** Guards for the sign-in load check: dev only, test numbers only. */

/** The reserved dev test block, +91 99999 00001 to 00006 (the dev OTP_TEST_NUMBERS). */
export const TEST_NUMBERS = [
  '+919999900001',
  '+919999900002',
  '+919999900003',
  '+919999900004',
  '+919999900005',
  '+919999900006',
] as const;

/**
 * Numbers testers rely on (Asha and Nila). Bursts and floods lock a number for up to 24 hours, so these
 * are used only when the caller says so explicitly.
 */
export const TESTER_NUMBERS: readonly string[] = ['+919999900001', '+919999900002'];

/** Numbers used by default for every phase that can lock a number. */
export const DEFAULT_LOAD_NUMBERS: readonly string[] = ['+919999900003', '+919999900006'];

export class GuardError extends Error {}

export function assertTestNumber(phone: string): void {
  if (!(TEST_NUMBERS as readonly string[]).includes(phone)) {
    throw new GuardError(`Refusing ${phone}: only the dev test numbers +91 99999 00001 to 00006 are allowed`);
  }
}

export function resolveNumbers(requested: readonly string[] | undefined, allowTesterNumbers: boolean): string[] {
  const numbers = requested && requested.length > 0 ? [...requested] : [...DEFAULT_LOAD_NUMBERS];
  for (const n of numbers) {
    assertTestNumber(n);
    if (TESTER_NUMBERS.includes(n) && !allowTesterNumbers) {
      throw new GuardError(`Refusing ${n}: it is a tester account (Asha or Nila). Pass --allow-tester-numbers to include it.`);
    }
  }
  return numbers;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Reads /healthz and throws unless the target says `deployment: dev`. */
export async function assertDevTarget(baseUrl: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<void> {
  let body: unknown;
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new GuardError(`/healthz answered ${res.status}`);
    body = await res.json();
  } catch (err) {
    if (err instanceof GuardError) throw err;
    throw new GuardError(`Could not read /healthz: ${(err as Error).message}`);
  }
  const deployment = (body as { deployment?: unknown } | null)?.deployment;
  if (deployment !== 'dev') {
    throw new GuardError(`Refusing to run: /healthz reports deployment ${JSON.stringify(deployment ?? null)}, not "dev"`);
  }
}
