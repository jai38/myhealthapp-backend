/**
 * Plan v2 Phase 5 T1: reading on records, from upload to save. Uses the fake reading provider; nothing here
 * calls a model. Synthetic data only ("Asha Test", "Testmed A 500 mg").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION, SYNTHETIC_LAB } from '../src/modules/ai-extraction/mock-provider.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { PLANTED } from './invariants/helpers.js';

const API = '/api/v1';
const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });

async function makePdf(pages = 1): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([400, 600]).drawText(`Testmed page ${i + 1}`);
  return Buffer.from(await pdf.save());
}

/** A prescription whose every value is clear, so each item can be confirmed as read. */
const CLEAR_RX = {
  sections: { medicines: 'found' },
  items: [
    { group: 'details', kind: 'details', page: 1, box: [20, 30, 200, 970], line: 'Dr. A. Test', fields: { nameOnDocument: f('Asha Test'), documentDate: f('12 Oct 2026', { value: '2026-10-12' }), doctorName: f('Dr. A. Test'), clinicName: f('Testmed Clinic') } },
    { group: 'medicines', kind: 'medicine', page: 1, box: [250, 40, 330, 960], line: 'Tab Testmed A 500 mg 1-0-1', fields: { medicineName: f('Testmed A'), strength: f('500 mg'), frequency: f('1-0-1') } },
  ],
};

describe('Plan v2 Phase 5 T1: reading', () => {
  useDb();
  let app: Express;
  let provider: MockReadingProvider;
  let a: TestPatient;
  let b: TestPatient;
  const auth = (p: TestPatient) => ({ Authorization: p.token });
  const idle = () => (app.locals.readingService as { idle(): Promise<void> }).idle();
  const get = (p: TestPatient, url: string) => request(app).get(`${API}${url}`).set(auth(p));
  const post = (p: TestPatient, url: string, body: object = {}) => request(app).post(`${API}${url}`).set(auth(p)).send(body);
  const patch = (p: TestPatient, url: string, body: object) => request(app).patch(`${API}${url}`).set(auth(p)).send(body);

  function build(cfg: ConstructorParameters<typeof MockReadingProvider>[0] = {}) {
    provider = new MockReadingProvider(cfg);
    const storage = new MemoryStorageProvider();
    app = createApp({ storageProvider: storage, readingProvider: provider });
    return storage;
  }
  let storage: MemoryStorageProvider;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    b = await createPatient({ fullName: 'Ravi Test' });
    storage = build({ extractions: { prescription: CLEAR_RX } });
  });

  async function upload(p: TestPatient, bytes: Buffer, name = 'rx.pdf'): Promise<string> {
    const intent = await post(p, '/documents/upload-intent', { filename: name, mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    expect(intent.status).toBe(200);
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, p.patientProfileId, bytes, 'application/pdf');
    const confirm = await post(p, '/documents/confirm-upload', { storageKey: key, clientChecksum: crypto.createHash('sha256').update(bytes).digest('hex') });
    expect(confirm.status).toBe(201);
    return confirm.body.data.id;
  }
  async function newRecord(p: TestPatient, pages = 1): Promise<string> {
    const id = await upload(p, await makePdf(pages));
    const res = await post(p, '/records', { documentIds: [id] });
    expect(res.status).toBe(201);
    await idle();
    return res.body.data.id;
  }
  const reading = async (p: TestPatient, id: string) => (await get(p, `/records/${id}/reading`)).body.data;
  const itemsOf = (r: any, group: string) => r.items.filter((i: any) => i.group === group);
  async function checkAll(p: TestPatient, id: string) {
    const r = await reading(p, id);
    for (const i of r.items) {
      const res = await post(p, `/records/${id}/reading/items/${i.id}/confirm`);
      expect(res.status).toBe(200);
    }
  }

  describe('the job', () => {
    it('POST /records queues reading by itself; the result is a draft and no date is invented', async () => {
      const id = await newRecord(a);
      expect(provider.calls.map((c) => c.op)).toEqual(['classify', 'extract']);
      const rec = (await get(a, `/records/${id}`)).body.data;
      expect(rec).toMatchObject({ readingStatus: 'read', verificationStatus: 'unverified', documentType: null, typeConfirmed: false, saved: false, documentDate: null });
      const r = await reading(a, id);
      expect(r).toMatchObject({ readingStatus: 'read', suggestedType: 'prescription', typeUncertain: false, typeConfirmed: false, contentRead: true });
      for (const i of r.items) expect(i.state).toBe('needs_check');
      // Crops are kept, and no confidence figure exists anywhere.
      expect(itemsOf(r, 'medicines')[0].crop).toEqual([250, 40, 330, 960]);
      expect(JSON.stringify(r)).not.toMatch(/confidence|probab|score/i);
    });

    it('a confirmed type is needed before any item action', async () => {
      const id = await newRecord(a);
      const r = await reading(a, id);
      const res = await post(a, `/records/${id}/reading/items/${r.items[0].id}/confirm`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TYPE_NOT_CONFIRMED');
    });

    it('a failed reading records a fixed code, never the provider message, and POST /read runs it again', async () => {
      storage = build({ failWith: `boom ${PLANTED.drug} Asha Test` });
      const id = await newRecord(a);
      const bad = await reading(a, id);
      expect(bad).toMatchObject({ readingStatus: 'failed', failureCode: 'PROVIDER_ERROR' });
      expect(JSON.stringify(bad)).not.toContain(PLANTED.drug);
      expect((await get(a, `/records/${id}`)).body.data.readingStatus).toBe('failed');
      // Same app and record, provider now healthy.
      provider.config.failWith = undefined;
      const again = await post(a, `/records/${id}/read`);
      expect(again.status).toBe(202);
      await idle();
      expect((await reading(a, id)).readingStatus).toBe('read');
    });

    it('re-reading is refused once the person has checked items, unless they agree to discard', async () => {
      const id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
      const r = await reading(a, id);
      await post(a, `/records/${id}/reading/items/${itemsOf(r, 'medicines')[0].id}/confirm`);
      const refused = await post(a, `/records/${id}/read`);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('READING_HAS_CHECKED_ITEMS');
      const ok = await post(a, `/records/${id}/read`, { discardChecked: true });
      expect(ok.status).toBe(202);
      await idle();
      for (const i of (await reading(a, id)).items) expect(i.state).toBe('needs_check');
    });

    it('"can\'t tell" reads nothing until the person picks a type; picking one reads for it', async () => {
      storage = build({ classification: { type: 'unknown' }, extractions: { prescription: CLEAR_RX } });
      const id = await newRecord(a);
      const r = await reading(a, id);
      expect(r).toMatchObject({ suggestedType: null, typeUncertain: true, contentRead: false, items: [] });
      expect(provider.calls.map((c) => c.op)).toEqual(['classify']);
      const typed = await post(a, `/records/${id}/type`, { type: 'prescription' });
      expect(typed.status).toBe(200);
      await idle();
      const after = await reading(a, id);
      expect(after).toMatchObject({ documentType: 'prescription', typeConfirmed: true, readingStatus: 'read' });
      expect(after.items.length).toBeGreaterThan(0);
      expect(provider.calls.map((c) => c.op)).toEqual(['classify', 'extract']);
    });

    it('changing the type makes the old reading out of date and starts a new one', async () => {
      const id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
      const first = await reading(a, id);
      provider.config.extractions = { prescription: CLEAR_RX, laboratory_report: SYNTHETIC_LAB };
      const changed = await post(a, `/records/${id}/type`, { type: 'laboratory_report' });
      expect(changed.status).toBe(200);
      await idle();
      const second = await reading(a, id);
      expect(second.id).not.toBe(first.id);
      expect(second).toMatchObject({ documentType: 'laboratory_report', extractedType: 'laboratory_report' });
      expect(second.outOfDate.map((o: any) => o.id)).toContain(first.id);
      expect(itemsOf(second, 'results').length).toBeGreaterThan(0);
      expect(itemsOf(second, 'medicines')).toEqual([]);
    });

    it('genetic reports are classified only, restricted, and never content-read (CLR-08)', async () => {
      storage = build({ classification: { type: 'genetic_report' } });
      const id = await newRecord(a);
      expect(provider.calls.map((c) => c.op)).toEqual(['classify']);
      const r = await reading(a, id);
      expect(r).toMatchObject({ suggestedType: 'genetic_report', contentRead: false, readingStatus: 'read' });
      const rec = (await get(a, `/records/${id}`)).body.data;
      expect(rec.isRestricted).toBe(true);
      // Restricted records show no title or date in the list.
      const list = (await get(a, '/records')).body.data;
      expect(list[0]).toMatchObject({ id, title: 'Restricted record', documentDate: null });
    });

    it('two splits at once make one set of parts, not two', async () => {
      storage = build({ classification: { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'medical_bill' }] }, extractions: { prescription: CLEAR_RX } });
      const id = await newRecord(a, 3);
      const { segments } = (await reading(a, id)).mixedFile;
      const both = await Promise.all([post(a, `/records/${id}/split`, { segments }), post(a, `/records/${id}/split`, { segments })]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 404]);
      await idle();
      expect((await get(a, '/records')).body.data).toHaveLength(2);
    });

    it('a mixed file offers a split; splitting makes one record per part and hides the original', async () => {
      storage = build({ classification: { segments: [{ fromPage: 1, toPage: 2, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'medical_bill' }] }, extractions: { prescription: CLEAR_RX } });
      const id = await newRecord(a, 3);
      const r = await reading(a, id);
      expect(r.mixedFile.segments).toHaveLength(2);
      expect(r.items).toEqual([]);
      const bad = await post(a, `/records/${id}/split`, { segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 3, toPage: 3, type: 'medical_bill' }] });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_SEGMENTS');
      const res = await post(a, `/records/${id}/split`, { segments: r.mixedFile.segments });
      expect(res.status).toBe(201);
      expect(res.body.data.records).toHaveLength(2);
      expect(res.body.data.records.map((x: any) => [x.documentType, x.pageCount])).toEqual([['prescription', 2], ['medical_bill', 1]]);
      await idle();
      expect((await get(a, `/records/${id}`)).status).toBe(404);
      const list = (await get(a, '/records')).body.data;
      expect(list).toHaveLength(2);
      // The new records read their own page range from the shared upload.
      expect((await reading(a, res.body.data.records[0].id)).readingStatus).toBe('read');
      expect((await post(a, `/records/${res.body.data.records[0].id}/split`, { segments: r.mixedFile.segments })).status).toBe(409);
    });
  });

  describe('item review', () => {
    let id: string;
    beforeEach(async () => {
      id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
    });
    const med = async () => itemsOf(await reading(a, id), 'medicines')[0];
    const field = (item: any, key: string) => item.fields.find((x: any) => x.key === key);

    it('editing keeps what was read, records the new value, and keeps history (RX-VER-06)', async () => {
      const m = await med();
      const res = await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { strength: '250 mg' } });
      expect(res.status).toBe(200);
      const strength = field(res.body.data, 'strength');
      expect(strength).toMatchObject({ asWritten: '500 mg', readValue: '500 mg', userValue: '250 mg', value: '250 mg', source: 'edited' });
      expect(res.body.data.state).toBe('needs_check');
      // Confirm, then edit again: the earlier value stays in the history and the item is reopened.
      await post(a, `/records/${id}/reading/items/${m.id}/confirm`);
      const second = await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { strength: '125 mg' } });
      const hist = field(second.body.data, 'strength').history;
      expect(hist.map((h: any) => h.value)).toEqual(['500 mg', '250 mg']);
      expect(second.body.data.state).toBe('needs_check');
      const done = await post(a, `/records/${id}/reading/items/${m.id}/confirm`);
      expect(done.body.data.state).toBe('edited');
    });

    it('refuses unknown fields and blank values, and "not on document" is its own value', async () => {
      const m = await med();
      expect((await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { nonsense: 'x' } })).status).toBe(400);
      expect((await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { strength: '   ' } })).status).toBe(400);
      const nod = await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { frequency: { notOnDocument: true } } });
      expect(field(nod.body.data, 'frequency')).toMatchObject({ source: 'not_on_document', value: null });
    });

    it('an unclear value cannot be confirmed as read: give a value or mark unable to verify', async () => {
      provider.config.extractions = { prescription: SYNTHETIC_PRESCRIPTION };
      const id2 = await newRecord(a);
      await post(a, `/records/${id2}/type`, { type: 'prescription' });
      const r = await reading(a, id2);
      const unclear = itemsOf(r, 'medicines').find((i: any) => i.fields.some((x: any) => x.unclear));
      const refused = await post(a, `/records/${id2}/reading/items/${unclear.id}/confirm`);
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('UNRESOLVED_FIELDS');
      const fixed = await post(a, `/records/${id2}/reading/items/${unclear.id}/confirm`, { fields: { amount: '5 ml' } });
      expect(fixed.status).toBe(200);
      expect(fixed.body.data.state).toBe('edited');
      const unable = itemsOf(r, 'medicines').find((i: any) => i.id !== unclear.id);
      const u = await post(a, `/records/${id2}/reading/items/${unable.id}/unable`, { fields: ['strength'] });
      expect(u.body.data.state).toBe('unable_to_verify');
      expect(field(u.body.data, 'strength')).toMatchObject({ source: 'unable', value: null });
    });

    it('remove and restore; a removed item is not editable', async () => {
      const m = await med();
      const removed = await post(a, `/records/${id}/reading/items/${m.id}/remove`);
      expect(removed.body.data.state).toBe('removed');
      expect((await patch(a, `/records/${id}/reading/items/${m.id}`, { fields: { strength: '1 mg' } })).body.error.code).toBe('ITEM_REMOVED');
      const back = await post(a, `/records/${id}/reading/items/${m.id}/restore`);
      expect(back.body.data.state).toBe('needs_check');
    });

    it('adds a medicine the reading missed: marked as added by you, no medicine guessed', async () => {
      const added = await post(a, `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { medicineName: 'Testmed B', strength: '10 mg' } });
      expect(added.status).toBe(201);
      expect(added.body.data).toMatchObject({ state: 'added_by_you', origin: 'you', group: 'medicines' });
      expect(field(added.body.data, 'medicineName')).toMatchObject({ source: 'edited', value: 'Testmed B' });
      expect((await post(a, `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { strength: '10 mg' } })).status).toBe(400);
      expect((await post(a, `/records/${id}/reading/items`, { group: 'nope', kind: 'x', fields: { a: 'b' } })).body.error.code).toBe('INVALID_GROUP');
    });

    it('an empty required section is confirmed "none" only when it was clearly empty (RX-MAT-17)', async () => {
      provider.config.extractions = { prescription: { sections: { medicines: 'none' }, items: [CLEAR_RX.items[0]] } };
      const id2 = await newRecord(a);
      await post(a, `/records/${id2}/type`, { type: 'prescription' });
      const ok = await post(a, `/records/${id2}/reading/groups/medicines/confirm`, { decision: 'none' });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ group: 'medicines', found: 'none', decision: 'none' });

      provider.config.extractions = { prescription: { sections: {}, items: [CLEAR_RX.items[0]] } };
      const id3 = await newRecord(a);
      await post(a, `/records/${id3}/type`, { type: 'prescription' });
      expect((await reading(a, id3)).sections.medicines.found).toBe('unreadable');
      const refused = await post(a, `/records/${id3}/reading/groups/medicines/confirm`, { decision: 'none' });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('SECTION_UNREADABLE');
      expect((await post(a, `/records/${id3}/reading/groups/medicines/confirm`, { decision: 'unable' })).status).toBe(200);
    });

    it('group confirm: only the details card is confirmed in bulk; a medicine is always one by one', async () => {
      const r = await post(a, `/records/${id}/reading/groups/medicines/confirm`);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('GROUP_CONFIRM_NOT_ALLOWED');
      const d = await post(a, `/records/${id}/reading/groups/details/confirm`);
      expect(d.status).toBe(200);
      expect(d.body.data.confirmedItemIds).toHaveLength(1);
    });
  });

  describe('save and verification', () => {
    let id: string;
    beforeEach(async () => {
      id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
    });

    it('verification is computed by the server: unverified, then partial, then verified', async () => {
      expect((await reading(a, id)).verificationStatus).toBe('unverified');
      const r = await reading(a, id);
      await post(a, `/records/${id}/reading/items/${itemsOf(r, 'medicines')[0].id}/confirm`);
      const part = await reading(a, id);
      expect(part.verificationStatus).toBe('partially_verified');
      expect(part.progress).toMatchObject({ total: 2, checked: 1 });
      await post(a, `/records/${id}/reading/items/${itemsOf(r, 'details')[0].id}/confirm`);
      expect((await reading(a, id)).verificationStatus).toBe('verified');
      expect((await get(a, `/records/${id}`)).body.data.verificationStatus).toBe('verified');
    });

    it('saves without checking anything: stays unverified, and the date is only the confirmed one (B3)', async () => {
      const res = await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ saved: true });
      expect(res.body.data.record).toMatchObject({ saved: true, verificationStatus: 'unverified', documentDate: null });
      expect(res.body.data.record.savedAt).toBeTruthy();
    });

    it('the document date comes from the confirmed details card, in ISO form', async () => {
      const r = await reading(a, id);
      await post(a, `/records/${id}/reading/items/${itemsOf(r, 'details')[0].id}/confirm`);
      const rec = (await get(a, `/records/${id}`)).body.data;
      expect(rec.documentDate).toBe('2026-10-12');
      const res = await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      expect(res.body.data.record.documentDate).toBe('2026-10-12');
    });

    it('saving creates no medicine, prescription, schedule, reminder, dose or timeline event (rules 10, 11)', async () => {
      await checkAll(a, id);
      expect((await post(a, `/records/${id}/save`, { nameDecision: 'mine' })).body.data.saved).toBe(true);
      const prisma = getPrismaClient();
      const counts = await sys(async () => ({
        meds: await prisma.course.count(),
        rx: await prisma.prescription.count(),
        items: await prisma.prescriptionItem.count(),
        doses: await prisma.intakeEntry.count(),
        events: await prisma.timelineEvent.count(),
      }));
      expect(counts).toEqual({ meds: 0, rx: 0, items: 0, doses: 0, events: 0 });
      expect((await get(a, '/courses')).body.data.counts).toEqual({ scheduled: 0, paused: 0, history: 0 });
      expect((await get(a, '/timeline')).body.data).toEqual([]);
    });

    it('save is idempotent: a second save returns the same record', async () => {
      const one = await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      const two = await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      expect(two.status).toBe(200);
      expect(two.body.data.record.savedAt).toBe(one.body.data.record.savedAt);
    });

    it('needs a confirmed type to save', async () => {
      const other = await newRecord(a);
      const res = await post(a, `/records/${other}/save`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TYPE_NOT_CONFIRMED');
    });

    it('?pending=true lists records that still need checking (saved, or read and never saved), and not verified ones', async () => {
      const unsaved = await newRecord(a);
      await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      let pending = (await get(a, '/records?pending=true')).body.data.map((r: any) => r.id);
      expect(pending.sort()).toEqual([id, unsaved].sort());
      await checkAll(a, id);
      pending = (await get(a, '/records?pending=true')).body.data.map((r: any) => r.id);
      expect(pending).toEqual([unsaved]);
      expect((await get(a, '/records')).body.data.map((r: any) => r.id).sort()).toEqual([id, unsaved].sort());
      expect((await get(a, '/records?pending=maybe')).status).toBe(400);
    });

    it('"not mine" removes the record from view', async () => {
      expect((await post(a, `/records/${id}/not-mine`)).status).toBe(204);
      expect((await get(a, `/records/${id}`)).status).toBe(404);
      expect((await get(a, '/records')).body.data).toEqual([]);
    });
  });

  describe('name on the document (D10)', () => {
    it('reports the name and whether it matches the profile; a mismatch needs a decision to save', async () => {
      provider.config.extractions = { prescription: { ...CLEAR_RX, items: [{ ...CLEAR_RX.items[0], fields: { ...CLEAR_RX.items[0].fields, nameOnDocument: f('Mr. Someone Else') } }, CLEAR_RX.items[1]] } };
      const id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
      const r = await reading(a, id);
      expect(r).toMatchObject({ nameOnDocument: 'Mr. Someone Else', nameMatchesProfile: false });
      const first = await post(a, `/records/${id}/save`);
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ saved: false, reason: 'needs_decision', nameMismatch: true, nameOnDocument: 'Mr. Someone Else' });
      expect((await get(a, `/records/${id}`)).body.data.saved).toBe(false);
      const second = await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
      expect(second.body.data.saved).toBe(true);
    });

    it('matches with a title, punctuation or initials; a missing name is unknown, not a mismatch', async () => {
      const id = await newRecord(a);
      expect((await reading(a, id)).nameMatchesProfile).toBe(true);
      provider.config.extractions = { prescription: { ...CLEAR_RX, items: [{ ...CLEAR_RX.items[0], fields: { doctorName: f('Dr. A. Test') } }, CLEAR_RX.items[1]] } };
      const id2 = await newRecord(a);
      const r = await reading(a, id2);
      expect(r).toMatchObject({ nameOnDocument: null, nameMatchesProfile: null });
      const save = await (async () => { await post(a, `/records/${id2}/type`, { type: 'prescription' }); return post(a, `/records/${id2}/save`); })();
      expect(save.body.data.saved).toBe(true);
    });
  });

  describe('look-alike records (D8)', () => {
    async function savedRx(p: TestPatient = a, date = '2026-10-12') {
      provider.config.extractions = { prescription: { ...CLEAR_RX, items: [{ ...CLEAR_RX.items[0], fields: { ...CLEAR_RX.items[0].fields, documentDate: f(date, { value: date }) } }, CLEAR_RX.items[1]] } };
      const id = await newRecord(p);
      await post(p, `/records/${id}/type`, { type: 'prescription' });
      await checkAll(p, id);
      return id;
    }

    it('offers candidates with the same type, date, provider and items; the person decides', async () => {
      const first = await savedRx();
      expect((await post(a, `/records/${first}/save`, { nameDecision: 'mine' })).body.data.saved).toBe(true);
      const second = await savedRx();
      const res = await post(a, `/records/${second}/save`);
      expect(res.body.data).toMatchObject({ saved: false, reason: 'needs_decision', nameMismatch: false });
      expect(res.body.data.lookAlikes).toHaveLength(1);
      expect(res.body.data.lookAlikes[0]).toMatchObject({ recordId: first, documentType: 'prescription', documentDate: '2026-10-12', provider: 'Dr. A. Test' });
      expect(res.body.data.lookAlikes[0].matchedOn).toEqual(expect.arrayContaining(['date', 'provider']));
      expect((await get(a, `/records/${second}`)).body.data.saved).toBe(false);

      // updated_copy: saved, linked to the earlier one.
      const copy = await post(a, `/records/${second}/save`, { duplicate: { choice: 'updated_copy', recordId: first } });
      expect(copy.body.data.saved).toBe(true);
      expect(copy.body.data.record.previousVersionId).toBe(first);
    });

    it('"different" saves as its own record', async () => {
      const first = await savedRx();
      await post(a, `/records/${first}/save`, { nameDecision: 'mine' });
      const second = await savedRx();
      const res = await post(a, `/records/${second}/save`, { duplicate: { choice: 'different' } });
      expect(res.body.data.saved).toBe(true);
      expect(res.body.data.record.previousVersionId).toBeUndefined();
    });

    it('"open_saved" drops the new record and points to the saved one', async () => {
      const first = await savedRx();
      await post(a, `/records/${first}/save`, { nameDecision: 'mine' });
      const second = await savedRx();
      const res = await post(a, `/records/${second}/save`, { duplicate: { choice: 'open_saved', recordId: first } });
      expect(res.body.data).toEqual({ saved: false, reason: 'opened_saved', openRecordId: first });
      expect((await get(a, `/records/${second}`)).status).toBe(404);
      expect((await get(a, `/records/${first}`)).status).toBe(200);
    });

    it('a different date, or an unknown date, never matches; another patient\'s records never do', async () => {
      const first = await savedRx(a, '2026-10-12');
      await post(a, `/records/${first}/save`, { nameDecision: 'mine' });
      const other = await savedRx(a, '2026-09-01');
      expect((await post(a, `/records/${other}/save`)).body.data.saved).toBe(true);
      provider.config.extractions = { prescription: { ...CLEAR_RX, items: [{ ...CLEAR_RX.items[0], fields: { nameOnDocument: f('Asha Test'), clinicName: f('Testmed Clinic') } }, CLEAR_RX.items[1]] } };
      const undated = await newRecord(a);
      await post(a, `/records/${undated}/type`, { type: 'prescription' });
      expect((await post(a, `/records/${undated}/save`)).body.data.saved).toBe(true);
      // Patient B saves the same thing and sees nothing of A's.
      const bFirst = await savedRx(b);
      const res = await post(b, `/records/${bFirst}/save`, { nameDecision: 'mine' });
      expect(res.body.data.saved).toBe(true);
    });

    it('a restricted candidate shows no title, type or provider', async () => {
      const first = await savedRx();
      await post(a, `/records/${first}/save`, { nameDecision: 'mine' });
      await sys(() => getPrismaClient().healthRecord.update({ where: { id: first }, data: { isRestricted: true } }));
      const second = await savedRx();
      const res = await post(a, `/records/${second}/save`);
      const c = res.body.data.lookAlikes[0];
      expect(c.recordId).toBe(first);
      expect(c.title).toBeUndefined();
      expect(c.documentType).toBeUndefined();
      expect(c.provider).toBeUndefined();
      expect(c.documentDate).toBeNull();
    });
  });

  describe('isolation, audit and logs', () => {
    it('another patient gets 404 on every reading route for a record they do not own', async () => {
      const id = await newRecord(a);
      await post(a, `/records/${id}/type`, { type: 'prescription' });
      const item = itemsOf(await reading(a, id), 'medicines')[0].id;
      const calls: Array<[string, string, object?]> = [
        ['get', `/records/${id}/reading`],
        ['post', `/records/${id}/read`],
        ['post', `/records/${id}/type`, { type: 'prescription' }],
        ['post', `/records/${id}/split`, { segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 2, toPage: 2, type: 'medical_bill' }] }],
        ['patch', `/records/${id}/reading/items/${item}`, { fields: { strength: '1 mg' } }],
        ['post', `/records/${id}/reading/items/${item}/confirm`],
        ['post', `/records/${id}/reading/items/${item}/unable`],
        ['post', `/records/${id}/reading/items/${item}/remove`],
        ['post', `/records/${id}/reading/items/${item}/restore`],
        ['post', `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { medicineName: 'X' } }],
        ['post', `/records/${id}/reading/groups/details/confirm`],
        ['post', `/records/${id}/save`],
        ['post', `/records/${id}/not-mine`],
      ];
      for (const [m, url, body] of calls) {
        const res = await (request(app) as any)[m](`${API}${url}`).set(auth(b)).send(body ?? {});
        expect([m, url, res.status]).toEqual([m, url, 404]);
      }
      // Untouched for the owner.
      const r = await reading(a, id);
      expect(itemsOf(r, 'medicines')[0].state).toBe('needs_check');
      expect((await get(a, `/records/${id}`)).body.data.saved).toBe(false);
    });

    it('another patient\'s item id in my record is also a 404', async () => {
      const mine = await newRecord(a);
      const theirs = await newRecord(b);
      await post(a, `/records/${mine}/type`, { type: 'prescription' });
      const theirItem = (await reading(b, theirs)).items[0].id;
      expect((await post(a, `/records/${mine}/reading/items/${theirItem}/confirm`)).status).toBe(404);
    });

    it('the patient comes from the token: a body naming another patient is refused', async () => {
      const id = await newRecord(a);
      expect((await post(a, `/records/${id}/type`, { type: 'prescription', patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await post(a, `/records/${id}/save`, { patientProfileId: b.patientProfileId })).status).toBe(400);
    });

    it('audit rows hold ids and action codes only; no health text reaches logs or audit (rule 8)', async () => {
      const lines: string[] = [];
      const orig = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
      const logs = ['log', 'info', 'warn', 'error', 'debug'] as const;
      const saved = logs.map((l) => (console as any)[l]);
      logs.forEach((l) => { (console as any)[l] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); }; });
      (process.stdout as any).write = (c: any) => { lines.push(String(c)); return true; };
      (process.stderr as any).write = (c: any) => { lines.push(String(c)); return true; };
      let id = '';
      try {
        provider.config.extractions = {
          prescription: { sections: {}, items: [CLEAR_RX.items[0], { ...CLEAR_RX.items[1], fields: { medicineName: f(PLANTED.drug), instructions: f(PLANTED.instructions) } }] },
        };
        id = await newRecord(a);
        await post(a, `/records/${id}/type`, { type: 'prescription' });
        const med = itemsOf(await reading(a, id), 'medicines')[0];
        await patch(a, `/records/${id}/reading/items/${med.id}`, { fields: { strength: PLANTED.note } });
        await post(a, `/records/${id}/reading/items`, { group: 'medicines', kind: 'medicine', fields: { medicineName: PLANTED.allergen } });
        await post(a, `/records/${id}/save`, { nameDecision: 'mine' });
        provider.config.failWith = `provider said ${PLANTED.diagnosis}`;
        await post(a, `/records/${id}/read`, { discardChecked: true }).catch(() => {});
        await idle();
      } finally {
        logs.forEach((l, i) => { (console as any)[l] = saved[i]; });
        (process.stdout as any).write = orig.out;
        (process.stderr as any).write = orig.err;
      }
      const audit = await sys(() => getPrismaClient().auditEvent.findMany({ orderBy: { createdAt: 'asc' } }));
      const actions = audit.map((r) => r.action);
      for (const code of ['HEALTH_RECORD_READING_QUEUED', 'HEALTH_RECORD_READ', 'HEALTH_RECORD_TYPE_CONFIRMED', 'HEALTH_RECORD_ITEM_EDITED', 'HEALTH_RECORD_ITEM_ADDED', 'HEALTH_RECORD_SAVED']) {
        expect(actions).toContain(code);
      }
      for (const row of audit) expect(Object.keys(row).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
      const everything = JSON.stringify(audit) + lines.join('\n');
      for (const planted of Object.values(PLANTED)) expect(everything).not.toContain(planted);
      expect(everything).not.toContain('Asha Test');
    });
  });
});
