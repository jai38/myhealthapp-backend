/** Launch readiness: PF-04 (the requester's label on sent requests) and the row line 2 extras. Synthetic data only. */
import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { useDb, sys, createPatient } from './support/db.js';
import { API, buildFamilyWorld, nextPhone } from './support/family-world.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { createApp } from '../src/app.js';

useDb('each');
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const db = () => getPrismaClient();

describe('PF-04: displayName on sent requests', () => {
  it('returns the label the requester chose on a sent request, and keeps it when the request is closed', async () => {
    const w = buildFamilyWorld();
    const asha = await w.signIn(nextPhone(), { name: 'Asha Test' });
    const phone = nextPhone();
    w.advance(601);
    expect((await w.api('post', `${API}/family/requests`, asha, { phone, accessLevel: 'VIEW', displayName: 'Dad Label', relationship: 'PARENT' })).status).toBe(202);
    const m = (await w.api('get', `${API}/family/managed`, asha)).body.data;
    expect(m.sentRequests).toHaveLength(1);
    expect(m.sentRequests[0]).toMatchObject({ displayName: 'Dad Label', relationship: 'PARENT', phoneMasked: expect.any(String) });
    // A request sent without a label says null, not an empty string.
    w.advance(601);
    await w.api('post', `${API}/family/requests`, asha, { phone: nextPhone(), accessLevel: 'VIEW' });
    const m2 = (await w.api('get', `${API}/family/managed`, asha)).body.data;
    expect(m2.sentRequests.map((r: any) => r.displayName)).toEqual(expect.arrayContaining(['Dad Label', null]));
    // Cancelling moves it to closedRequests with the label kept.
    const cancel = await w.api('delete', `${API}/family/requests/${m.sentRequests[0].requestId}`, asha);
    expect(cancel.status).toBe(200);
    const m3 = (await w.api('get', `${API}/family/managed`, asha)).body.data;
    expect(m3.closedRequests[0]).toMatchObject({ displayName: 'Dad Label', status: 'CANCELLED' });
  });
});

describe('row line 2 extras on GET /records', () => {
  async function record(p: { patientProfileId: string }, type: string, items: Array<{ group: string; kind: string; state: string; fields?: Record<string, string> }>) {
    const rec = await sys(() => db().healthRecord.create({ data: { patientProfileId: p.patientProfileId, documentType: type, savedAt: new Date(), typeConfirmedAt: new Date() } }));
    const user = await sys(() => db().patientProfile.findUniqueOrThrow({ where: { id: p.patientProfileId }, select: { userId: true } }));
    const reading = await sys(() => db().recordReading.create({ data: { recordId: rec.id, patientProfileId: p.patientProfileId, requestedByUserId: user.userId!, status: 'read', extractedType: type, completedAt: new Date() } }));
    let pos = 0;
    for (const it of items) {
      const item = await sys(() => db().recordReadingItem.create({ data: { readingId: reading.id, recordId: rec.id, patientProfileId: p.patientProfileId, groupKey: it.group, kind: it.kind, position: pos++, state: it.state } }));
      for (const [key, value] of Object.entries(it.fields ?? {})) {
        await sys(() => db().recordReadingField.create({ data: { itemId: item.id, recordId: rec.id, patientProfileId: p.patientProfileId, key, readValue: value, source: 'read' } }));
      }
    }
    return rec.id as string;
  }

  it('counts only the medicines, results and doses the person kept, and gives a bill total only once checked', async () => {
    const A = await createPatient();
    const app = createApp();
    const rx = await record(A, 'prescription', [
      { group: 'medicines', kind: 'medicine', state: 'confirmed', fields: { medicineName: 'Testmed A' } },
      { group: 'medicines', kind: 'medicine', state: 'edited', fields: { medicineName: 'Testmed B' } },
      { group: 'medicines', kind: 'medicine', state: 'needs_check', fields: { medicineName: 'Testmed C' } },
      { group: 'medicines', kind: 'medicine', state: 'removed' },
    ]);
    const lab = await record(A, 'laboratory_report', [
      { group: 'results', kind: 'result', state: 'confirmed' },
      { group: 'results', kind: 'result', state: 'added_by_you' },
      { group: 'results', kind: 'result', state: 'confirmed' },
    ]);
    const billDraft = await record(A, 'medical_bill', [{ group: 'amounts', kind: 'total', state: 'needs_check', fields: { amount: '999' } }]);
    const bill = await record(A, 'medical_bill', [{ group: 'amounts', kind: 'total', state: 'confirmed', fields: { amount: '1,23,450' } }]);
    const none = await record(A, 'prescription', [{ group: 'medicines', kind: 'medicine', state: 'needs_check' }]);
    const other = await record(A, 'other_document', [{ group: 'content', kind: 'content', state: 'confirmed' }]);
    const list = (await request(app).get(`${API}/records`).set('Authorization', A.token)).body.data as Array<{ id: string; rowExtra: unknown }>;
    const by = (id: string) => list.find((r) => r.id === id)!.rowExtra;
    expect(by(rx)).toEqual({ kind: 'medicines', count: 2 });
    expect(by(lab)).toEqual({ kind: 'results', count: 3 });
    expect(by(bill)).toEqual({ kind: 'bill_total', amount: '1,23,450' });
    expect(by(billDraft)).toBeNull(); // an unchecked reading is never shown as a fact (rule 10)
    expect(by(none)).toBeNull();
    expect(by(other)).toBeNull();
    expect(JSON.stringify(list)).not.toContain('Testmed C');
  });
});
