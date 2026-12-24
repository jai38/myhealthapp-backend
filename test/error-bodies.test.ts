import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Prisma } from '@prisma/client';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { createPatient, useDb } from './support/db.js';

/** Fragments that only a driver, Prisma or SQL error would carry. */
const LEAKS = /prisma|invalid `|SELECT |INSERT |UPDATE |FROM "|public\."|postgres|P20\d\d|uuid\b.*invalid|at .*\.ts:\d+|node_modules/i;

/** Every route that takes a path parameter, as `METHOD /path`. Keep it in step with the routers: the test below fails when it drifts. */
const ROUTES_WITH_PARAMS = [
  'GET /api/v1/account/exports/:id/download-url',
  'DELETE /api/v1/patient/allergies/:id/reactions/:reactionId',
  'DELETE /api/v1/tasks/:id',
  'GET /api/v1/medical-timeline/entries/:entryId/preview',
  'GET /api/v1/patient/allergies/:id',
  'GET /api/v1/records/:id/reconcile',
  'GET /api/v1/records/:id/reconcile/compare',
  'GET /api/v1/records/:id/tasks',
  'GET /api/v1/records/:id/links',
  'PATCH /api/v1/patient/allergies/:id/reactions/:reactionId',
  'POST /api/v1/patient/allergies/:id/reactions',
  'POST /api/v1/patient/allergies/:id/restore',
  'POST /api/v1/records/:id/reconcile/confirm',
  'GET /api/v1/auth/otp/request/:requestId',
  'DELETE /api/v1/auth/devices/:deviceId',
  'GET /api/v1/documents/:documentId/signed-url',
  'GET /api/v1/prescriptions/:prescriptionId',
  'GET /api/v1/timeline/:id',
  'GET /api/v1/timeline/:id/document-url',
  'GET /api/v1/courses/:id',
  'PATCH /api/v1/courses/:id',
  'DELETE /api/v1/courses/:id',
  'PUT /api/v1/courses/:id/schedule',
  'PATCH /api/v1/courses/:id/reminders',
  'POST /api/v1/courses/:id/pause',
  'POST /api/v1/courses/:id/resume',
  'POST /api/v1/courses/:id/stop',
  'POST /api/v1/courses/:id/complete',
  'POST /api/v1/courses/:id/extend',
  'POST /api/v1/courses/:id/new-course',
  'POST /api/v1/courses/:id/start',
  'GET /api/v1/courses/:id/intakes',
  'POST /api/v1/courses/:id/intakes',
  'PATCH /api/v1/intakes/:id',
  'DELETE /api/v1/intakes/:id',
  'PATCH /api/v1/patient/allergies/:id',
  'DELETE /api/v1/patient/allergies/:id',
  'PATCH /api/v1/patient/implants/:id',
  'DELETE /api/v1/patient/implants/:id',
  'POST /api/v1/patient/implants/:id/restore',
  'POST /api/v1/patient/implants/suggestions/:itemId/add',
  'POST /api/v1/patient/implants/suggestions/:itemId/dismiss',
  'POST /api/v1/patient/implants/suggestions/:itemId/restore',
  'GET /api/v1/measurements/:id',
  'PATCH /api/v1/measurements/:id',
  'DELETE /api/v1/measurements/:id',
  'GET /api/v1/records/:id',
  'PATCH /api/v1/records/:id',
  'DELETE /api/v1/records/:id',
  'GET /api/v1/records/:id/pages/:pageId/signed-url',
  'GET /api/v1/records/:id/pages/:pageId/render',
  'POST /api/v1/records/:id/restore',
  'GET /api/v1/records/:id/reading',
  'POST /api/v1/records/:id/read',
  'POST /api/v1/records/:id/type',
  'POST /api/v1/records/:id/split',
  'PATCH /api/v1/records/:id/reading/items/:itemId',
  'POST /api/v1/records/:id/reading/items/:itemId/confirm',
  'POST /api/v1/records/:id/reading/items/:itemId/unable',
  'POST /api/v1/records/:id/reading/items/:itemId/remove',
  'POST /api/v1/records/:id/reading/items/:itemId/restore',
  'POST /api/v1/records/:id/reading/items',
  'POST /api/v1/records/:id/reading/groups/:group/confirm',
  'POST /api/v1/records/:id/save',
  'POST /api/v1/records/:id/not-mine',
  'PUT /api/v1/records/:id/check-reminder',
  'DELETE /api/v1/records/:id/check-reminder',
  'POST /api/v1/notifications/:id/read',
  'POST /api/v1/notifications/:id/dismiss',
  'POST /api/v1/notifications/:id/undo-dismiss',
  'POST /api/v1/notifications/:id/this-was-me',
  'POST /api/v1/notifications/:id/finish-course',
  'GET /api/v1/conditions/:id',
  'PATCH /api/v1/conditions/:id',
  'POST /api/v1/conditions/:id/remove',
  'POST /api/v1/conditions/:id/restore',
  'POST /api/v1/conditions/:id/records',
  'DELETE /api/v1/conditions/:id/records/:recordId',
  'POST /api/v1/conditions/:id/courses',
  'DELETE /api/v1/conditions/:id/courses/:courseId',
  'POST /api/v1/conditions/:id/merge',
  'POST /api/v1/conditions/:id/merges/:mergeId/undo',
  'POST /api/v1/conditions/suggestions/:itemId/link',
  'POST /api/v1/conditions/suggestions/:itemId/add',
  'POST /api/v1/conditions/suggestions/:itemId/dismiss',
  'POST /api/v1/conditions/suggestions/:itemId/restore',
  'POST /api/v1/family/requests/:grantId/consent/code',
  'POST /api/v1/family/requests/:grantId/consent',
  'POST /api/v1/family/requests/:grantId/decline',
  'DELETE /api/v1/family/requests/:requestId',
  'DELETE /api/v1/family/access/:grantId',
  'PATCH /api/v1/family/access/:grantId',
  'POST /api/v1/family/access/:grantId/decision',
  'DELETE /api/v1/family/grants/:grantId',
  'PATCH /api/v1/family/grants/:grantId',
  'POST /api/v1/family/children/:profileId/guardians',
  'PUT /api/v1/family/children/:profileId/ai-reading',
  'POST /api/v1/family/children/:profileId/handover',
  'GET /api/v1/family/children/:profileId/handover',
  'DELETE /api/v1/family/children/:profileId/handover',
  'POST /api/v1/family/children/:profileId/handover/object',
  'POST /api/v1/family/requests/:requestId/resend',
  'DELETE /api/v1/family/blocked/:blockId',
  'POST /api/v1/family/access/:grantId/full-access/decline',
  'POST /api/v1/family/grants/:grantId/full-access-request',
  'GET /api/v1/family/children/:profileId/consent-receipt',
].sort();

/** Walks the Express 4 router tree and returns every `METHOD /full/path` that has a `:param`. */
function routesWithParams(app: Express): string[] {
  const found: string[] = [];
  const mountPath = (layer: any): string =>
    layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/').replace(/\/\?$/, '');
  const walk = (stack: any[], prefix: string): void => {
    for (const layer of stack) {
      if (layer.route) {
        const path = prefix + layer.route.path;
        if (path.includes(':')) {
          for (const m of Object.keys(layer.route.methods)) found.push(`${m.toUpperCase()} ${path}`);
        }
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, prefix + mountPath(layer));
      }
    }
  };
  walk((app as any)._router.stack, '');
  return found.sort();
}

describe('Error bodies never leak internals (T10)', () => {
  useDb('file');
  let app: Express;
  let token: string;
  beforeAll(async () => {
    token = (await createPatient()).token;
    // The sweep sends hundreds of writes as one account, so the write limit (T14-02) is out of its way.
    app = createApp({ writeLimits: { writes: 100_000, doseWrites: 100_000 } });
  });

  it('the list of parameter routes is complete', () => {
    expect(routesWithParams(app)).toEqual(ROUTES_WITH_PARAMS);
  });

  const BAD_IDS = ['not-a-uuid', '12345', "' OR 1=1 --", '%00', '00000000-0000-0000-0000-00000000000g'];

  describe.each(ROUTES_WITH_PARAMS)('%s with a malformed id', (route) => {
    it.each(BAD_IDS)('answers 404 in the standard shape (%s)', async (bad) => {
      const [method, template] = route.split(' ');
      const path = template.replace(/:\w+/, encodeURIComponent(bad));
      const res = await (request(app) as any)[method.toLowerCase()](path).set('Authorization', token).send({});
      expect(res.status).toBe(404);
      expect(Object.keys(res.body)).toEqual(['error']);
      expect(typeof res.body.error.code).toBe('string');
      expect(typeof res.body.error.message).toBe('string');
      expect(JSON.stringify(res.body)).not.toMatch(LEAKS);
    });
  });

  describe('the global error handler', () => {
    function appThatThrows(err: unknown): Express {
      const a = express();
      a.get('/boom', () => {
        throw err;
      });
      a.use(errorHandler);
      return a;
    }

    it.each(['production', 'development', 'test'])('an unexpected error gives the generic 500 in %s', async (env) => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = env;
      try {
        const err = new Error('Invalid `prisma.prescription.findFirst()` invocation: SELECT "public"."Prescription"."id" WHERE id = \'Asha Test\'');
        err.stack = 'Error: x\n    at /srv/app/src/secret.ts:1:1';
        const res = await request(appThatThrows(err)).get('/boom');
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
      } finally {
        process.env.NODE_ENV = prev;
      }
    });

    it('an unexpected Prisma error gives the generic 500', async () => {
      const err = new Prisma.PrismaClientKnownRequestError('Invalid `prisma.x.findMany()` invocation: SELECT secret', {
        code: 'P1001',
        clientVersion: 'test',
      });
      const res = await request(appThatThrows(err)).get('/boom');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
    });

    it.each([
      ['P2023', 404, 'NOT_FOUND'],
      ['P2025', 404, 'NOT_FOUND'],
      ['P2000', 400, 'VALIDATION_ERROR'],
    ])('Prisma %s maps to %i with no driver text', async (code, status, appCode) => {
      const err = new Prisma.PrismaClientKnownRequestError('Invalid `prisma.x.findMany()` invocation: SELECT "id" FROM "public"."X"', {
        code,
        clientVersion: 'test',
      });
      const res = await request(appThatThrows(err)).get('/boom');
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(appCode);
      expect(JSON.stringify(res.body)).not.toMatch(LEAKS);
    });

    it('a NUL byte in a value maps to 400', async () => {
      const err = new Prisma.PrismaClientUnknownRequestError('Invalid invocation: invalid byte sequence for encoding "UTF8": 0x00', {
        clientVersion: 'test',
      });
      const res = await request(appThatThrows(err)).get('/boom');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body)).not.toMatch(LEAKS);
    });

    it('the log line holds the request id and error class, not the message', async () => {
      const lines: string[] = [];
      const orig = console.error;
      console.error = (...a: unknown[]) => void lines.push(a.join(' '));
      try {
        const a = express();
        a.use((req, _res, next) => {
          req.requestId = 'req-1';
          next();
        });
        a.get('/boom', () => {
          throw new Error('SELECT * WHERE name = Asha Test');
        });
        a.use(errorHandler);
        await request(a).get('/boom');
      } finally {
        console.error = orig;
      }
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('req-1');
      expect(lines[0]).not.toMatch(/SELECT|Asha/);
    });
  });

  it('every response carries an X-Request-Id', async () => {
    const res = await request(app).get('/api/v1/courses/not-a-uuid').set('Authorization', token);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
