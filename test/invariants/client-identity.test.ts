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
    const reads = ['documents', 'timeline', 'prescriptions/timeline'];
    for (const path of reads) {
      const res = await asB('get', `${API}/${path}?patientProfileId=${w.A.patientProfileId}&patient_profile_id=${w.A.patientProfileId}`);
      expect(res.status, path).toBe(200);
      expect(res.body.data, path).toEqual([]);
    }
    // The medicine engine's reads are lists inside an object: nothing of A's shows for B.
    for (const path of ['courses', 'today']) {
      const res = await asB('get', `${API}/${path}?patientProfileId=${w.A.patientProfileId}`);
      // An unknown query key is refused, not read as a patient.
      expect(res.status, path).toBe(400);
      const plain = await asB('get', `${API}/${path}`);
      expect(plain.status, path).toBe(200);
      expect(JSON.stringify(plain.body), path).not.toContain('Manual-A-Med');
    }
  });

  it('upload-intent: a body naming User A is refused (400); the storage key is built from the token', async () => {
    const body = { filename: 'x.pdf', mimeType: 'application/pdf', fileSizeBytes: 1000 };
    expect((await asB('post', `${API}/documents/upload-intent`).send({ ...body, patientProfileId: w.A.patientProfileId })).status).toBe(400);
    const res = await asB('post', `${API}/documents/upload-intent`).send(body);
    expect(res.status).toBe(200);
    expect(res.body.data.storageKey.startsWith(`documents/${w.B.patientProfileId}/`)).toBe(true);
    expect(res.body.data.storageKey).not.toContain(w.A.patientProfileId);
  });

  it('courses: a body naming User A is refused (400) and creates nothing; without it, the course is User B\'s', async () => {
    const body = { kind: 'medicine', nameAsWritten: 'Spoof-Med-B', schedule: { times: ['09:00'] } };
    const spoof = await asB('post', `${API}/courses`).send({ ...body, patientProfileId: w.A.patientProfileId });
    expect(spoof.status).toBe(400);
    expect(JSON.stringify((await request(w.app).get(`${API}/courses?tab=scheduled`).set('Authorization', w.B.token)).body)).not.toContain('Spoof-Med-B');
    const res = await asB('post', `${API}/courses`).send(body);
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    expect((await request(w.app).get(`${API}/courses/${id}`).set('Authorization', w.B.token)).status).toBe(200);
    expect((await request(w.app).get(`${API}/courses/${id}`).set('Authorization', w.A.token)).status).toBe(404);
    const aList = await request(w.app).get(`${API}/courses?tab=scheduled`).set('Authorization', w.A.token);
    expect(JSON.stringify(aList.body)).not.toContain('Spoof-Med-B');
  });

  it('records: a record lands under User B; a body naming User A is refused and creates nothing', async () => {
    const doc = await uploadDocument(w, w.B, 'b.pdf');
    const spoof = await asB('post', `${API}/records`).send({
      documentIds: [doc.documentId],
      patientProfileId: w.A.patientProfileId,
    });
    expect(spoof.status).toBe(400);
    expect((await request(w.app).get(`${API}/records`).set('Authorization', w.B.token)).body.data).toEqual([]);

    const res = await asB('post', `${API}/records`).send({ documentIds: [doc.documentId] });
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    await (w.app.locals.readingService as { idle(): Promise<void> }).idle();
    expect((await request(w.app).get(`${API}/records/${id}/reading`).set('Authorization', w.B.token)).status).toBe(200);
    expect((await request(w.app).get(`${API}/records/${id}/reading`).set('Authorization', w.A.token)).status).toBe(404);
    const aList = await request(w.app).get(`${API}/records`).set('Authorization', w.A.token);
    expect(JSON.stringify(aList.body)).not.toContain(id);
  });

  it('records: User B cannot start a record from User A document', async () => {
    const res = await asB('post', `${API}/records`).send({ documentIds: [a.documentId] });
    expect(res.status).toBe(404);
  });
});
