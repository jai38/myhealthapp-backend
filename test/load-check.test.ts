import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDevTarget, assertTestNumber, DEFAULT_LOAD_NUMBERS, GuardError, resolveNumbers, TEST_NUMBERS } from '../src/scripts/load-check/guards.js';
import { parseArgs, main } from '../src/scripts/load-check/check.js';
import { percentile, summarize } from '../src/scripts/load-check/stats.js';
import { randomRecoveryCode, wrongCode } from '../src/scripts/load-check/phases.js';
import { errorLabel } from '../src/scripts/load-check/client.js';

const fakeHealth = (body: unknown, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });

describe('load check guards', () => {
  it('accepts a target that reports deployment dev', async () => {
    await expect(assertDevTarget('https://x.test', fakeHealth({ deployment: 'dev' }))).resolves.toBeUndefined();
  });

  it.each([{ deployment: 'prod' }, { deployment: 'production' }, {}, null, { deployment: 'DEV' }])('refuses %j', async (body) => {
    await expect(assertDevTarget('https://x.test', fakeHealth(body))).rejects.toThrow(GuardError);
  });

  it('refuses a target whose /healthz fails or is unreachable', async () => {
    await expect(assertDevTarget('https://x.test', fakeHealth({ deployment: 'dev' }, 503))).rejects.toThrow(GuardError);
    await expect(
      assertDevTarget('https://x.test', async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow(GuardError);
  });

  it('allows exactly the six test numbers', () => {
    for (const n of TEST_NUMBERS) expect(() => assertTestNumber(n)).not.toThrow();
    expect(TEST_NUMBERS).toHaveLength(6);
  });

  it.each(['+919999900007', '+919999900000', '+919876543210', '9999900003', '+449999900003', '+91999990000', ''])('refuses %s', (n) => {
    expect(() => assertTestNumber(n)).toThrow(GuardError);
    expect(() => resolveNumbers([n], true)).toThrow(GuardError);
  });

  it('defaults to 00003 and 00006 and keeps Asha and Nila out unless asked', () => {
    expect(resolveNumbers(undefined, false)).toEqual([...DEFAULT_LOAD_NUMBERS]);
    expect(DEFAULT_LOAD_NUMBERS).not.toContain('+919999900001');
    expect(DEFAULT_LOAD_NUMBERS).not.toContain('+919999900002');
    expect(() => resolveNumbers(['+919999900001'], false)).toThrow(/tester account/);
    expect(() => resolveNumbers(['+919999900002'], false)).toThrow(/tester account/);
    expect(resolveNumbers(['+919999900002'], true)).toEqual(['+919999900002']);
  });
});

describe('load check stats', () => {
  it('computes nearest-rank percentiles', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 99)).toBe(99);
    expect(percentile([5, 1, 3], 100)).toBe(5);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });

  it('counts statuses, 429 reasons, 5xx and network errors', () => {
    const s = summarize([
      { status: 200, ms: 10 },
      { status: 429, ms: 20, label: 'RATE_LIMITED/TOO_MANY_CODES' },
      { status: 429, ms: 30, label: 'RATE_LIMITED/TOO_MANY_CODES' },
      { status: 429, ms: 40, label: 'LOCKED' },
      { status: 503, ms: 50 },
      { status: 0, ms: 60 },
    ]);
    expect(s.total).toBe(6);
    expect(s.byStatus).toEqual({ '200': 1, '429': 3, '503': 1, network_error: 1 });
    expect(s.rateLimited).toEqual({ 'RATE_LIMITED/TOO_MANY_CODES': 2, LOCKED: 1 });
    expect(s.fiveXX).toBe(1);
    expect(s.networkErrors).toBe(1);
    expect(s.maxMs).toBe(60);
    expect(s.p50).toBe(30);
  });

  it('summarizes an empty run without throwing', () => {
    expect(summarize([])).toMatchObject({ total: 0, p95: 0, maxMs: 0, fiveXX: 0 });
  });
});

describe('load check helpers', () => {
  it('never picks the fixed code as the wrong code', () => {
    for (let i = 0; i < 200; i += 1) expect(wrongCode('123456')).not.toBe('123456');
    expect(wrongCode('000000')).toMatch(/^\d{6}$/);
  });

  it('makes recovery-code shaped guesses', () => {
    expect(randomRecoveryCode()).toMatch(/^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/);
  });

  it('labels error bodies with the code and reason', () => {
    expect(errorLabel({ error: { code: 'RATE_LIMITED', details: { reason: 'NUMBER_LOCKED' } } })).toBe('RATE_LIMITED/NUMBER_LOCKED');
    expect(errorLabel({ error: { code: 'LOCKED' } })).toBe('LOCKED');
    expect(errorLabel(null)).toBe('UNKNOWN');
  });

  it('parses options and needs a base url', () => {
    expect(() => parseArgs([])).toThrow(GuardError);
    expect(() => parseArgs(['--base-url', 'https://x.test', '--nope'])).toThrow(/Unknown option/);
    const o = parseArgs(['--base-url', 'https://x.test', '--numbers', '+919999900003, +919999900006', '--load-rps', '5']);
    expect(o.numbers).toEqual(['+919999900003', '+919999900006']);
    expect(o.loadRps).toBe(5);
    expect(o.loadSeconds).toBe(120);
  });
});

describe('load check main refuses before sending any sign-in call', () => {
  const paths: string[] = [];
  let server: http.Server;
  let deployment = 'prod';
  let base = '';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      paths.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ok', deployment }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('exits 2 on a non-dev target and only reads /healthz', async () => {
    deployment = 'prod';
    paths.length = 0;
    expect(await main(['--base-url', base], { OTP_FIXED_CODE: '123456' })).toBe(2);
    expect(paths).toEqual(['/healthz']);
  });

  it('exits 2 on a non-test number without touching the network', async () => {
    paths.length = 0;
    deployment = 'dev';
    expect(await main(['--base-url', base, '--numbers', '+919876543210'], { OTP_FIXED_CODE: '123456' })).toBe(2);
    expect(await main(['--base-url', base, '--numbers', '+919999900001'], { OTP_FIXED_CODE: '123456' })).toBe(2);
    expect(paths).toEqual([]);
  });

  it('exits 2 without the fixed code', async () => {
    paths.length = 0;
    expect(await main(['--base-url', base], {})).toBe(2);
    expect(paths).toEqual([]);
  });
});
