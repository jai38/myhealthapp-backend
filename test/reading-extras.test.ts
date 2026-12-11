/**
 * Plan v2 Phase 5 T3 follow-ups (ui-needs): the bill "Check the total" flag, the imaging "No impression on this
 * report" decision and the other-document subtypes. Synthetic data only; no model is called.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider } from '../src/modules/ai-extraction/mock-provider.js';
import { canonicalSubtype, OTHER_SUBTYPES } from '../src/modules/ai-extraction/document-types.js';
import { amountToPaise, billFlags } from '../src/modules/records/review-rules.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';

const API = '/api/v1';
const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });

async function makePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 600]).drawText('Testmed page 1');
  return Buffer.from(await pdf.save());
}

const details = (fields: Record<string, unknown>) => ({ group: 'details', kind: 'details', page: 1, box: null, line: 'Asha Test', fields: { nameOnDocument: f('Asha Test'), ...fields } });
const line = (description: string, amount: string, extra: Record<string, unknown> = {}) => ({ group: 'lines', kind: 'line', page: 1, box: null, line: `${description} ${amount}`, fields: { description: f(description), amount: f(amount, extra) } });
const total = (amount: string) => ({ group: 'amounts', kind: 'total', page: 1, box: null, line: `Total ${amount}`, fields: { label: f('Total'), amount: f(amount) } });
const extra = (label: string, amount: string) => ({ group: 'amounts', kind: 'amount', page: 1, box: null, line: `${label} ${amount}`, fields: { label: f(label), amount: f(amount) } });
const bill = (...items: unknown[]) => ({ sections: { lines: 'found', amounts: 'found' }, items: [details({ providerName: f('Testmed Hospital') }), ...items] });
const imaging = (items: unknown[], sections: Record<string, string> = { content: 'found' }) => ({ sections, items: [details({ testType: f('X-ray chest') }), ...items] });
const finding = { group: 'content', kind: 'findings', page: 1, box: null, line: 'Lungs clear', fields: { text: f('Lungs clear') } };
const impression = { group: 'content', kind: 'impression', page: 1, box: null, line: 'Normal study', fields: { text: f('Normal study') } };

describe('bill total check, amounts', () => {
  it('reads printed amounts as paise and nothing else', () => {
    expect(amountToPaise('₹1,23,450.00')).toBe(12345000);
    expect(amountToPaise('Rs. 500')).toBe(50000);
    expect(amountToPaise('250.5')).toBe(25050);
    expect(amountToPaise('12 ?')).toBeNull();
    expect(amountToPaise('1.234')).toBeNull();
    expect(amountToPaise(null)).toBeNull();
    expect(amountToPaise('')).toBeNull();
  });

  it('billFlags judges nothing without a total, without lines, or with a figure that is not a plain number', () => {
    const item = (id: string, group: string, kind: string, amount: string | null, label = 'x', unclear = false) => ({
      id, group, kind, state: 'needs_check',
      fields: [
        { key: 'amount', readValue: amount, userValue: null, source: 'read', unclear },
        { key: 'label', readValue: label, userValue: null, source: 'read', unclear: false },
        { key: 'description', readValue: label, userValue: null, source: 'read', unclear: false },
      ],
    });
    expect(billFlags([item('t', 'amounts', 'total', '100')])).toEqual([]);
    expect(billFlags([item('l', 'lines', 'line', '100')])).toEqual([]);
    expect(billFlags([item('t', 'amounts', 'total', '100'), item('l', 'lines', 'line', '90')])).toEqual([{ code: 'CHECK_TOTAL', itemId: 't', acknowledged: false }]);
    expect(billFlags([item('t', 'amounts', 'total', '100'), item('l', 'lines', 'line', '9?')])).toEqual([]);
    expect(billFlags([item('t', 'amounts', 'total', '100'), item('l', 'lines', 'line', '90', 'x', true)])).toEqual([]);
    expect(billFlags([item('t', 'amounts', 'total', '100'), item('l', 'lines', 'line', '99.50')])).toEqual([]); // a round-off
  });
});

describe('other-document subtypes', () => {
  it('knows the seven DOC-09 subtypes by key or label, and nothing else', () => {
    expect(OTHER_SUBTYPES).toHaveLength(7);
    expect(canonicalSubtype('Medical certificate')).toBe('medical_certificate');
    expect(canonicalSubtype('ID or blood group card')).toBe('id_or_blood_group_card');
    expect(canonicalSubtype('care_instructions')).toBe('care_instructions');
    expect(canonicalSubtype('sick note')).toBeNull();
    expect(canonicalSubtype('')).toBeNull();
    expect(canonicalSubtype(null)).toBeNull();
  });
});

describe('Phase 5 T3 follow-ups over HTTP', () => {
  useDb();
  let app: Express;
  let provider: MockReadingProvider;
  let storage: MemoryStorageProvider;
  let a: TestPatient;
  let b: TestPatient;
  const auth = (p: TestPatient) => ({ Authorization: p.token });
  const idle = () => (app.locals.readingService as { idle(): Promise<void> }).idle();
  const get = (p: TestPatient, url: string) => request(app).get(`${API}${url}`).set(auth(p));
  const post = (p: TestPatient, url: string, body: object = {}) => request(app).post(`${API}${url}`).set(auth(p)).send(body);
  const patch = (p: TestPatient, url: string, body: object) => request(app).patch(`${API}${url}`).set(auth(p)).send(body);

  function build(extractions: ConstructorParameters<typeof MockReadingProvider>[0] extends infer C ? NonNullable<C>['extractions'] : never) {
    provider = new MockReadingProvider({ extractions });
    storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage, readingProvider: provider });
  }

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
  });

  async function confirmedRecord(type: string, p: TestPatient = a): Promise<string> {
    const bytes = await makePdf();
    const intent = await post(p, '/documents/upload-intent', { filename: 'r.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, p.patientProfileId, bytes, 'application/pdf');
    const confirm = await post(p, '/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    const rec = await post(p, '/records', { documentIds: [confirm.body.data.id] });
    await idle();
    expect((await post(p, `/records/${rec.body.data.id}/type`, { type })).status).toBe(200);
    await idle();
    return rec.body.data.id;
  }
  const reading = async (p: TestPatient, id: string) => (await get(p, `/records/${id}/reading`)).body.data;
  const confirmItem = (id: string, itemId: string, body: object = {}) => post(a, `/records/${id}/reading/items/${itemId}/confirm`, body);
  const itemOf = (r: any, group: string, kind: string) => r.items.find((i: any) => i.group === group && i.kind === kind);

  describe('bill: "Check the total"', () => {
    it('flags lines that do not add up, never shows a sum, and marks it acknowledged once the person checks the total', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), line('Testmed test', '500.00'), total('₹2,000.00')) });
      const id = await confirmedRecord('medical_bill');
      let r = await reading(a, id);
      const t = itemOf(r, 'amounts', 'total');
      expect(r.flags).toEqual([{ code: 'CHECK_TOTAL', itemId: t.id, acknowledged: false }]);
      expect(JSON.stringify(r)).not.toMatch(/\b1,?500(\.00)?\b/); // the sum is never sent
      expect(t.fields.find((x: any) => x.key === 'amount').value).toBe('₹2,000.00'); // the printed total is kept

      expect((await confirmItem(id, t.id)).status).toBe(200);
      r = await reading(a, id);
      expect(r.flags).toEqual([{ code: 'CHECK_TOTAL', itemId: t.id, acknowledged: true }]);
      expect(r.flags).toHaveLength(1);
    });

    it('goes away when the person corrects the total so the lines add up', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), line('Testmed test', '500.00'), total('2,000.00')) });
      const id = await confirmedRecord('medical_bill');
      const t = itemOf(await reading(a, id), 'amounts', 'total');
      expect((await patch(a, `/records/${id}/reading/items/${t.id}`, { fields: { amount: '1500' } })).status).toBe(200);
      expect((await reading(a, id)).flags).toEqual([]);
    });

    it('says nothing when the lines add up, when a discount or tax is printed, or when a line is unclear', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), line('Testmed test', '500.00'), total('1,500.00')) });
      expect((await reading(a, await confirmedRecord('medical_bill'))).flags).toEqual([]);

      build({ medical_bill: bill(line('Testmed room', '1,000.00'), total('900.00'), extra('Discount', '100.00')) });
      expect((await reading(a, await confirmedRecord('medical_bill'))).flags).toEqual([]);

      build({ medical_bill: bill(line('Testmed room', '1,0?0.00', { unclear: true }), total('900.00')) });
      expect((await reading(a, await confirmedRecord('medical_bill'))).flags).toEqual([]);
    });

    it('other types carry an empty list, and nothing else is changed on a bill', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), total('1,000.00')) });
      const id = await confirmedRecord('medical_bill');
      const r = await reading(a, id);
      expect(r.flags).toEqual([]);
      expect(r.progress).toEqual({ total: 2, checked: 0, needAttention: 0 }); // details and the total; flags never count
    });

    it('is seen only by its owner', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), total('2,000.00')) });
      const id = await confirmedRecord('medical_bill');
      expect((await get(b, `/records/${id}/reading`)).status).toBe(404);
    });
  });

  describe('imaging: no impression printed', () => {
    const noImpression = () => imaging([finding]);

    it('an imaging report with no Impression counts it as one check, and "That\'s Right" settles it', async () => {
      build({ imaging_report: noImpression() });
      const id = await confirmedRecord('imaging_report');
      let r = await reading(a, id);
      expect(r.progress).toEqual({ total: 2, checked: 0, needAttention: 1 }); // details; the missing Impression
      expect(r.sections.content).toMatchObject({ found: 'found', decision: null });
      await confirmItem(id, itemOf(r, 'details', 'details').id);
      r = await reading(a, id);
      expect(r.verificationStatus).toBe('partially_verified');
      expect(r.progress).toEqual({ total: 2, checked: 1, needAttention: 1 });

      const res = await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ group: 'content', kind: 'impression', decision: 'none' });
      expect(res.body.reading).toMatchObject({ verificationStatus: 'verified', progress: { total: 2, checked: 2, needAttention: 0 } });
      r = await reading(a, id);
      expect(r.sections.content.kindDecisions).toEqual({ impression: 'none' });
      // The record was not given an Impression it does not have.
      expect(itemOf(r, 'content', 'impression')).toBeUndefined();
    });

    it('"Unable to verify" leaves it unresolved; "There is one" is adding it, which replaces the decision', async () => {
      build({ imaging_report: noImpression() });
      const id = await confirmedRecord('imaging_report');
      const unable = await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'unable', kind: 'impression' });
      expect(unable.status).toBe(200);
      expect(unable.body.reading.progress).toMatchObject({ total: 2, checked: 0, needAttention: 1 });

      await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' });
      const added = await post(a, `/records/${id}/reading/items`, { group: 'content', kind: 'impression', fields: { text: 'Normal study' } });
      expect(added.status).toBe(201);
      let r = await reading(a, id);
      expect(r.sections.content.kindDecisions).toBeUndefined();
      expect(r.progress).toEqual({ total: 2, checked: 1, needAttention: 0 }); // the added Impression counts as checked

      // Removing it again brings the check back: the old "That's Right" does not come back with it.
      await post(a, `/records/${id}/reading/items/${added.body.data.id}/remove`);
      r = await reading(a, id);
      expect(r.progress).toEqual({ total: 2, checked: 0, needAttention: 1 });
    });

    it('a read Impression is checked like any item, and the decision is refused beside it', async () => {
      build({ imaging_report: imaging([impression, finding]) });
      const id = await confirmedRecord('imaging_report');
      const r = await reading(a, id);
      expect(r.progress).toEqual({ total: 2, checked: 0, needAttention: 0 });
      const res = await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('KIND_HAS_ITEMS');
    });

    it('is never "none" for a part that could not be read, and only the required kind has a decision', async () => {
      build({ imaging_report: imaging([], { content: 'unreadable' }) });
      const id = await confirmedRecord('imaging_report');
      const res = await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('SECTION_UNREADABLE');
      expect((await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'unable', kind: 'impression' })).status).toBe(200);
      const wrong = await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'findings' });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe('INVALID_KIND');
      expect((await post(a, `/records/${id}/reading/groups/content/confirm`, { kind: 'impression' })).status).toBe(400); // a kind needs a decision
      expect((await post(a, `/records/${id}/reading/groups/details/confirm`, { decision: 'none', kind: 'details' })).status).toBe(400);
    });

    it('another patient gets 404, and the audit row holds ids only', async () => {
      build({ imaging_report: noImpression() });
      const id = await confirmedRecord('imaging_report');
      expect((await post(b, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' })).status).toBe(404);
      await post(a, `/records/${id}/reading/groups/content/confirm`, { decision: 'none', kind: 'impression' });
      const rows = await sys(() => getPrismaClient().auditEvent.findMany({ where: { action: 'HEALTH_RECORD_GROUP_CONFIRMED' } }));
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toMatch(/impression|Normal study/i);
    });
  });

  describe('other document: subtypes', () => {
    const other = (subtype: string | null) => ({
      sections: { content: 'none' },
      items: [details({ title: f('Testmed certificate'), ...(subtype ? { subtype: f(subtype) } : {}) })],
    });

    it('lists the seven subtypes; a read subtype that names one is its key, anything else stays as printed', async () => {
      build({ other_document: other('Medical certificate') });
      let r = await reading(a, await confirmedRecord('other_document'));
      expect(r.subtypes).toHaveLength(7);
      expect(r.subtypes[0]).toEqual({ key: 'medical_certificate', label: 'Medical certificate' });
      const sub = itemOf(r, 'details', 'details').fields.find((x: any) => x.key === 'subtype');
      expect(sub).toMatchObject({ asWritten: 'Medical certificate', readValue: 'medical_certificate', value: 'medical_certificate' });

      build({ other_document: other('sick note') });
      r = await reading(a, await confirmedRecord('other_document'));
      expect(itemOf(r, 'details', 'details').fields.find((x: any) => x.key === 'subtype')).toMatchObject({ readValue: 'sick note' });

      build({ other_document: other(null) });
      r = await reading(a, await confirmedRecord('other_document'));
      expect(itemOf(r, 'details', 'details').fields.find((x: any) => x.key === 'subtype')).toMatchObject({ readValue: null, value: null });
    });

    it('Change takes one of the seven keys and nothing else, and does not check the card', async () => {
      build({ other_document: other('Medical certificate') });
      const id = await confirmedRecord('other_document');
      const d = itemOf(await reading(a, id), 'details', 'details');
      const bad = await patch(a, `/records/${id}/reading/items/${d.id}`, { fields: { subtype: 'Sick note' } });
      expect(bad.status).toBe(400);
      expect(bad.body.error.fields[0]).toMatchObject({ path: 'fields.subtype' });
      const ok = await patch(a, `/records/${id}/reading/items/${d.id}`, { fields: { subtype: 'insurance_document' } });
      expect(ok.status).toBe(200);
      expect(ok.body.data.fields.find((x: any) => x.key === 'subtype')).toMatchObject({ value: 'insurance_document', source: 'edited' });
      expect(ok.body.data.state).toBe('needs_check');
      // "Not on the document" stays allowed, so the tag can be cleared.
      expect((await patch(a, `/records/${id}/reading/items/${d.id}`, { fields: { subtype: { notOnDocument: true } } })).status).toBe(200);
    });

    it('other types have no subtype list', async () => {
      build({ medical_bill: bill(line('Testmed room', '1,000.00'), total('1,000.00')) });
      expect((await reading(a, await confirmedRecord('medical_bill'))).subtypes).toBeUndefined();
    });
  });
});
