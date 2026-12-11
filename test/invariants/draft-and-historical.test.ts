/**
 * Invariants 8 and 9 (AI output is a draft; historical prescriptions are not active) for the Phase 5 reading.
 *
 * Added here: a finished-but-unsaved reading creates no medication, dose, timeline event or prescription; saving
 * a prescription reading (even with every medicine checked) creates none of them either; and a medicine's
 * written name stays exactly as read. The item-level rules (B2-B4, RX-MAT-17) are in reading-rules.test.ts.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { useDb } from '../support/db.js';
import { API, buildWorld, uploadDocument, type World } from './helpers.js';

describe('Invariant: AI output is a draft until the patient confirms', () => {
  let w: World;
  let recordId: string;
  const auth = () => ({ Authorization: w.A.token });

  useDb();

  beforeEach(async () => {
    w = await buildWorld();
    const doc = await uploadDocument(w, w.A);
    const rec = await request(w.app).post(`${API}/records`).set(auth()).send({ documentIds: [doc.documentId] });
    expect(rec.status).toBe(201);
    recordId = rec.body.data.id;
    await (w.app.locals.readingService as { idle(): Promise<void> }).idle();
  });

  const nothingCreated = async () => {
    expect((await request(w.app).get(`${API}/courses?tab=scheduled`).set(auth())).body.data.counts).toEqual({ scheduled: 0, paused: 0, history: 0 });
    expect((await request(w.app).get(`${API}/today`).set(auth())).body.data.hero).toMatchObject({ total: 0, taken: 0, needsConfirming: 0 });
    expect((await request(w.app).get(`${API}/timeline`).set(auth())).body.data).toEqual([]);
    expect((await request(w.app).get(`${API}/prescriptions/timeline`).set(auth())).body.data).toEqual([]);
  };

  it('a finished reading is a draft: every item needs a check and nothing else is created', async () => {
    const reading = await request(w.app).get(`${API}/records/${recordId}/reading`).set(auth());
    expect(reading.status).toBe(200);
    expect(reading.body.data.readingStatus).toBe('read');
    expect(reading.body.data.verificationStatus).toBe('unverified');
    expect(reading.body.data.items.length).toBeGreaterThan(0);
    for (const item of reading.body.data.items) expect(item.state).toBe('needs_check');
    await nothingCreated();
  });

  it('the draft is not reachable as a prescription', async () => {
    const res = await request(w.app).get(`${API}/prescriptions/${recordId}`).set(auth());
    expect(res.status).toBe(404);
  });

  it('saving a prescription reading with every item confirmed creates no medication, dose, reminder or event', async () => {
    expect((await request(w.app).post(`${API}/records/${recordId}/type`).set(auth()).send({ type: 'prescription' })).status).toBe(200);
    const reading = await request(w.app).get(`${API}/records/${recordId}/reading`).set(auth());
    for (const item of reading.body.data.items) {
      const r = await request(w.app).post(`${API}/records/${recordId}/reading/items/${item.id}/confirm`).set(auth()).send({});
      if (r.status === 400) {
        // An unclear value cannot be confirmed as read: the patient marks it unable to verify.
        expect(r.body.error.code).toBe('UNRESOLVED_FIELDS');
        const u = await request(w.app).post(`${API}/records/${recordId}/reading/items/${item.id}/unable`).set(auth()).send({});
        expect(u.status).toBe(200);
      } else expect(r.status).toBe(200);
    }
    const saved = await request(w.app).post(`${API}/records/${recordId}/save`).set(auth()).send({ nameDecision: 'mine' });
    expect(saved.status).toBe(200);
    expect(saved.body.data.saved).toBe(true);
    await nothingCreated();
  });

  it('keeps the medicine name as written, with no normalised or expanded name added', async () => {
    const reading = await request(w.app).get(`${API}/records/${recordId}/reading`).set(auth());
    const med = reading.body.data.items.find((i: any) => i.kind === 'medicine');
    const name = med.fields.find((f: any) => f.key === 'medicineName');
    expect(name.asWritten).toBe('Testmed A');
    expect(med.fields.map((f: any) => f.key)).not.toContain('normalizedMedicineName');
  });
});
