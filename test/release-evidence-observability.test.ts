/**
 * Release-review evidence for D03 (observability without health data) on the API side.
 * The mobile crash reporter is the app's; the API has no error-reporting SDK at all, and these tests keep it that way.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { requestId } from '../src/middleware/requestId.js';

const PLANTED_MESSAGE = 'Zorbexilan-PLANTED-DRUG for Plantedperson Wobblesworth, Plantedosis-DIAGNOSIS';

afterEach(() => vi.restoreAllMocks());

describe('D03: the API carries no error-reporting or tracing SDK', () => {
  it('package.json lists none, and nothing in src imports one', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})];
    const banned = /sentry|bugsnag|rollbar|datadog|dd-trace|newrelic|honeybadger|raygun|logrocket|appsignal|elastic-apm|@opentelemetry|posthog|mixpanel|segment|amplitude|firebase/i;
    expect(names.filter((n) => banned.test(n))).toEqual([]);

    const offenders: string[] = [];
    const visit = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) visit(full);
        else if (/\.(ts|cjs|js)$/.test(e.name) && banned.test(fs.readFileSync(full, 'utf8').match(/from ['"][^'"]+['"]|require\(['"][^'"]+['"]\)/g)?.join('\n') ?? '')) offenders.push(full);
      }
    };
    visit(path.resolve(__dirname, '../src'));
    expect(offenders).toEqual([]);
  });
});

describe('D03: an unexpected failure is logged and answered without its message, stack or body', () => {
  function appThatThrows(make: () => unknown) {
    const app = express();
    app.use(requestId);
    app.use(express.json());
    app.post('/boom', () => {
      throw make();
    });
    app.use(errorHandler);
    return app;
  }

  it.each([
    ['an Error whose message holds health data', () => new Error(PLANTED_MESSAGE)],
    ['an Error with a code', () => Object.assign(new Error(PLANTED_MESSAGE), { code: 'ECONNRESET' })],
    ['a thrown string', () => PLANTED_MESSAGE],
    ['a thrown object', () => ({ message: PLANTED_MESSAGE, detail: PLANTED_MESSAGE })],
  ])('%s', async (_label, make) => {
    const written: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' ')));
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' ')));
    const res = await request(appThatThrows(make)).post('/boom').send({ note: PLANTED_MESSAGE });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/Zorbexilan|Plantedperson|Plantedosis|stack| at /);
    expect(res.text).not.toContain(PLANTED_MESSAGE);
    expect(written.length).toBeGreaterThan(0);
    for (const line of written) {
      expect(line).not.toMatch(/Zorbexilan|Plantedperson|Plantedosis| at \S+ \(/);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      // The log line is a fixed set of fields: a level, an event, the request id, the error class and any code.
      expect(Object.keys(parsed).sort()).toEqual(['errorCode', 'errorName', 'event', 'level', 'requestId']);
    }
  });

  it('a body that is not valid JSON never reaches the log or the reply', async () => {
    const written: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' ')));
    const res = await request(appThatThrows(() => new Error('unused')))
      .post('/boom')
      .set('Content-Type', 'application/json')
      .send(`{"note":"${PLANTED_MESSAGE}"`);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('Zorbexilan');
    expect(written.join('\n')).not.toContain('Zorbexilan');
  });
});
