import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { createPatient, useDb, type TestPatient } from './support/db.js';

describe('Phase 6 End-to-End Validation: Complete Patient Workflow & Release Readiness', () => {
  useDb();
  let app: any;
  let storageProvider: MemoryStorageProvider;

  let patientA: string;
  let patientB: string;
  let tokenA: string;
  let tokenB: string;

  async function createValidPdf(pages = 1): Promise<Buffer> {
    const pdfDoc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) {
      const page = pdfDoc.addPage([500, 700]);
      page.drawText(`Doctor Prescription Note - Page ${i + 1}`);
    }
    return Buffer.from(await pdfDoc.save());
  }

  beforeEach(async () => {
    const A: TestPatient = await createPatient();
    const B: TestPatient = await createPatient();
    patientA = A.patientProfileId;
    patientB = B.patientProfileId;
    tokenA = A.token;
    tokenB = B.token;
    storageProvider = new MemoryStorageProvider();
    app = createApp({ storageProvider, readingProvider: new MockReadingProvider() });
  });

  it('executes full sequential patient journey: Upload -> Reading draft -> Check -> Save -> Medications', async () => {
    // -------------------------------------------------------------
    // WORKFLOW A: Prescription Upload & Confirmation
    // -------------------------------------------------------------
    // 1. Generate valid PDF bytes
    const pdfBytes = await createValidPdf(1);
    const checksum = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    // 2. Request pre-signed upload intent with declared size
    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', tokenA)
      .send({
        filename: 'dr_sharma_rx.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: pdfBytes.length,
      });
    expect(intentRes.status).toBe(200);
    const { storageKey } = intentRes.body.data;
    expect(storageKey).toContain(`documents/${patientA}/`);

    // 3. Client uploads genuine PDF bytes directly to storage key
    await storageProvider.putObject(storageKey, patientA, pdfBytes, 'application/pdf');

    // 4. Confirm upload server-side
    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', tokenA)
      .send({
        storageKey,
        clientChecksum: checksum,
      });
    expect(confirmRes.status).toBe(201);
    const documentId = confirmRes.body.data.id;
    expect(confirmRes.body.data.status).toBe('UPLOADED');

    // 5. Make a record; the reading starts on its own and stays a draft
    const recordRes = await request(app)
      .post('/api/v1/records')
      .set('Authorization', tokenA)
      .send({ documentIds: [documentId] });
    expect(recordRes.status).toBe(201);
    const recordId = recordRes.body.data.id;
    await app.locals.readingService.idle();

    // CRITICAL SAFETY CHECK: the unreviewed reading does NOT appear in the timeline or medicines
    const preConfirmTimeline = await request(app).get('/api/v1/timeline').set('Authorization', tokenA);
    expect(preConfirmTimeline.status).toBe(200);
    expect(preConfirmTimeline.body.data.length).toBe(0);
    const draft = await request(app).get(`/api/v1/records/${recordId}/reading`).set('Authorization', tokenA);
    expect(draft.status).toBe(200);
    expect(draft.body.data.readingStatus).toBe('read');
    expect(draft.body.data.verificationStatus).toBe('unverified');

    // 6. Explicit patient review: confirm the type, then each item (an unclear value is marked unable to verify)
    const typeRes = await request(app).post(`/api/v1/records/${recordId}/type`).set('Authorization', tokenA).send({ type: 'prescription' });
    expect(typeRes.status).toBe(200);
    for (const item of draft.body.data.items) {
      const c = await request(app).post(`/api/v1/records/${recordId}/reading/items/${item.id}/confirm`).set('Authorization', tokenA).send({});
      if (c.status === 400) {
        const u = await request(app).post(`/api/v1/records/${recordId}/reading/items/${item.id}/unable`).set('Authorization', tokenA).send({});
        expect(u.status).toBe(200);
      } else expect(c.status).toBe(200);
    }
    const saveRes = await request(app).post(`/api/v1/records/${recordId}/save`).set('Authorization', tokenA).send({ nameDecision: 'mine' });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.data.saved).toBe(true);
    const detail = await request(app).get(`/api/v1/records/${recordId}`).set('Authorization', tokenA);
    // One unclear value was marked unable to verify, so the record is only partly verified.
    expect(detail.body.data.verificationStatus).toBe('partially_verified');

    // -------------------------------------------------------------
    // WORKFLOW B: saving a record never creates timeline events or medicines by itself
    // -------------------------------------------------------------
    const timelineRes = await request(app).get('/api/v1/timeline').set('Authorization', tokenA);
    expect(timelineRes.body.data.length).toBe(0);
    expect((await request(app).get('/api/v1/courses?tab=scheduled').set('Authorization', tokenA)).body.data.counts).toEqual({ scheduled: 0, paused: 0, history: 0 });

    // -------------------------------------------------------------
    // WORKFLOW C: Medication Lifecycle & Dose Tracking (the patient adds the medicine)
    // -------------------------------------------------------------
    const created = await request(app)
      .post('/api/v1/courses')
      .set('Authorization', tokenA)
      // 00:00 has always passed, so the dose marked Taken below is never in the future, whatever the time of day.
      .send({ kind: 'medicine', nameAsWritten: 'Tab Testmed A 500 mg', instructions: 'Take after meals', schedule: { times: ['00:00', '20:00'] } });
    expect(created.status).toBe(201);
    const med = created.body.data;
    expect(med.status).toBe('ACTIVE');
    expect(med.instructions).toBe('Take after meals');
    expect(med.schedule.times).toEqual(['00:00', '20:00']);

    // 10. The person marks a dose taken (the only way it becomes Taken)
    const today = await request(app).get('/api/v1/today').set('Authorization', tokenA);
    expect(today.status).toBe(200);
    expect(today.body.data.hero.total).toBe(2);
    expect(today.body.data.hero.taken).toBe(0);
    const firstDose = today.body.data.groups[0].doses[0];
    expect(firstDose.status).not.toBe('TAKEN');
    const actionRes = await request(app)
      .post(`/api/v1/courses/${med.id}/intakes`)
      .set('Authorization', tokenA)
      .send({ status: 'taken', scheduledDate: firstDose.scheduledDate, scheduledTime: firstDose.scheduledTime });
    expect(actionRes.status).toBe(201);
    expect(actionRes.body.data.dose.status).toBe('TAKEN');

    const after = await request(app).get('/api/v1/today').set('Authorization', tokenA);
    expect(after.body.data.hero.taken).toBe(1);
  });

  it('strictly enforces cross-patient IDOR boundaries across all endpoints', async () => {
    // Patient A creates an upload and confirms a prescription
    const pdfBytes = await createValidPdf(1);
    const checksum = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    const intentRes = await request(app)
      .post('/api/v1/documents/upload-intent')
      .set('Authorization', tokenA)
      .send({ filename: 'a.pdf', mimeType: 'application/pdf', fileSizeBytes: pdfBytes.length });
    expect(intentRes.status).toBe(200);
    const { storageKey } = intentRes.body.data;

    await storageProvider.putObject(storageKey, patientA, pdfBytes, 'application/pdf');

    const confirmRes = await request(app)
      .post('/api/v1/documents/confirm-upload')
      .set('Authorization', tokenA)
      .send({ storageKey, clientChecksum: checksum });
    expect(confirmRes.status).toBe(201);
    const docAId = confirmRes.body.data.id;

    // 1. Patient B attempts to preview Patient A document -> 404
    const idorDoc = await request(app)
      .get(`/api/v1/documents/${docAId}/preview-url`)
      .set('Authorization', tokenB);
    expect(idorDoc.status).toBe(404);

    // Patient A makes a record and its reading; Patient B cannot see or touch either
    const recRes = await request(app).post('/api/v1/records').set('Authorization', tokenA).send({ documentIds: [docAId] });
    expect(recRes.status).toBe(201);
    await app.locals.readingService.idle();
    const idorReading = await request(app).get(`/api/v1/records/${recRes.body.data.id}/reading`).set('Authorization', tokenB);
    expect(idorReading.status).toBe(404);
    const idorSave = await request(app).post(`/api/v1/records/${recRes.body.data.id}/save`).set('Authorization', tokenB).send({});
    expect(idorSave.status).toBe(404);

    // 3. Patient B views timeline -> empty (isolated)
    const idorTimeline = await request(app)
      .get('/api/v1/timeline')
      .set('Authorization', tokenB);
    expect(idorTimeline.status).toBe(200);
    expect(idorTimeline.body.data.length).toBe(0);

    // 4. Patient B views medications -> empty (isolated)
    const idorMeds = await request(app)
      .get('/api/v1/courses?tab=scheduled')
      .set('Authorization', tokenB);
    expect(idorMeds.status).toBe(200);
    expect(idorMeds.body.data.courses).toEqual([]);

  });
});
