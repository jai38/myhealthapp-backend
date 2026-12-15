import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { MockAuthProviderAdapter } from '../src/modules/auth/auth-adapter.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { PrismaDocumentRepository } from '../src/modules/documents/document-repository.js';
import { createPatient, useDb, runAsSystem, sys, type TestPatient } from './support/db.js';
import { purgeAccount } from '../src/modules/account/purge.js';
import { DocumentService } from '../src/modules/documents/document-service.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';

describe('purgeAccount: what DELETE /auth/account used to do (Plan v2 Phase 10 D6)', () => {
  useDb();
  let storage: MemoryStorageProvider;
  const docRepo = new PrismaDocumentRepository();
  let A: TestPatient;
  let B: TestPatient;

  const newKey = (profile: string) => `documents/${profile}/${crypto.randomUUID()}`;
  // The purge only takes an account waiting for deletion whose date has passed (T4 claim), so each call makes it due first.
  const purge = async (userId: string, store: MemoryStorageProvider = storage) => {
    await runAsSystem(() =>
      getPrismaClient().user.updateMany({ where: { id: userId }, data: { accountState: 'PENDING_DELETION', deletionRequestedAt: new Date(Date.now() - 31 * 86_400_000), purgeAfter: new Date(Date.now() - 1000) } }),
    );
    return purgeAccount(
      { prisma: getPrismaClient(), purgeStorage: (pid) => runAsSystem(() => new DocumentService(store, docRepo).purgeByPatientProfile(pid)) },
      userId,
    );
  };

  async function seedDocument(profile: string): Promise<{ key: string; id: string }> {
    const key = newKey(profile);
    const bytes = Buffer.from('%PDF-1.4 test');
    await storage.putObject(key, profile, bytes, 'application/pdf');
    const doc = await runAsSystem(() =>
      docRepo.create({
        patientProfileId: profile,
        storageKey: key,
        originalFilename: 'x.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: bytes.length,
        sha256Checksum: crypto.createHash('sha256').update(bytes).digest('hex'),
        status: 'UPLOADED',
      }),
    );
    return { key, id: doc.id };
  }

  const docCount = (profile: string) => runAsSystem(() => docRepo.listByPatient(profile)).then((d) => d.length);
  const findDoc = (id: string) => runAsSystem(() => docRepo.findById(id));
  const userRow = (id: string) => sys(() => getPrismaClient().user.findUnique({ where: { id } }));

  beforeEach(async () => {
    A = await createPatient();
    B = await createPatient();
    storage = new MemoryStorageProvider();
  });

  it('the old immediate delete is gone: DELETE /auth/account answers 404 and deletes nothing', async () => {
    const app = createApp({ authAdapter: new MockAuthProviderAdapter(), storageProvider: storage });
    const doc = await seedDocument(A.patientProfileId);
    const res = await request(app).delete('/api/v1/auth/account').set('Authorization', A.token);
    expect(res.status).toBe(404);
    expect(await userRow(A.userId)).not.toBeNull();
    expect((await storage.checkObjectExists(doc.key, A.patientProfileId)).exists).toBe(true);
  });

  it('deletes all of the account\'s storage objects and document rows, including objects with no document row, then the account', async () => {
    const a1 = await seedDocument(A.patientProfileId);
    const a2 = await seedDocument(A.patientProfileId);
    // An uploaded object that never became a document (abandoned or rejected intent).
    const orphanKey = newKey(A.patientProfileId);
    await storage.putObject(orphanKey, A.patientProfileId, Buffer.from('%PDF-1.4 orphan'), 'application/pdf');

    expect(await purge(A.userId)).toEqual({ purged: true });

    for (const key of [a1.key, a2.key, orphanKey]) {
      expect((await storage.checkObjectExists(key, A.patientProfileId)).exists).toBe(false);
    }
    expect(await docCount(A.patientProfileId)).toBe(0);
    expect(await userRow(A.userId)).toBeNull();
  });

  it('writes one ACCOUNT_PURGED audit row (ids and a code only) that survives the cascade', async () => {
    await purge(A.userId);
    const rows = await sys(() => getPrismaClient().auditEvent.findMany({ where: { userId: A.userId } }));
    expect(rows.map((r) => ({ action: r.action, resourceType: r.resourceType, resourceId: r.resourceId }))).toEqual([
      { action: 'ACCOUNT_PURGED', resourceType: 'USER', resourceId: A.userId },
    ]);
  });

  it('never touches another patient\'s objects, documents or account', async () => {
    await seedDocument(A.patientProfileId);
    const b1 = await seedDocument(B.patientProfileId);
    // A key that merely shares a textual prefix with profile A's id must survive as well.
    const lookalikeProfile = `${A.patientProfileId}x`;
    const lookalikeKey = newKey(lookalikeProfile);
    await storage.putObject(lookalikeKey, lookalikeProfile, Buffer.from('%PDF-1.4 test'), 'application/pdf');

    expect(await purge(A.userId)).toEqual({ purged: true });

    expect((await storage.checkObjectExists(b1.key, B.patientProfileId)).exists).toBe(true);
    expect(await findDoc(b1.id)).not.toBeNull();
    expect((await storage.checkObjectExists(lookalikeKey, lookalikeProfile)).exists).toBe(true);
    expect(await userRow(B.userId)).not.toBeNull();
  });

  it('does not delete the account when the storage purge fails, so the step can be retried', async () => {
    const failing = new MemoryStorageProvider();
    failing.deleteByPrefix = async () => {
      throw new Error('storage unavailable');
    };
    await expect(purge(A.userId, failing)).rejects.toThrow('storage unavailable');
    expect(await userRow(A.userId)).not.toBeNull();
    expect(await sys(() => getPrismaClient().auditEvent.count({ where: { action: 'ACCOUNT_PURGED' } }))).toBe(0);
  });

  it('an unknown account is a no-op', async () => {
    expect(await purge(crypto.randomUUID())).toEqual({ purged: false, reason: 'NOT_FOUND' });
  });
});

describe('storage deleteByPrefix guard', () => {
  it('refuses a prefix that is not exactly the caller\'s own', async () => {
    const storage = new MemoryStorageProvider();
    await expect(storage.deleteByPrefix('documents/pat_userB/', 'pat_userA')).rejects.toThrow(/Forbidden/);
    await expect(storage.deleteByPrefix('documents/', 'pat_userA')).rejects.toThrow(/Forbidden/);
    await expect(storage.deleteByPrefix('documents/pat_userA', 'pat_userA')).rejects.toThrow(/Forbidden/);
    await expect(storage.deleteByPrefix('documents/../', '..')).rejects.toThrow(/Forbidden/);
    await expect(storage.deleteByPrefix('documents//', '')).rejects.toThrow(/Forbidden/);
  });
});
