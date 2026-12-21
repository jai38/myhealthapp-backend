import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { MemoryExportStore, exportKey } from '../src/modules/account/export/export-store.js';
import { runPurge, emfLine, type PurgeRunResult } from '../src/modules/account/purge-runner.js';
import type { ExportService } from '../src/modules/account/export/service.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { uploadDocument, type World } from './invariants/helpers.js';

// Plan v2 Phase 10 T4: the purge job (D10). Synthetic data only.

useDb();

const DAY = 86_400_000;

interface Ctx extends World {
  exports: MemoryExportStore;
  logs: string[];
  metrics: string[];
  run: () => Promise<PurgeRunResult>;
}

async function build(): Promise<Ctx> {
  const A = await createPatient();
  const B = await createPatient({ fullName: 'Ravi Test' });
  const storage = new MemoryStorageProvider();
  const exports = new MemoryExportStore();
  const app = createApp({ storageProvider: storage, readingProvider: new MockReadingProvider(), exportStore: exports });
  const logs: string[] = [];
  const metrics: string[] = [];
  const exportService = app.locals.exportService as ExportService;
  const run = () =>
    runPurge({
      prisma: getPrismaClient(),
      purgeStorage: async (pid) => {
        await storage.deleteByPrefix(`documents/${pid}/`, pid);
        await exports.deleteAll(pid);
      },
      expireExports: () => exportService.expireAllDue(),
      deleteObject: async (pid, key) => storage.deleteObject(key, pid),
      environment: 'test',
      log: (l) => logs.push(l),
      emit: (l) => metrics.push(l),
    });
  return { app, storage, A, B, exports, logs, metrics, run, revokeAccess: async () => {}, grantAccess: async () => {} };
}

async function pending(p: TestPatient, purgeAfter: Date) {
  await sys(() => getPrismaClient().user.update({ where: { id: p.userId }, data: { accountState: 'PENDING_DELETION', deletionRequestedAt: new Date(purgeAfter.getTime() - 30 * DAY), purgeAfter } }));
}

async function storedExport(c: Ctx, p: TestPatient, status: 'ready' | 'expired' = 'ready', expiresAt = new Date(Date.now() + 7 * DAY)) {
  const id = crypto.randomUUID();
  const key = exportKey(p.patientProfileId, id);
  await sys(() => getPrismaClient().dataExport.create({ data: { id, patientProfileId: p.patientProfileId, userId: p.userId, status, storageKey: key, readyAt: new Date(), expiresAt } }));
  await c.exports.put(key, p.patientProfileId, Readable.from([Buffer.from('zip')]));
  return { id, key };
}

const keysOf = (c: Ctx, pid: string) => ({
  docs: [...(c.storage as unknown as { objects: Map<string, unknown> }).objects.keys()].filter((k) => k.startsWith(`documents/${pid}/`)),
  exports: [...c.exports.objects.keys()].filter((k) => k.startsWith(`exports/${pid}/`)),
});

describe('Phase 10 T4: purge job', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await build();
  });

  it('removes a due account: rows, documents/<pid>/ and exports/<pid>/, and keeps the ACCOUNT_PURGED audit row', async () => {
    await uploadDocument(c, c.A);
    await storedExport(c, c.A);
    await pending(c.A, new Date(Date.now() - 1000));
    expect(keysOf(c, c.A.patientProfileId).docs.length).toBe(1);

    const out = await c.run();
    expect(out).toMatchObject({ purged: 1, failures: 0, exportsExpired: 0 });
    const prisma = getPrismaClient();
    expect(await sys(() => prisma.user.findUnique({ where: { id: c.A.userId } }))).toBeNull();
    expect(await sys(() => prisma.patientProfile.findUnique({ where: { id: c.A.patientProfileId } }))).toBeNull();
    expect(await sys(() => prisma.document.count({ where: { patientProfileId: c.A.patientProfileId } }))).toBe(0);
    expect(await sys(() => prisma.dataExport.count({ where: { patientProfileId: c.A.patientProfileId } }))).toBe(0);
    expect(keysOf(c, c.A.patientProfileId)).toEqual({ docs: [], exports: [] });
    const audit = await sys(() => prisma.auditEvent.findMany({ where: { userId: c.A.userId, action: 'ACCOUNT_PURGED' } }));
    expect(audit).toHaveLength(1);
  });

  it('leaves a not-yet-due account and an active one untouched', async () => {
    await uploadDocument(c, c.A);
    await uploadDocument(c, c.B);
    await pending(c.A, new Date(Date.now() + 5 * DAY));
    const out = await c.run();
    expect(out.purged).toBe(0);
    expect(await sys(() => getPrismaClient().user.count({ where: { id: { in: [c.A.userId, c.B.userId] } } }))).toBe(2);
    expect(keysOf(c, c.A.patientProfileId).docs.length).toBe(1);
    expect(keysOf(c, c.B.patientProfileId).docs.length).toBe(1);
  });

  it("never touches another patient's objects", async () => {
    await uploadDocument(c, c.A);
    await uploadDocument(c, c.B);
    await storedExport(c, c.B);
    await pending(c.A, new Date(Date.now() - DAY));
    await c.run();
    expect(keysOf(c, c.B.patientProfileId).docs.length).toBe(1);
    expect(keysOf(c, c.B.patientProfileId).exports.length).toBe(1);
  });

  it('keeps the account pending and counts a failure when storage fails, then finishes on the next run', async () => {
    await uploadDocument(c, c.A);
    await storedExport(c, c.A);
    await pending(c.A, new Date(Date.now() - DAY));
    c.exports.failDeleteAll = true;
    const first = await c.run();
    expect(first).toMatchObject({ purged: 0, failures: 1, exportsExpired: 0 });
    const still = await sys(() => getPrismaClient().user.findUnique({ where: { id: c.A.userId } }));
    expect(still?.accountState).toBe('PENDING_DELETION');
    expect(JSON.parse(c.metrics.at(-1)!).PurgeFailures).toBe(1);

    c.exports.failDeleteAll = false;
    expect((await c.run()).purged).toBe(1);
  });

  it('never purges an account restored during the run, and a restore after the claim finds nothing', async () => {
    await uploadDocument(c, c.A);
    await pending(c.A, new Date(Date.now() - 1000));
    const prisma = getPrismaClient();
    // The restore path's own update: it succeeds only while purge_after is still ahead of the time it read.
    const restore = (at: Date) =>
      sys(() => prisma.user.updateMany({ where: { id: c.A.userId, accountState: 'PENDING_DELETION', purgeAfter: { gt: at } }, data: { accountState: 'ACTIVE', purgeAfter: null } }));
    const beforeDeadline = new Date(Date.now() - 60_000);
    let restoredDuringPurge = -1;
    const run = await runPurge({
      prisma,
      purgeStorage: async () => {
        // A restore that read the clock before the deadline lands while the files are being deleted.
        restoredDuringPurge = (await restore(beforeDeadline)).count;
      },
      expireExports: async () => 0,
      environment: 'test',
      log: () => {},
      emit: () => {},
    });
    expect(restoredDuringPurge).toBe(0);
    expect(run.purged).toBe(1);

    // The other order: the restore commits first, so the purge leaves the account and its files alone.
    await uploadDocument(c, c.B);
    await pending(c.B, new Date(Date.now() - 1000));
    await sys(() => prisma.user.update({ where: { id: c.B.userId }, data: { accountState: 'ACTIVE', purgeAfter: null } }));
    expect((await c.run()).purged).toBe(0);
    expect(keysOf(c, c.B.patientProfileId).docs.length).toBe(1);
  });

  it('is a no-op the second time', async () => {
    await pending(c.A, new Date(Date.now() - DAY));
    expect((await c.run()).purged).toBe(1);
    expect(await c.run()).toMatchObject({ purged: 0, failures: 0, exportsExpired: 0 });
  });

  it('purges oldest first, one at a time, and carries on past a failure', async () => {
    await pending(c.A, new Date(Date.now() - 3 * DAY));
    await pending(c.B, new Date(Date.now() - DAY));
    await storedExport(c, c.A);
    let calls = 0;
    const out = await runPurge({
      prisma: getPrismaClient(),
      purgeStorage: async (pid) => {
        calls += 1;
        if (pid === c.A.patientProfileId) throw new Error('storage down');
      },
      expireExports: async () => 0,
      log: () => {},
      emit: () => {},
    });
    expect(calls).toBe(2);
    expect(out).toMatchObject({ purged: 1, failures: 1, exportsExpired: 0 });
  });

  it('expires ready exports past their 7 days, deleting the object', async () => {
    const old = await storedExport(c, c.B, 'ready', new Date(Date.now() - 1000));
    const fresh = await storedExport(c, c.B);
    const out = await c.run();
    expect(out.exportsExpired).toBe(1);
    expect(c.exports.read(old.key)).toBeUndefined();
    expect(c.exports.read(fresh.key)).toBeDefined();
    const row = await sys(() => getPrismaClient().dataExport.findUniqueOrThrow({ where: { id: old.id } }));
    expect(row.status).toBe('expired');
  });

  it('logs user ids and counts only, and writes one EMF metric line (rule 8)', async () => {
    await pending(c.A, new Date(Date.now() - DAY));
    await c.run();
    for (const l of c.logs) expect(l).toMatch(/^purge (user [0-9a-f-]{36} (purged|failed)|run done purged=\d+ failures=\d+ exportsExpired=\d+ recordsPurged=\d+ itemsPurged=\d+ intentsPurged=\d+ orphanDocsPurged=\d+|export expiry failed)$/);
    const m = JSON.parse(c.metrics[0]!);
    expect(m._aws.CloudWatchMetrics[0].Namespace).toBe('Ayoreni/Jobs');
    expect(m._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Environment']]);
    expect(m).toMatchObject({ Environment: 'test', PurgeAccountsPurged: 1, PurgeFailures: 0, ExportsExpired: 0 });
  });

  it('the API exposes the same run for its start-and-hourly runner', async () => {
    await pending(c.A, new Date(Date.now() - DAY));
    const out = (await (c.app.locals.runPurge as () => Promise<PurgeRunResult>)()) as PurgeRunResult;
    expect(out.purged).toBe(1);
  });
});

describe('Phase 10 T4: the scheduled job entry point', () => {
  it('exits 0 with PurgeSkippedNoDatabase when the database cannot be reached', () => {
    const root = path.resolve(__dirname, '..');
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/jobs/purge.ts'], {
      cwd: root,
      // H2: a task with a DEPLOYMENT_ENV is production, so this runs with a valid dev-deployment configuration whose database host does not exist.
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'dev',
        DATABASE_URL: 'postgresql://nobody:nothing@database.invalid:5432/none?schema=dev',
        JWT_SECRET: 'a-test-only-secret-that-is-long-enough-for-the-production-check-0001',
        OTP_HMAC_SECRET: 'a-test-only-hmac-secret-that-is-long-enough-for-the-production-check',
        STORAGE_PROVIDER: 's3',
        STORAGE_BUCKET: 'ayoreni-documents-dev',
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const line = r.stdout.split('\n').find((l) => l.includes('PurgeSkippedNoDatabase'));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ Environment: 'dev', PurgeSkippedNoDatabase: 1 });
  });

  it('emfLine names every metric with a Count unit', () => {
    const l = JSON.parse(emfLine('dev', { A: 1, B: 2 }, new Date(0)));
    expect(l._aws).toEqual({ Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'Ayoreni/Jobs', Dimensions: [['Environment']], Metrics: [{ Name: 'A', Unit: 'Count' }, { Name: 'B', Unit: 'Count' }] }] });
  });
});
