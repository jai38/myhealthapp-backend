/**
 * Invariant 1: never trust a client-supplied patientProfileId. Identity is derived from the
 * verified token only. User B sends User A's patientProfileId in the body, query string and
 * headers of reads and writes; nothing may be read from, or written to, User A's records.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { useDb } from '../support/db.js';
import {
  API,
  buildWorld,
  seedPatientA,
  uploadDocument,
  reviewBody,
  type PatientAResources,
  type World,
} from './helpers.js';

describe('Invariant: a client-supplied patientProfileId is ignored', () => {
  let w: World;
  let a: PatientAResources;

  useDb('file');

  beforeAll(async () => {
    w = await buildWorld();
    a = await seedPatientA(w);
  });

  const spoofHeaders = () => ({
    'x-patient-profile-id': w.A.patientProfileId,
    'x-patient-id': w.A.patientProfileId,
    patientProfileId: w.A.patientProfileId,
  });

  const asB = (method: 'get' | 'post', url: string) => {
    let r = (request(w.app) as any)[method](url).set('Authorization', w.B.token);
    for (const [k, v] of Object.entries(spoofHeaders())) r = r.set(k, v);
    return r;
  };

  it('reads: query string, header and a spoofed id never widen the result set', async () => {
    const reads = ['documents', 'timeline', 'medications', 'medications/doses', 'prescriptions/timeline'];
    for (const path of reads) {
      const res = await asB('get', `${API}/${path}?patientProfileId=${w.A.patientProfileId}&patient_profile_id=${w.A.patientProfileId}`);
      expect(res.status, path).toBe(200);
      expect(res.body.data, path).toEqual([]);
    }
  });

  it('upload-intent: the storage key is built from the token, not the body', async () => {
    const res = await asB('post', `${API}/documents/upload-intent`).send({
      filename: 'x.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 1000,
      patientProfileId: w.A.patientProfileId,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.storageKey.startsWith(`documents/${w.B.patientProfileId}/`)).toBe(true);
    expect(res.body.data.storageKey).not.toContain(w.A.patientProfileId);
  });

  it('manual medication: created under User B even when the body names User A', async () => {
    const res = await asB('post', `${API}/medications`).send({
      nameAsWritten: 'Spoof-Med-B',
      patientProfileId: w.A.patientProfileId,
    });
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    expect((await request(w.app).get(`${API}/medications/${id}`).set('Authorization', w.B.token)).status).toBe(200);
    expect((await request(w.app).get(`${API}/medications/${id}`).set('Authorization', w.A.token)).status).toBe(404);
    const aList = await request(w.app).get(`${API}/medications`).set('Authorization', w.A.token);
    expect(JSON.stringify(aList.body)).not.toContain('Spoof-Med-B');
  });

  it('extract-job and confirm: records land under User B, not the id in the body', async () => {
    const doc = await uploadDocument(w, w.B, 'b.pdf');
    const job = await asB('post', `${API}/prescriptions/extract-job`).send({
      documentId: doc.documentId,
      patientProfileId: w.A.patientProfileId,
    });
    expect(job.status).toBe(202);
    expect(job.body.data.patientProfileId).toBe(w.B.patientProfileId);

    const confirmed = await asB('post', `${API}/prescriptions/${job.body.data.id}/confirm`).send(
      reviewBody({ patientProfileId: w.A.patientProfileId, doctor_name: 'Dr. Spoof-B' }),
    );
    expect(confirmed.status).toBe(201);

    const bTimeline = await request(w.app).get(`${API}/timeline`).set('Authorization', w.B.token);
    expect(bTimeline.body.data.length).toBe(1);
    const aTimeline = await request(w.app).get(`${API}/timeline`).set('Authorization', w.A.token);
    expect(JSON.stringify(aTimeline.body)).not.toContain('Dr. Spoof-B');
    expect(aTimeline.body.data.length).toBe(1); // only A's original event
  });

  it('extract-job: naming User A in the body cannot reach User A document', async () => {
    const res = await asB('post', `${API}/prescriptions/extract-job`).send({
      documentId: a.documentId,
      patientProfileId: w.A.patientProfileId,
    });
    expect(res.status).toBe(404);
  });
});
