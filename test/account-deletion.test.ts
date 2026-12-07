import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { MockAuthProviderAdapter } from '../src/modules/auth/auth-adapter.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { PrismaDocumentRepository } from '../src/modules/documents/document-repository.js';
import { createPatient, useDb, runAsSystem, type TestPatient } from './support/db.js';

describe('DELETE /auth/account - storage and document scope', () => {
  useDb();
  let storage: MemoryStorageProvider;
  const docRepo = new PrismaDocumentRepository();
  let app: ReturnType<typeof createApp>;
  let A: TestPatient;
  let B: TestPatient;

  const newKey = (profile: string) => `documents/${profile}/${crypto.randomUUID()}`;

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

  beforeEach(async () => {
    A = await createPatient();
    B = await createPatient();
    storage = new MemoryStorageProvider();
    app = createApp({ authAdapter: new MockAuthProviderAdapter(), storageProvider: storage });
  });

  it('requires authentication', async () => {
    const res = await request(app).delete('/api/v1/auth/account');
    expect(res.status).toBe(401);
  });

  it('deletes all of the caller\'s storage objects and document rows, including objects with no document row', async () => {
    const a1 = await seedDocument(A.patientProfileId);
    const a2 = await seedDocument(A.patientProfileId);
    // An uploaded object that never became a document (abandoned or rejected intent).
    const orphanKey = newKey(A.patientProfileId);
    await storage.putObject(orphanKey, A.patientProfileId, Buffer.from('%PDF-1.4 orphan'), 'application/pdf');

    const res = await request(app).delete('/api/v1/auth/account').set('Authorization', A.token);
    expect(res.status).toBe(200);

    for (const key of [a1.key, a2.key, orphanKey]) {
      expect((await storage.checkObjectExists(key, A.patientProfileId)).exists).toBe(false);
    }
    expect(await docCount(A.patientProfileId)).toBe(0);
  });

  it('never touches another patient\'s objects or documents', async () => {
    await seedDocument(A.patientProfileId);
    const b1 = await seedDocument(B.patientProfileId);
    // A key that merely shares a textual prefix with profile A's id must survive as well.
    const lookalikeProfile = `${A.patientProfileId}x`;
    const lookalikeKey = newKey(lookalikeProfile);
    await storage.putObject(lookalikeKey, lookalikeProfile, Buffer.from('%PDF-1.4 test'), 'application/pdf');

    const res = await request(app).delete('/api/v1/auth/account').set('Authorization', A.token);
    expect(res.status).toBe(200);

    expect((await storage.checkObjectExists(b1.key, B.patientProfileId)).exists).toBe(true);
    expect(await findDoc(b1.id)).not.toBeNull();
    expect((await storage.checkObjectExists(lookalikeKey, lookalikeProfile)).exists).toBe(true);
  });

  it('ignores any identifier in the request: only the token decides what is deleted', async () => {
    await seedDocument(A.patientProfileId);
    const b1 = await seedDocument(B.patientProfileId);

    const res = await request(app)
      .delete(`/api/v1/auth/account?patientProfileId=${B.patientProfileId}`)
      .set('Authorization', A.token)
      .send({ patientProfileId: B.patientProfileId, userId: B.userId });
    expect(res.status).toBe(200);

    expect((await storage.checkObjectExists(b1.key, B.patientProfileId)).exists).toBe(true);
    expect(await findDoc(b1.id)).not.toBeNull();
  });

  it('does not delete the account when the storage purge fails, so the request can be retried', async () => {
    let deleted = false;
    class Adapter extends MockAuthProviderAdapter {
      async deleteAccount(userId: string): Promise<void> {
        deleted = true;
        return super.deleteAccount(userId);
      }
    }
    const failing = new MemoryStorageProvider();
    failing.deleteByPrefix = async () => {
      throw new Error('storage unavailable');
    };
    const failingApp = createApp({ authAdapter: new Adapter(), storageProvider: failing });

    const res = await request(failingApp).delete('/api/v1/auth/account').set('Authorization', A.token);
    expect(res.status).toBe(500);
    expect(deleted).toBe(false);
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
