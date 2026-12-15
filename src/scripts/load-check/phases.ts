import crypto from 'node:crypto';
import type { Client } from './client.js';
import { runAtRate } from './rate.js';
import { summarize, type Sample, type Summary } from './stats.js';

export interface PhaseContext {
  client: Client;
  /** Test numbers this run may use (already checked by the guards). */
  numbers: string[];
  /** The dev fixed code, kept only in memory. */
  fixedCode: string;
  log: (msg: string) => void;
}

export interface PhaseResult extends Summary {
  phase: string;
  note?: string;
  skipped?: string;
  achievedRps?: number;
  droppedByClient?: number;
}

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
/** The 30 s resend gap per number, plus a second. */
export const RESEND_GAP_MS = 31_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function wrongCode(fixed: string): string {
  let c: string;
  do c = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  while (c === fixed);
  return c;
}

const RECOVERY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function randomRecoveryCode(): string {
  const chars = Array.from({ length: 16 }, () => RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)]!);
  return chars.join('').replace(/(.{4})(?=.)/g, '$1-');
}

const idOf = (body: unknown): string | undefined => (body as { data?: { requestId?: string } } | null)?.data?.requestId;

/**
 * Recovery-code guessing against /auth/second-factor. No seeded account has a recovery code, so this makes one:
 * sign in on one install id, make a recovery code, sign in on a second install id (a new phone) to get a
 * second-factor challenge, then guess wrong codes until the challenge locks. The real code is never printed or kept.
 */
export async function secondFactorPhase(ctx: PhaseContext): Promise<PhaseResult> {
  const phase = 'recovery_code_guessing';
  const phone = ctx.numbers[0]!;
  const samples: Sample[] = [];
  const track = <T extends Sample>(r: T): T => {
    samples.push({ status: r.status, ms: r.ms, ...(r.label ? { label: r.label } : {}) });
    return r;
  };

  const signIn = async (installId: string) => {
    const req = track(await ctx.client.requestCode(phone, installId));
    const requestId = idOf(req.body);
    if (req.status !== 200 || !requestId) return { req, res: undefined };
    return { req, res: track(await ctx.client.verify(requestId, ctx.fixedCode, installId)) };
  };
  const data = (b: unknown) => (b as { data?: { status?: string; accessToken?: string; secondFactorToken?: string } } | null)?.data;

  const first = await signIn(crypto.randomUUID() as string);
  if (!first.res) return { phase, skipped: `first code request answered ${first.req.status} ${first.req.label ?? ''}`.trim(), ...summarize(samples) };
  let challenge = data(first.res.body)?.status === 'SECOND_FACTOR_REQUIRED' ? data(first.res.body)?.secondFactorToken : undefined;

  if (!challenge) {
    const token = data(first.res.body)?.accessToken;
    if (!token) return { phase, skipped: `sign-in did not give a session (status ${data(first.res.body)?.status ?? first.res.status})`, ...summarize(samples) };
    const made = track(await ctx.client.createRecoveryCode(token));
    if (made.status !== 201) return { phase, skipped: `making a recovery code answered ${made.status}`, ...summarize(samples) };
    ctx.log('recovery code made; waiting out the 30 s resend gap before the second install signs in');
    await sleep(RESEND_GAP_MS);
    const second = await signIn(crypto.randomUUID() as string);
    if (!second.res) return { phase, skipped: `second code request answered ${second.req.status} ${second.req.label ?? ''}`.trim(), ...summarize(samples) };
    challenge = data(second.res.body)?.secondFactorToken;
    if (!challenge) return { phase, skipped: `no second-factor challenge (status ${data(second.res.body)?.status ?? second.res.status})`, ...summarize(samples) };
  }

  for (let i = 0; i < 8; i += 1) {
    const r = track(await ctx.client.secondFactor(challenge, randomRecoveryCode()));
    if (r.status === 429) break;
  }
  return {
    phase,
    note: `number ${phone}; expect 400 WRONG_RECOVERY_CODE x4 then 429 LOCKED, and the account locked for 30 minutes`,
    ...summarize(samples),
  };
}

/** Wrong-code bursts on one code: 3 wrong tries in parallel must give at most 2 x 400, then 429 LOCKED. */
export async function wrongCodePerNumberPhase(ctx: PhaseContext): Promise<PhaseResult> {
  const samples: Sample[] = [];
  const notes: string[] = [];
  for (const phone of ctx.numbers) {
    const installId: string = crypto.randomUUID();
    const req = await ctx.client.requestCode(phone, installId);
    samples.push(req);
    const requestId = idOf(req.body);
    if (req.status !== 200 || !requestId) {
      notes.push(`${phone}: code request ${req.status} ${req.label ?? ''}`.trim());
      continue;
    }
    const burst = await Promise.all(Array.from({ length: 6 }, () => ctx.client.verify(requestId, wrongCode(ctx.fixedCode), installId)));
    samples.push(...burst);
    const ok = burst.filter((b) => b.status === 400).length;
    notes.push(`${phone}: ${ok} wrong-code replies of 6 parallel tries (limit 3 per code, so at most 3 may count before LOCKED)`);
  }
  return { phase: 'wrong_code_burst_per_number', note: notes.join('; '), ...summarize(samples) };
}

/**
 * Wrong-code bursts from one IP across fresh install ids and the allowed numbers. The rotation runs until
 * the per-IP, per-number or locked-number limits answer 429, or `rounds` is used up.
 */
export async function wrongCodePerIpPhase(ctx: PhaseContext, rounds: number): Promise<PhaseResult> {
  const samples: Sample[] = [];
  for (let i = 0; i < rounds; i += 1) {
    const phone = ctx.numbers[i % ctx.numbers.length]!;
    // A number takes a new code only 30 s after its last one; wait so the round tests wrong codes, not the resend gap.
    if (i % ctx.numbers.length === 0) await sleep(RESEND_GAP_MS);
    const installId: string = crypto.randomUUID();
    const req = await ctx.client.requestCode(phone, installId);
    samples.push(req);
    const requestId = idOf(req.body);
    if (!requestId) continue;
    samples.push(...(await Promise.all(Array.from({ length: 3 }, () => ctx.client.verify(requestId, wrongCode(ctx.fixedCode), installId)))));
  }
  return { phase: 'wrong_code_burst_per_ip', note: `${rounds} rounds from one IP, fresh install id each time`, ...summarize(samples) };
}

/**
 * Open-loop load on both sign-in routes. Half the calls ask for a code (fresh install id, random allowed
 * number); half verify, mixing the fixed code and wrong codes over request ids the run has seen (and random
 * ones, which answer 410). Most replies will be 429 and 410 by design: the point is that nothing is 5xx and
 * that the limits answer quickly.
 */
export async function loadPhase(ctx: PhaseContext, name: string, rps: number, seconds: number): Promise<PhaseResult> {
  const pool: string[] = [];
  const byRoute: Record<'request' | 'verify', Sample[]> = { request: [], verify: [] };
  const run = await runAtRate(rps, seconds, async (i) => {
    if (i % 2 === 0) {
      const r = await ctx.client.requestCode(pick(ctx.numbers));
      const id = idOf(r.body);
      if (id && pool.length < 50) pool.push(id);
      byRoute.request.push(r);
      return r;
    }
    const requestId = pool.length > 0 && Math.random() < 0.8 ? pick(pool) : crypto.randomUUID();
    const code = Math.random() < 0.2 ? ctx.fixedCode : wrongCode(ctx.fixedCode);
    const r = await ctx.client.verify(requestId, code);
    byRoute.verify.push(r);
    return r;
  });
  const result: PhaseResult = {
    phase: name,
    note: `target ${rps}/s for ${seconds}s on /auth/otp/request and /auth/otp/verify, half each`,
    achievedRps: run.achievedRps,
    droppedByClient: run.skipped,
    ...summarize(run.samples),
  };
  const routes = { request: summarize(byRoute.request), verify: summarize(byRoute.verify) };
  return Object.assign(result, { routes });
}

