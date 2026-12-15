/**
 * Sign-in load and abuse check (Phase 11 D8). Dev only, test numbers only. Entry point: index.ts.
 *
 *   OTP_FIXED_CODE=<dev fixed code> npx tsx src/scripts/load-check/index.ts --base-url https://<dev api origin>
 *
 * Prints one JSON report on stdout (progress goes to stderr). Exit 0 = pass, 1 = a criterion failed,
 * 2 = a guard refused to run. See docs/ops/load-check.md in the private docs repo for the method.
 */
import { assertDevTarget, GuardError, resolveNumbers } from './guards.js';
import { makeClient } from './client.js';
import { loadPhase, RESEND_GAP_MS, secondFactorPhase, wrongCodePerIpPhase, wrongCodePerNumberPhase, type PhaseContext, type PhaseResult } from './phases.js';

export interface Options {
  baseUrl: string;
  prefix: string;
  numbers: string[] | undefined;
  allowTesterNumbers: boolean;
  loadRps: number;
  loadSeconds: number;
  latencyRps: number;
  latencySeconds: number;
  ipRounds: number;
  skip: string[];
}

export function parseArgs(argv: readonly string[]): Options {
  const o: Options = {
    baseUrl: '',
    prefix: '/api/v1',
    numbers: undefined,
    allowTesterNumbers: false,
    loadRps: 50,
    loadSeconds: 120,
    latencyRps: 20,
    latencySeconds: 60,
    ipRounds: 4,
    skip: [],
  };
  const num = (flag: string, v: string | undefined): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new GuardError(`${flag} needs a positive number`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const v = argv[i + 1];
    switch (a) {
      case '--base-url': o.baseUrl = v ?? ''; i += 1; break;
      case '--prefix': o.prefix = v ?? o.prefix; i += 1; break;
      case '--numbers': o.numbers = (v ?? '').split(',').map((s) => s.trim()).filter(Boolean); i += 1; break;
      case '--allow-tester-numbers': o.allowTesterNumbers = true; break;
      case '--load-rps': o.loadRps = num(a, v); i += 1; break;
      case '--load-seconds': o.loadSeconds = num(a, v); i += 1; break;
      case '--latency-rps': o.latencyRps = num(a, v); i += 1; break;
      case '--latency-seconds': o.latencySeconds = num(a, v); i += 1; break;
      case '--ip-rounds': o.ipRounds = num(a, v); i += 1; break;
      case '--skip': o.skip = (v ?? '').split(',').filter(Boolean); i += 1; break;
      default: throw new GuardError(`Unknown option ${a}`);
    }
  }
  if (!/^https?:\/\//.test(o.baseUrl)) throw new GuardError('--base-url is required (an http(s) origin)');
  return o;
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const log = (m: string) => process.stderr.write(`[load-check] ${m}\n`);
  try {
    const o = parseArgs(argv);
    const fixedCode = env.OTP_FIXED_CODE ?? '';
    if (!/^\d{6}$/.test(fixedCode)) throw new GuardError('OTP_FIXED_CODE (the dev fixed code, 6 digits) must be set');
    const numbers = resolveNumbers(o.numbers, o.allowTesterNumbers);
    await assertDevTarget(o.baseUrl);
    log(`dev confirmed; numbers ${numbers.join(', ')}`);

    const ctx: PhaseContext = { client: makeClient({ baseUrl: o.baseUrl, prefix: o.prefix, timeoutMs: 15_000 }), numbers, fixedCode, log };
    const run = async (name: string, fn: () => Promise<PhaseResult>): Promise<PhaseResult> => {
      if (o.skip.includes(name)) return { phase: name, skipped: 'skipped by --skip', total: 0, byStatus: {}, rateLimited: {}, fiveXX: 0, networkErrors: 0, p50: 0, p95: 0, p99: 0, maxMs: 0 };
      log(`phase ${name}`);
      return fn();
    };

    // Order matters: the single-code phases go first, before the floods use up the per-number and per-IP code limits.
    const phases: PhaseResult[] = [];
    phases.push(await run('recovery_code_guessing', () => secondFactorPhase(ctx)));
    if (!o.skip.includes('recovery_code_guessing')) await new Promise((r) => setTimeout(r, RESEND_GAP_MS));
    phases.push(await run('wrong_code_burst_per_number', () => wrongCodePerNumberPhase(ctx)));
    phases.push(await run('wrong_code_burst_per_ip', () => wrongCodePerIpPhase(ctx, o.ipRounds)));
    const latency = await run('latency_20rps', () => loadPhase(ctx, 'latency_20rps', o.latencyRps, o.latencySeconds));
    phases.push(latency);
    const load = await run('load_50rps', () => loadPhase(ctx, 'load_50rps', o.loadRps, o.loadSeconds));
    phases.push(load);

    const all429 = phases.reduce<Record<string, number>>((acc, p) => {
      for (const [k, n] of Object.entries(p.rateLimited)) acc[k] = (acc[k] ?? 0) + n;
      return acc;
    }, {});
    const fiveXX = phases.reduce((n, p) => n + p.fiveXX, 0);
    const checks = {
      no5xx: fiveXX === 0,
      rateLimitsSeen: Object.keys(all429).length > 0,
      p95Under800msAt20rps: latency.skipped ? null : latency.p95 < 800,
    };
    const pass = checks.no5xx && checks.rateLimitsSeen && checks.p95Under800msAt20rps !== false;
    const report = {
      target: o.baseUrl,
      deployment: 'dev',
      startedAt: new Date().toISOString(),
      numbers,
      phases,
      totals: { fiveXX, rateLimited: all429 },
      checks,
      pass,
      caveat: 'Run from one IP, so per-IP limits answer first on most calls; latency at 20/s is for the mixed replies seen, see per-status counts.',
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return pass ? 0 : 1;
  } catch (err) {
    if (err instanceof GuardError) {
      process.stderr.write(`[load-check] REFUSED: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
}
