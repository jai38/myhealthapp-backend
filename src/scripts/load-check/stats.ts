/** Latency and status maths for the sign-in load check. No dependencies. */

export interface Sample {
  /** HTTP status, or 0 when the request failed before any reply (network error, timeout). */
  status: number;
  ms: number;
  /** Optional detail, e.g. "RATE_LIMITED/TOO_MANY_CODES". */
  label?: string;
}

/** Nearest-rank percentile of an unsorted list. Returns 0 for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export interface Summary {
  total: number;
  byStatus: Record<string, number>;
  /** 429 replies by error code and reason. */
  rateLimited: Record<string, number>;
  fiveXX: number;
  networkErrors: number;
  p50: number;
  p95: number;
  p99: number;
  maxMs: number;
}

const round = (n: number): number => Math.round(n * 10) / 10;

export function summarize(samples: readonly Sample[]): Summary {
  const byStatus: Record<string, number> = {};
  const rateLimited: Record<string, number> = {};
  let fiveXX = 0;
  let networkErrors = 0;
  let maxMs = 0;
  for (const s of samples) {
    const key = s.status === 0 ? 'network_error' : String(s.status);
    byStatus[key] = (byStatus[key] ?? 0) + 1;
    if (s.status === 0) networkErrors += 1;
    if (s.status >= 500) fiveXX += 1;
    if (s.ms > maxMs) maxMs = s.ms;
    if (s.status === 429) {
      const label = s.label ?? 'unlabelled';
      rateLimited[label] = (rateLimited[label] ?? 0) + 1;
    }
  }
  const ms = samples.map((s) => s.ms);
  return {
    total: samples.length,
    byStatus,
    rateLimited,
    fiveXX,
    networkErrors,
    p50: round(percentile(ms, 50)),
    p95: round(percentile(ms, 95)),
    p99: round(percentile(ms, 99)),
    maxMs: round(maxMs),
  };
}
