import crypto from 'node:crypto';
import type { Sample } from './stats.js';

export interface CallResult extends Sample {
  body: unknown;
}

export interface ClientOptions {
  /** Origin of the API, e.g. https://api-dev.example. No trailing path. */
  baseUrl: string;
  /** API prefix, default /api/v1. */
  prefix: string;
  timeoutMs: number;
}

/** "RATE_LIMITED/TOO_MANY_CODES" or "LOCKED" from an error body. */
export function errorLabel(body: unknown): string {
  const err = (body as { error?: { code?: unknown; details?: { reason?: unknown } } } | null)?.error;
  const code = typeof err?.code === 'string' ? err.code : 'UNKNOWN';
  const reason = typeof err?.details?.reason === 'string' ? err.details.reason : undefined;
  return reason ? `${code}/${reason}` : code;
}

export function makeClient(opts: ClientOptions) {
  const base = `${opts.baseUrl.replace(/\/+$/, '')}${opts.prefix}`;

  async function call(method: 'GET' | 'POST', path: string, body?: unknown, token?: string): Promise<CallResult> {
    const started = performance.now();
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      const ms = performance.now() - started;
      return { status: res.status, ms, body: parsed, ...(res.status >= 400 ? { label: errorLabel(parsed) } : {}) };
    } catch {
      return { status: 0, ms: performance.now() - started, body: null, label: 'network_error' };
    }
  }

  const device = (installId: string) => ({ installId, name: 'Load check', platform: 'other' as const });

  return {
    requestCode: (phone: string, installId: string = crypto.randomUUID()) =>
      call('POST', '/auth/otp/request', { phone, installId, termsVersion: '2026-11-terms-privacy-v1' }),
    verify: (requestId: string, code: string, installId: string = crypto.randomUUID()) =>
      call('POST', '/auth/otp/verify', { requestId, code, device: device(installId) }),
    secondFactor: (secondFactorToken: string, recoveryCode: string) =>
      call('POST', '/auth/second-factor', { secondFactorToken, recoveryCode }),
    createRecoveryCode: (token: string) => call('POST', '/auth/recovery-code', undefined, token),
  };
}

export type Client = ReturnType<typeof makeClient>;
