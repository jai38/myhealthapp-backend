import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { sweepOrphans, ORPHAN_GRACE_HOURS } from '../src/modules/account/retention-sweep.js';
import { sys, useDb, type TestPatient } from './support/db.js';
import { buildWorld, uploadDocument, API, type World } from './invariants/helpers.js';

// Backend review M4: unconfirmed upload intents and unreferenced documents, with their stored objects. Synthetic data only.

useDb();
const HOUR = 3_600_000;
const prisma = () => getPrismaClient();

describe('M4: orphan sweep (upload intents and unreferenced documents)', () => {
  let w: World;
  const sweep = (now: Date, deleteObject?: (pid: string, key: string) => Promise<void>) =>
    sweepOrphans({ prisma: prisma(), deleteObject: deleteObject ?? ((pid, key) => w.storage.deleteObject(key, pid)), now: () => now });
  const stored = (p: TestPatient, key: string) => w.storage.checkObjectExists(key, p.patientProfileId).then((r) => r.exists);

  /** An intent the person never confirmed, with its object already uploaded. */
  async function openIntent(p: TestPatient): Promise<{ id: string; storageKey: string }> {
    const intent = await request(w.app).post(`${API}/documents/upload-intent`).set('Authorization', p.token).send({ filename: 'x.pdf', mimeType: 'application/pdf', fileSizeBytes: 20 });
    expect(intent.status).toBe(200);
    const storageKey = intent.body.data.storageKey as string;
    await w.storage.putObject(storageKey, p.patientProfileId, Buffer.from('%PDF-1.4 testmed'), 'application/pdf');
    const row = await sys(() => prisma().uploadIntent.findUniqueOrThrow({ where: { storageKey } }));
    return { id: row.id, storageKey };
  }
  const makeRecord = async (p: TestPatient, documentId: string) => {
    const res = await request(w.app).post(`${API}/records`).set('Authorization', p.token).send({ documentIds: [documentId] });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  beforeEach(async () => {
    w = await buildWorld();
  });

  it('keeps an unconfirmed intent for 24 hours, then deletes its object and row, with an id-only audit row', async () => {
    const i = await openIntent(w.A);
    const created = (await sys(() => prisma().uploadIntent.findUniqueOrThrow({ where: { id: i.id } }))).createdAt;
    const early = await sweep(new Date(created.getTime() + (ORPHAN_GRACE_HOURS - 1) * HOUR));
    expect(early).toMatchObject({ intentsPurged: 0, documentsPurged: 0, failures: 0 });
    expect(await stored(w.A, i.storageKey)).toBe(true);

    const late = await sweep(new Date(created.getTime() + (ORPHAN_GRACE_HOURS + 1) * HOUR));
    expect(late).toMatchObject({ intentsPurged: 1, failures: 0 });
    expect(await stored(w.A, i.storageKey)).toBe(false);
    expect(await sys(() => prisma().uploadIntent.count({ where: { id: i.id } }))).toBe(0);
    const audit = await sys(() => prisma().auditEvent.findMany({ where: { action: 'UPLOAD_INTENT_PURGED', resourceId: i.id } }));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('x.pdf');
  });

  it('deletes a confirmed document that no record or prescription uses, and keeps one that is used', async () => {
    const used = await uploadDocument(w, w.A, 'used.pdf');
    await makeRecord(w.A, used.documentId);
    const lonely = await uploadDocument(w, w.A, 'lonely.pdf');
    const later = new Date(Date.now() + (ORPHAN_GRACE_HOURS + 1) * HOUR);

    const none = await sweep(new Date(Date.now() + HOUR));
    expect(none.documentsPurged).toBe(0);
    const res = await sweep(later);
    expect(res).toMatchObject({ documentsPurged: 1, failures: 0 });
    expect(await stored(w.A, lonely.storageKey)).toBe(false);
    expect(await sys(() => prisma().document.count({ where: { id: lonely.documentId } }))).toBe(0);
    expect(await stored(w.A, used.storageKey)).toBe(true);
    expect(await sys(() => prisma().document.count({ where: { id: used.documentId } }))).toBe(1);
    expect(await sys(() => prisma().auditEvent.count({ where: { action: 'DOCUMENT_ORPHAN_PURGED', resourceId: lonely.documentId } }))).toBe(1);
  });

  it('keeps a document of a deleted record that is not yet due (its page row still points at it)', async () => {
    const d = await uploadDocument(w, w.A);
    const recordId = await makeRecord(w.A, d.documentId);
    expect((await request(w.app).delete(`${API}/records/${recordId}`).set('Authorization', w.A.token)).status).toBe(204);
    const res = await sweep(new Date(Date.now() + 5 * 24 * HOUR));
    expect(res.documentsPurged).toBe(0);
    expect(await stored(w.A, d.storageKey)).toBe(true);
  });

  it("fails closed: a delete that is refused leaves the row for the next run and counts the failure; the other patient's files are untouched", async () => {
    const a = await openIntent(w.A);
    const b = await openIntent(w.B);
    const later = new Date(Date.now() + 48 * HOUR);
    const res = await sweep(later, async (pid, key) => {
      if (pid === w.A.patientProfileId) throw new Error('refused');
      await w.storage.deleteObject(key, pid);
    });
    expect(res.failures).toBe(1);
    expect(res.intentsPurged).toBe(1);
    expect(await sys(() => prisma().uploadIntent.count({ where: { id: a.id } }))).toBe(1);
    expect(await stored(w.A, a.storageKey)).toBe(true);
    expect(await stored(w.B, b.storageKey)).toBe(false);
  });

  it('the real storage key check refuses a key that is not the patient\'s own, and the intent stays', async () => {
    const a = await openIntent(w.A);
    // Point the intent at B's prefix: the provider refuses it, nothing is deleted.
    await sys(() => prisma().uploadIntent.update({ where: { id: a.id }, data: { storageKey: `documents/${w.B.patientProfileId}/00000000-0000-4000-8000-000000000001` } }));
    const res = await sweep(new Date(Date.now() + 48 * HOUR));
    expect(res.failures).toBe(1);
    expect(await sys(() => prisma().uploadIntent.count({ where: { id: a.id } }))).toBe(1);
  });

  it('is idempotent: a second run finds nothing', async () => {
    await openIntent(w.A);
    await uploadDocument(w, w.A, 'lonely.pdf');
    const later = new Date(Date.now() + 48 * HOUR);
    const first = await sweep(later);
    expect(first.intentsPurged + first.documentsPurged).toBeGreaterThan(0);
    expect(await sweep(later)).toEqual({ intentsPurged: 0, documentsPurged: 0, failures: 0 });
  });
});
