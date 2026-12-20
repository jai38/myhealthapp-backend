import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { PrismaUploadIntentRepository } from '../src/modules/documents/upload-intent-repository.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { createPatient, useDb, type TestPatient } from './support/db.js';
import { validateProductionConfig } from '../src/config/env.js';

describe('Storage, Document Upload Security & Integrity', () => {
  let storageProvider: MemoryStorageProvider;
  useDb();
  // Trusted direct access to seed an intent. The apps below use their own scoped repositories.
  const uploadIntentRepo = asSystem(new PrismaUploadIntentRepository());
  let app: any;

  let userA: TestPatient;
  let userAToken: string;
  let userBToken: string;

  // Helper to generate a genuine valid PDF with pdf-lib
  async function createValidPdfBuffer(pageCount = 1): Promise<Buffer> {
    const pdfDoc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) {
      const page = pdfDoc.addPage([400, 600]);
      page.drawText(`Clinical document page ${i + 1}`);
    }
    const pdfBytes = await pdfDoc.save();
    return Buffer.from(pdfBytes);
  }

  beforeEach(async () => {
    userA = await createPatient();
    userAToken = userA.token;
    userBToken = (await createPatient()).token;
    storageProvider = new MemoryStorageProvider();
    app = createApp({ storageProvider });
  });


  it('generates a short-lived upload intent with opaque tenant-isolated storageKey and 15-min TTL', async () => {
    const res = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'prescription_scan.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024 * 50,
      });

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty('storageKey');
    expect(res.body.data.storageKey).toMatch(new RegExp(`^documents/${userA.patientProfileId}/[0-9a-f-]{36}$`));
    expect(res.body.data).toHaveProperty('uploadSignedUrl');
    expect(res.body.data).toHaveProperty('expiresInSeconds', 900);
  });

  it('rejects unsupported MIME types and empty files at intent creation', async () => {
    const exeRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'malicious.exe',
        mimeType: 'application/x-msdownload',
        fileSizeBytes: 1024,
      });
    expect(exeRes.status).toBe(400);
    expect(exeRes.body.error.message).toContain('Unsupported MIME type');

    const zeroRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'empty.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 0,
      });
    expect(zeroRes.status).toBe(400);
    expect(zeroRes.body.error.message).toContain('greater than 0');
  });

  it('rejects files exceeding the 15MB limit at upload intent', async () => {
    const res = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'huge_file.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 16 * 1024 * 1024, // 16 MB
      });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('exceeds 15MB limit');
  });

  it('fails closed when client attempts confirmation without uploading bytes to storage (absent upload)', async () => {
    // 1. Create upload intent
    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'missing_bytes.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
      });
    const storageKey = intentRes.body.data.storageKey;

    // 2. Client calls confirm-upload WITHOUT having uploaded bytes to storage
    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });

    // Must fail closed with 400! Zero fabricated fallback!
    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('Uploaded object not found in private storage');
  });

  it('successfully confirms upload when genuine bytes are uploaded and verified server-side', async () => {
    const validPdf = await createValidPdfBuffer(1);
    const sha256 = crypto.createHash('sha256').update(validPdf).digest('hex');

    // 1. Initialize intent
    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'valid_rx.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: validPdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    // 2. Client uploads bytes to private storage
    await storageProvider.putObjectDirect(storageKey, validPdf);

    // 3. Client confirms upload with matching SHA-256 checksum
    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
        clientChecksum: sha256,
      });

    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body.data).toHaveProperty('id');
    expect(confirmRes.body.data).toHaveProperty('patientProfileId', userA.patientProfileId);
    expect(confirmRes.body.data).toHaveProperty('sha256Checksum', sha256);
    expect(confirmRes.body.data).toHaveProperty('status', 'UPLOADED');
    expect(confirmRes.body.data).toHaveProperty('pageCount', 1);
  });

  it('rejects confirmation when client checksum does not match server-calculated SHA-256', async () => {
    const validPdf = await createValidPdfBuffer(1);

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'checksum_tamper.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: validPdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, validPdf);

    const forgedChecksum = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
        clientChecksum: forgedChecksum,
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('Integrity check failed');
  });

  it('rejects arbitrary or cross-tenant storage keys (tenant isolation and path traversal defense)', async () => {
    // User B creates an intent
    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userBToken)
      .send({
        filename: 'userB_doc.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
      });
    const userBStorageKey = intentRes.body.data.storageKey;

    // User A attempts to confirm User B's storage key
    const hijackRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey: userBStorageKey,
        mimeType: 'application/pdf',
      });
    expect(hijackRes.status).toBe(404);
    expect(hijackRes.body.error.code).toBe('NOT_FOUND');

    // Path traversal attempt
    const traversalRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey: '../../etc/passwd',
        mimeType: 'application/pdf',
      });
    expect(traversalRes.status).toBe(404);
  });

  it('rejects fake PDF headers (magic bytes %PDF followed by corrupted payload) via parser validation', async () => {
    // Buffer has magic bytes %PDF but contains invalid garbage data
    const corruptBuffer = Buffer.from('%PDF-1.4 completely invalid non-pdf binary content garbage header', 'utf-8');

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'fake_header.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: corruptBuffer.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, corruptBuffer);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('Malformed PDF document');
  });

  it('rejects PDFs exceeding maximum page limit of 10 pages', async () => {
    const hugePdf = await createValidPdfBuffer(11); // 11 pages (exceeds 10)

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'excessive_pages.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: hugePdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, hugePdf);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('exceeds maximum allowable page count of 10 pages');
  });

  it('rejects corrupt image data with fake magic bytes', async () => {
    // PNG magic bytes 89 50 4E 47 followed by random noise
    const corruptPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'fake_png.png',
        mimeType: 'image/png',
        fileSizeBytes: corruptPng.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, corruptPng);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'image/png',
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('Malformed image data');
  });

  it('allows owner to get signed preview URL and rejects unauthorized cross-user preview attempts (404 behavior)', async () => {
    const validPdf = await createValidPdfBuffer(1);

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'preview_rx.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: validPdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, validPdf);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });
    const documentId = confirmRes.body.data.id;

    // Owner (User A) requests preview -> 200
    const ownerRes = await request(app)
      .get(`/api/v1/documents/${documentId}/signed-url`)
      .set('Authorization', userAToken);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.data).toHaveProperty('signedUrl');

    // Unauthorized User B requests preview -> 404 (ID enumeration protection)
    const attackerRes = await request(app)
      .get(`/api/v1/documents/${documentId}/signed-url`)
      .set('Authorization', userBToken);
    expect(attackerRes.status).toBe(404);
  });

  it('rejects confirmation when actual stored file size mismatches declared intent size', async () => {
    const validPdf = await createValidPdfBuffer(1);
    const declaredSize = validPdf.length + 500; // Declared larger than actual

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'mismatched_size.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: declaredSize,
      });
    const storageKey = intentRes.body.data.storageKey;

    // Client uploads validPdf which is actual size, but intent declared declaredSize
    await storageProvider.putObjectDirect(storageKey, validPdf);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('File size mismatch: Declared size');
  });

  it('rejects confirmation of expired upload intent', async () => {
    const validPdf = await createValidPdfBuffer(1);

    // Create an intent with an expired date directly in the repository
    const expiredKey = `documents/${userA.patientProfileId}/00000000-0000-0000-0000-000000000001`;
    await uploadIntentRepo.createIntent({
      patientProfileId: userA.patientProfileId,
      storageKey: expiredKey,
      mimeType: 'application/pdf',
      declaredSizeBytes: validPdf.length,
      expiresAt: new Date(Date.now() - 10000), // Expired 10s ago
    });

    await storageProvider.putObjectDirect(expiredKey, validPdf);

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey: expiredKey,
        mimeType: 'application/pdf',
      });

    expect(confirmRes.status).toBe(400);
    expect(confirmRes.body.error.message).toContain('expired');
  });

  it('prevents duplicate confirmation of the same upload intent (mutual exclusion)', async () => {
    const validPdf = await createValidPdfBuffer(1);

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'double_confirm.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: validPdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, validPdf);

    // First confirmation -> 201 Created
    const firstRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });
    expect(firstRes.status).toBe(201);

    // Second confirmation on same storage key -> 400 Bad Request
    const secondRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });
    expect(secondRes.status).toBe(400);
    expect(secondRes.body.error.message).toContain('already been consumed');
  });

  it('ensures upload intent survives service reinitialization (simulating backend restart)', async () => {
    const validPdf = await createValidPdfBuffer(1);

    // 1. Create upload intent on initial app instance
    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', userAToken)
      .send({
        filename: 'restart_test.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: validPdf.length,
      });
    const storageKey = intentRes.body.data.storageKey;

    await storageProvider.putObjectDirect(storageKey, validPdf);

    // 2. Reinitialize the app: a fresh process sees the intent only because it is in Postgres
    const reinitializedApp = createApp({
      storageProvider,
      });

    // 3. Confirm upload on the restarted app instance
    const confirmRes = await request(reinitializedApp)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', userAToken)
      .send({
        storageKey,
        mimeType: 'application/pdf',
      });

    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body.data).toHaveProperty('id');
    expect(confirmRes.body.data.patientProfileId).toBe(userA.patientProfileId);
  });

  it('refuses production startup when mock auth or insecure defaults are configured (fail-closed)', () => {
    // 1. Refuse mock auth in production
    expect(() => {
      validateProductionConfig({
        PORT: 4000,
        NODE_ENV: 'production',
        API_PREFIX: '/api/v1',
        DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
        AUTH_PROVIDER: 'mock',
        JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
        JWT_EXPIRES_IN: '15m',
        CLIENT_URL: 'https://myhealthapp.com',
      } as any);
    }).toThrow(/AUTH_PROVIDER must be "node-internal" in production/);

    // 2. Refuse dev-insecure JWT secrets
    expect(() => {
      validateProductionConfig({
        PORT: 4000,
        NODE_ENV: 'production',
        API_PREFIX: '/api/v1',
        DATABASE_URL: 'postgresql://produser:securepassword@prod-db.internal:5432/myhealthapp_prod',
        AUTH_PROVIDER: 'node-internal',
        JWT_SECRET: 'dev-insecure-jwt-secret-replace-in-production-min-32-chars-long',
        JWT_EXPIRES_IN: '15m',
        CLIENT_URL: 'https://myhealthapp.com',
      } as any);
    }).toThrow(/JWT_SECRET must be at least 32 characters/);

    // 3. Refuse development-only database credentials
    expect(() => {
      validateProductionConfig({
        PORT: 4000,
        NODE_ENV: 'production',
        API_PREFIX: '/api/v1',
        DATABASE_URL: 'postgresql://healthuser:healthpassword@localhost:5432/myhealthapp_dev?schema=public',
        AUTH_PROVIDER: 'node-internal',
        JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
        JWT_EXPIRES_IN: '15m',
        CLIENT_URL: 'https://myhealthapp.com',
      } as any);
    }).toThrow(/DATABASE_URL cannot use default development credentials/);

    // 4. Refuse a local database on any port, even with other credentials
    expect(() => {
      validateProductionConfig({
        PORT: 4000,
        NODE_ENV: 'production',
        API_PREFIX: '/api/v1',
        DATABASE_URL: 'postgresql://someuser:somepassword@localhost:5433/somedb',
        AUTH_PROVIDER: 'node-internal',
        JWT_SECRET: 'a-very-long-production-jwt-secret-with-plenty-of-entropy-32chars',
        JWT_EXPIRES_IN: '15m',
        CLIENT_URL: 'https://myhealthapp.com',
      } as any);
    }).toThrow(/DATABASE_URL cannot use default development credentials/);
  });
});

