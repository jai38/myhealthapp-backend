import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'net';
import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { S3StorageProvider } from '../src/modules/storage/storage-provider.js';
import { PrismaDocumentRepository } from '../src/modules/documents/document-repository.js';
import { PrismaUploadIntentRepository } from '../src/modules/documents/upload-intent-repository.js';
import { runAsSystem } from '../src/modules/persistence/patient-context.js';
import { getPrismaClient, checkDatabaseHealth, withRowLevelSecurity } from '../src/modules/persistence/database.js';
import { PrismaClient } from '@prisma/client';

// Helper to check if a TCP port is open locally
function isPortOpen(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let isResolved = false;

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      isResolved = true;
      socket.destroy();
      resolve(true);
    });

    socket.once('timeout', () => {
      isResolved = true;
      socket.destroy();
      resolve(false);
    });

    socket.once('error', () => {
      isResolved = true;
      socket.destroy();
      resolve(false);
    });

    socket.connect(port, host);
  });
}

// The suite's own Postgres is always up (vitest global setup); only MinIO can be missing.
const isPostgresAvailable = true;
const isMinioAvailable = await isPortOpen('localhost', 9000, 800);

describe.skipIf(!isPostgresAvailable || !isMinioAvailable)(
  'Durable PostgreSQL and MinIO Integration Suite',
  () => {
    let prisma: PrismaClient;
    let docRepo: PrismaDocumentRepository;
    let intentRepo: PrismaUploadIntentRepository;
    let s3Provider: S3StorageProvider;

    const testRunId = crypto.randomUUID();
    const testUserId = crypto.randomUUID();
    const testPatientProfileId = crypto.randomUUID();
    const testDocumentId = crypto.randomUUID();
    const testKeyUuid = crypto.randomUUID();
    const testStorageKey = `documents/${testPatientProfileId}/${testKeyUuid}`;

    // These tests call repositories and Prisma directly, as trusted code (no request, so no patient scope).
    const sysIt = (name: string, fn: () => Promise<void>) => it(name, () => runAsSystem(fn));

    beforeAll(async () => {
      prisma = getPrismaClient();
      docRepo = new PrismaDocumentRepository(prisma);
      intentRepo = new PrismaUploadIntentRepository(prisma);
      s3Provider = new S3StorageProvider(intentRepo, {
        endpoint: 'http://localhost:9000',
        bucket: 'myhealthapp-documents',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadminpassword',
      });
    });

    afterAll(() => runAsSystem(async () => {
      // Reliable cleanup of isolated test data in reverse relation order
      try {
        await prisma.timelineEvent.deleteMany({ where: { patientProfileId: testPatientProfileId } });
        await prisma.prescriptionItem.deleteMany({ where: { sourceDocumentId: testDocumentId } });
        await prisma.prescription.deleteMany({ where: { patientProfileId: testPatientProfileId } });
        await prisma.uploadIntent.deleteMany({ where: { patientProfileId: testPatientProfileId } });
        await prisma.document.deleteMany({ where: { patientProfileId: testPatientProfileId } });
        await prisma.patientProfile.deleteMany({ where: { id: testPatientProfileId } });
        await prisma.user.deleteMany({ where: { id: testUserId } });
        await s3Provider.deleteObject(testStorageKey, testPatientProfileId).catch(() => {});
      } catch (err) {
        console.warn('Integration test cleanup warning:', err);
      }
    }));

    sysIt('applies migrations to clean database and creates test patient and document records', async () => {
      const health = await checkDatabaseHealth();
      expect(health.isConnected).toBe(true);

      // Create test user and patient profile
      const user = await prisma.user.create({
        data: {
          id: testUserId,
          email: `test-integ-${testRunId}@example.com`,
          isVerified: true,
        },
      });
      expect(user.id).toBe(testUserId);

      const profile = await prisma.patientProfile.create({
        data: {
          id: testPatientProfileId,
          userId: testUserId,
          fullName: 'Postgres Integration Patient',
        },
      });
      expect(profile.id).toBe(testPatientProfileId);

      // Create initial document record
      const doc = await docRepo.create({
        id: testDocumentId,
        patientProfileId: testPatientProfileId,
        storageKey: testStorageKey,
        originalFilename: 'rx-integ-test.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        sha256Checksum: 'dummy-sha256-checksum',
        status: 'UPLOADED',
      });
      expect(doc.id).toBe(testDocumentId);
      expect(doc.status).toBe('UPLOADED');
    });

    sysIt('exercises actual MinIO direct upload, server-side verification, and cleanup', async () => {
      // 1. Generate genuine PDF buffer
      const pdfDoc = await PDFDocument.create();
      const page = pdfDoc.addPage([400, 600]);
      page.drawText('Live MinIO Integration Test Document');
      const pdfBytes = await pdfDoc.save();
      const pdfBuffer = Buffer.from(pdfBytes);

      // 2. Create durable upload intent in PostgreSQL
      const intent = await s3Provider.createUploadIntent({
        patientProfileId: testPatientProfileId,
        filename: 'live-minio-test.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: pdfBuffer.length,
      });

      expect(intent.storageKey).toBeDefined();
      expect(intent.uploadSignedUrl).toContain(':9000');

      // Verify intent exists in PostgreSQL
      const savedIntent = await intentRepo.getIntent(intent.storageKey);
      expect(savedIntent).not.toBeNull();
      expect(savedIntent!.consumed).toBe(false);
      expect(savedIntent!.declaredSizeBytes).toBe(pdfBuffer.length);

      // 3. Client direct PUT to MinIO signed URL
      const putRes = await fetch(intent.uploadSignedUrl, {
        method: 'PUT',
        // M2: the headers the link was signed with (content type, and "only if the object does not exist yet").
        headers: intent.uploadHeaders,
        body: pdfBuffer,
      });
      expect(putRes.ok).toBe(true);

      // M2: the link is single-use. A second PUT to it, with other bytes, is refused and the stored file is untouched.
      const again = await fetch(intent.uploadSignedUrl, { method: 'PUT', headers: intent.uploadHeaders, body: Buffer.from('swapped after upload') });
      expect(again.status).toBe(412);
      // And a PUT with a different content type does not match the signature.
      const wrongType = await fetch(intent.uploadSignedUrl, { method: 'PUT', headers: { 'Content-Type': 'text/html', 'If-None-Match': '*' }, body: Buffer.from('<html>') });
      expect(wrongType.ok).toBe(false);

      // 4. Server-side verification and finalize
      const metadata = await s3Provider.verifyAndFinalizeUpload(
        intent.storageKey,
        testPatientProfileId,
        'application/pdf'
      );

      expect(metadata.storageKey).toBe(intent.storageKey);
      expect(metadata.fileSizeBytes).toBe(pdfBuffer.length);
      expect(metadata.sha256Checksum).toBe(
        crypto.createHash('sha256').update(pdfBuffer).digest('hex')
      );

      // Verify intent is marked consumed in PostgreSQL
      const consumedIntent = await intentRepo.getIntent(intent.storageKey);
      expect(consumedIntent!.consumed).toBe(true);

      // 5. Clean up MinIO object
      await s3Provider.deleteObject(intent.storageKey, testPatientProfileId);
    });
  }
);
