import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sweepAudit } from '../src/modules/account/retention-sweep.js';
import { purgeAccount } from '../src/modules/account/purge.js';
import { collectExport } from '../src/modules/account/export/collect.js';
import { nameMatchesAllergen } from '../src/modules/health-profile/allergy-matcher.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

// Hardening sweep of the open Medium and Low findings (December 2026). Synthetic data only.

useDb();

const API = '/api/v1';
const DAY = 86_400_000;
const prisma = () => getPrismaClient();

describe('R2-09: the penicillin class', () => {
  it('does not flag penicillinase, the enzyme', () => {
    for (const allergen of ['Penicillin', 'Penicillins', 'Penicillin antibiotic']) {
      expect(nameMatchesAllergen('Penicillinase', allergen), allergen).toBe(false);
    }
  });
  it('keeps the true members, also in combinations and as written together', () => {
    for (const name of ['Amoxicillin 500', 'Amoxycillin', 'Ampicillin', 'Cloxacillin', 'Piperacillin Tazobactam', 'Benzylpenicillin', 'Penicillin V', 'Amoxicillinclavulanate', 'Penicillinase resistant penicillin']) {
      expect(nameMatchesAllergen(name, 'Penicillin'), name).toBe(true);
    }
  });
});

describe('API findings', () => {
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  beforeEach(async () => {
    a = await createPatient({ emailAccount: true });
    b = await createPatient({ fullName: 'Ravi Test', emailAccount: true });
    app = createApp();
  });
  const get = (p: TestPatient, url: string) => request(app).get(`${API}${url}`).set('Authorization', p.token);
  const record = (p: TestPatient, title: string, createdAt: Date) =>
    sys(() => prisma().healthRecord.create({ data: { patientProfileId: p.patientProfileId, title, createdAt } }));

  it('T3-25: GET /records pages by cursor, without repeats or gaps, and is unchanged without limit', async () => {
    const same = new Date('2026-12-01T10:00:00.000Z');
    // Three rows share one instant, so the id has to break the tie.
    for (const [i, at] of [same, same, same, new Date('2026-12-02T10:00:00.000Z'), new Date('2026-11-30T10:00:00.000Z')].entries()) await record(a, `Record ${i}`, at);
    await record(b, 'Other person', new Date('2026-12-03T10:00:00.000Z'));

    const all = await get(a, '/records');
    expect(all.status).toBe(200);
    expect(Object.keys(all.body)).toEqual(['data']);
    const expected = all.body.data.map((r: { id: string }) => r.id);
    expect(expected).toHaveLength(5);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: request.Response = await get(a, `/records?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      seen.push(...res.body.data.map((r: { id: string }) => r.id));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);

    for (const q of ['limit=0', 'limit=101', 'cursor=nonsense', `cursor=${Buffer.from('x|y').toString('base64url')}`]) {
      const bad = await get(a, `/records?${q}`);
      expect(bad.status, q).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    }
    // Another person's cursor is only a position: their rows never show.
    const bPage = await get(b, `/records?limit=1`);
    const mine = await get(a, `/records?cursor=${Buffer.from(`${new Date('2027-01-01').toISOString()}|${bPage.body.data[0].id}`).toString('base64url')}`);
    expect(mine.body.data.map((r: { id: string }) => r.id)).toEqual(expected);
  });

  it('T2-10: an unknown path answers 404 in the API error shape', async () => {
    for (const url of [`${API}/nothing-here`, '/nothing-here']) {
      const res = await request(app).get(url);
      expect(res.body, url).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      expect(res.status).toBe(404);
    }
  });

  it('T5-22: the export holds condition wordings, record links and reminder, handovers (masked) and original file names', async () => {
    const pid = a.patientProfileId;
    const docId = crypto.randomUUID();
    await sys(() => prisma().document.create({ data: { id: docId, patientProfileId: pid, storageKey: `documents/${pid}/${docId}`, originalFilename: 'testmed-scan.pdf', mimeType: 'application/pdf', fileSizeBytes: 10, sha256Checksum: 'x', pageCount: 1 } }));
    const old = await record(a, 'Old copy', new Date('2026-11-01T00:00:00Z'));
    const rec = await sys(() => prisma().healthRecord.create({ data: { patientProfileId: pid, title: 'New copy', previousVersionId: old.id, checkReminderAt: new Date('2027-01-05T09:00:00Z'), pages: { create: [{ patientProfileId: pid, documentId: docId, position: 1 }] } } }));
    const condition = await sys(() => prisma().condition.create({ data: { patientProfileId: pid, nameAsTyped: 'Testmed condition', status: 'CURRENT', certainty: 'CONFIRMED' } }));
    await sys(() => prisma().conditionWording.create({ data: { patientProfileId: pid, conditionId: condition.id, recordId: rec.id, wording: 'Testmed wording' } }));
    await sys(() => prisma().profileClaim.create({ data: { patientProfileId: pid, initiatedByUserId: b.userId, phoneHmac: 'planted-hmac', codeHash: 'planted-code-hash', phoneMasked: '+91 ••••• 00001', expiresAt: new Date(Date.now() + DAY) } }));

    const data = await collectExport(prisma(), { userId: a.userId, patientProfileId: pid, includeGenetic: false, now: new Date() });
    const exported = data.records.find((r) => r.id === rec.id)!;
    expect(exported).toMatchObject({ previousVersionId: old.id, checkReminderAt: '2027-01-05T09:00:00.000Z' });
    expect(exported.pages[0]).toMatchObject({ originalFileName: 'testmed-scan.pdf' });
    expect(data.conditionWordings).toMatchObject([{ wording: 'Testmed wording' }]);
    expect(data.access.handovers).toMatchObject([{ number: '+91 ••••• 00001' }]);
    expect(JSON.stringify(data.access.handovers)).not.toMatch(/planted|initiatedBy/);

    // Rule: a genetic record left out takes its wordings and the links to it with it.
    await sys(() => prisma().healthRecord.update({ where: { id: old.id }, data: { isRestricted: true } }));
    await sys(() => prisma().healthRecord.update({ where: { id: rec.id }, data: { isRestricted: true } }));
    const without = await collectExport(prisma(), { userId: a.userId, patientProfileId: pid, includeGenetic: false, now: new Date() });
    expect(without.conditionWordings).toEqual([]);
    expect(JSON.stringify(without.records)).not.toContain(old.id);
  });
});

describe('EG-09: audit rows go a year after their subject is purged', () => {
  const purged = new Date('2025-01-10T00:00:00Z');
  const row = (userId: string, action: string, at: Date, patientProfileId?: string) =>
    sys(() => prisma().auditEvent.create({ data: { userId, action, resourceType: 'USER', resourceId: userId, patientProfileId: patientProfileId ?? null, createdAt: at } }));
  const actions = async () => (await sys(() => prisma().auditEvent.findMany({ select: { action: true } }))).map((r) => r.action).sort();

  it('keeps every row for 365 days after the purge, security events included, and then removes them all', async () => {
    const gone = crypto.randomUUID();
    const goneProfile = crypto.randomUUID();
    const child = crypto.randomUUID();
    const living = crypto.randomUUID();
    const old = new Date('2024-01-01T00:00:00Z');
    await row(gone, 'RECOVERY_CODE_USED', old);
    await row(gone, 'ACCOUNT_DELETION_REQUESTED', old);
    await row(living, 'INTAKE_RECORDED', old, goneProfile); // a manager acting on the purged profile
    await row(living, 'COURSE_UPDATED', old, child);
    await row(gone, 'DEPENDENT_PURGED', purged);
    await sys(() => prisma().auditEvent.updateMany({ where: { action: 'DEPENDENT_PURGED' }, data: { resourceId: child, patientProfileId: child } }));
    await row(gone, 'ACCOUNT_PURGED', purged, goneProfile);
    await row(living, 'RECOVERY_CODE_CREATED', old); // an account that still exists keeps its rows however old

    const at = (days: number) => new Date(purged.getTime() + days * DAY);
    expect(await sweepAudit(prisma(), at(364))).toBe(0);
    expect(await actions()).toHaveLength(7);
    expect(await sweepAudit(prisma(), at(366), 400)).toBe(0); // the period is configurable
    expect(await sweepAudit(prisma(), at(366))).toBe(6);
    expect(await actions()).toEqual(['RECOVERY_CODE_CREATED']);
    expect(await sweepAudit(prisma(), at(366))).toBe(0);
  });

  it('the purge marks the profile, and the default is 365 days', async () => {
    expect(env.AUDIT_RETENTION_DAYS).toBe(365);
    const p = await createPatient();
    await sys(() => prisma().user.update({ where: { id: p.userId }, data: { accountState: 'PENDING_DELETION', purgeAfter: new Date(Date.now() - DAY) } }));
    expect(await purgeAccount({ prisma: prisma(), purgeStorage: async () => {} }, p.userId)).toEqual({ purged: true });
    const marker = await sys(() => prisma().auditEvent.findFirstOrThrow({ where: { action: 'ACCOUNT_PURGED' } }));
    expect(marker.patientProfileId).toBe(p.patientProfileId);
  });
});
