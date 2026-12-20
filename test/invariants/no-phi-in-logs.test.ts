/**
 * Invariant 7: no PHI in logs or audit records. IDs, action codes and timestamps only.
 *
 * Strategy: plant recognisable fake health strings (drug, doctor, diagnosis, clinic, filename,
 * notes, instructions, a patient name and an email) into every write path, run complete flows
 * including failures, and assert the strings never appear in anything the process wrote to
 * console or to stdout/stderr, nor in any audit row.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { DatabaseAuthProviderAdapter } from '../../src/modules/auth/auth-adapter.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { asSystem } from '../../src/modules/persistence/patient-context.js';
import { sys, useDb } from '../support/db.js';
import { API, PLANTED, buildWorld, seedPatientA, uploadDocument } from './helpers.js';

const PLANTED_NAME = 'Plantedperson Wobblesworth';
const PLANTED_EMAIL = 'planted.person.wobblesworth@example.com';
const PASSWORD = 'correct horse battery';

const ALL_PLANTED: string[] = [...Object.values(PLANTED), PLANTED_NAME, PLANTED_EMAIL, 'Manual-Planted-Med'];

/** Captures everything written through console.* and process.stdout/stderr. */
function startCapture() {
  const lines: string[] = [];
  const originals = {
    log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug,
    out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr),
  };
  const fmt = (args: unknown[]) =>
    args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    (console as any)[level] = (...args: unknown[]) => { lines.push(`[console.${level}] ${fmt(args)}`); };
  }
  // Only record writes that are not vitest's own reporter output.
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => { lines.push(`[stdout] ${String(chunk)}`); return originals.out(chunk, ...rest); };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => { lines.push(`[stderr] ${String(chunk)}`); return originals.err(chunk, ...rest); };
  return {
    lines,
    stop() {
      console.log = originals.log; console.info = originals.info; console.warn = originals.warn;
      console.error = originals.error; console.debug = originals.debug;
      (process.stdout as any).write = originals.out; (process.stderr as any).write = originals.err;
    },
  };
}

const leaks = (lines: string[]) =>
  lines.flatMap((l) => ALL_PLANTED.filter((p) => l.includes(p)).map((p) => `${p} in ${l.slice(0, 120)}`));

describe('Invariant: no health data in logs', () => {
  useDb();

  it('a full patient journey, including failures, writes none of the planted strings', async () => {
    const cap = startCapture();
    let sawOutput = false;
    try {
      const w = await buildWorld();
      const a = await seedPatientA(w); // planted drug, doctor, diagnosis, clinic, instructions, filename

      // A course and its intake with planted text
      await request(w.app).post(`${API}/courses`).set('Authorization', w.A.token)
        .send({ kind: 'medicine', nameAsWritten: 'Manual-Planted-Med', notes: PLANTED.note, instructions: PLANTED.instructions, schedule: { times: ['09:00'] } });
      await request(w.app).patch(`${API}/courses/${a.courseId}`).set('Authorization', w.A.token).send({ notes: PLANTED.note });
      await request(w.app).post(`${API}/courses/${a.courseId}/stop`).set('Authorization', w.A.token).send({ reason: PLANTED.note });

      // Failure paths with planted text in the payload
      await request(w.app).patch(`${API}/records/${a.readRecordId}/reading/items/${a.readItemId}`).set('Authorization', w.A.token)
        .send({ fields: { doctorName: PLANTED.doctor, notAField: PLANTED.drug } });
      await request(w.app).patch(`${API}/records/${a.readRecordId}/reading/items/${a.readItemId}`).set('Authorization', w.B.token)
        .send({ fields: { doctorName: PLANTED.doctor } });
      await request(w.app).post(`${API}/records/${a.readRecordId}/reading/items`).set('Authorization', w.A.token)
        .send({ group: 'medicines', kind: 'medicine', fields: { medicineName: PLANTED.drug, strength: PLANTED.note } });
      await request(w.app).post(`${API}/records/${a.readRecordId}/save`).set('Authorization', w.A.token).send({});
      await request(w.app).post(`${API}/records/${a.readRecordId}/type`).set('Authorization', w.A.token).send({ type: PLANTED.drug });
      await request(w.app).post(`${API}/courses/${a.courseId}/intakes`).set('Authorization', w.A.token)
        .send({ status: 'BOGUS', notes: PLANTED.note, nameAsWritten: PLANTED.drug });
      await request(w.app).post(`${API}/documents/confirm-upload`).set('Authorization', w.B.token)
        .send({ storageKey: `documents/${w.A.patientProfileId}/${PLANTED.filename}` });
      await request(w.app).get(`${API}/timeline?search=${encodeURIComponent(PLANTED.drug)}&limit=9999`).set('Authorization', w.A.token);
      await uploadDocument(w, w.A, PLANTED.filename);

      // A forced 500 whose error message contains PHI must still not be logged.
      const throwing = createApp({
        timelineService: { getTimeline: async () => { throw new Error(`boom ${PLANTED.drug} ${PLANTED.diagnosis}`); } } as any,
      });
      await request(throwing).get(`${API}/timeline`).set('Authorization', w.A.token);

      sawOutput = true;
    } finally {
      cap.stop();
    }
    expect(sawOutput).toBe(true);
    expect(leaks(cap.lines)).toEqual([]);
  });

  it('auth flows (signup, login, refresh, delete) log no email, name or token', async () => {
    const cap = startCapture();
    const adapter = asSystem(new DatabaseAuthProviderAdapter(getPrismaClient()));
    const app = createApp({ authAdapter: adapter });
    const tokens: string[] = [];
    try {
      await request(app).post(`${API}/auth/signup`).send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: PLANTED_EMAIL, password: PASSWORD, fullName: PLANTED_NAME });
      await request(app).post(`${API}/auth/signup`).send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: PLANTED_EMAIL, password: PASSWORD, fullName: PLANTED_NAME });
      await request(app).post(`${API}/auth/login`).send({ email: PLANTED_EMAIL, password: 'wrong-password' });
      const login = await request(app).post(`${API}/auth/login`).send({ email: PLANTED_EMAIL, password: PASSWORD });
      tokens.push(login.body.data.session.accessToken, login.body.data.session.refreshToken);
      await request(app).post(`${API}/auth/refresh`).send({ refreshToken: login.body.data.session.refreshToken });
      await adapter.deleteAccount(login.body.data.user.id);
    } finally {
      cap.stop();
    }
    const bad = [...ALL_PLANTED, ...tokens];
    const found = cap.lines.flatMap((l) => bad.filter((p) => l.includes(p)).map((p) => `${p.slice(0, 20)} in ${l.slice(0, 100)}`));
    expect(found).toEqual([]);
  });
});

describe('Invariant: audit records hold IDs and action codes only', () => {
  useDb();

  it('audit rows written by real auth flows contain only the allowed columns and no planted text', async () => {
    const app = createApp({ authAdapter: asSystem(new DatabaseAuthProviderAdapter(getPrismaClient())) });

    await request(app).post(`${API}/auth/signup`).send({ termsVersion: '2026-11-terms-privacy-v1', healthDataConsentVersion: '2026-11-health-data-v1', email: PLANTED_EMAIL, password: PASSWORD, fullName: PLANTED_NAME });
    const login = await request(app).post(`${API}/auth/login`).send({ email: PLANTED_EMAIL, password: PASSWORD });
    await request(app).post(`${API}/auth/refresh`).send({ refreshToken: login.body.data.session.refreshToken });
    await asSystem(new DatabaseAuthProviderAdapter(getPrismaClient())).deleteAccount(login.body.data.user.id);

    const rows = await sys(() => getPrismaClient().auditEvent.findMany());
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const allowed = new Set(['id', 'userId', 'patientProfileId', 'action', 'resourceType', 'resourceId', 'createdAt']);
    for (const row of rows) {
      expect(Object.keys(row).filter((k) => !allowed.has(k))).toEqual([]);
      expect(row.action).toMatch(/^[A-Z][A-Z0-9_]+$/);
      expect(row.resourceType).toMatch(/^[A-Z][A-Z0-9_]+$/);
    }
    const text = JSON.stringify(rows);
    for (const p of [...ALL_PLANTED, login.body.data.session.refreshToken]) expect(text).not.toContain(p);
  });

  it('the AuditEvent table has no free-text or JSON column that could carry PHI', () => {
    const schema = fs.readFileSync(path.resolve(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const model = schema.match(/model AuditEvent \{([\s\S]*?)\n\}/);
    expect(model).not.toBeNull();
    const columns = model![1]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('@@') && !l.startsWith('//'))
      .map((l) => l.split(/\s+/)[0]);
    expect(columns.sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
  });
});

