import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getBasePrismaClient, getPrismaClient } from '../src/modules/persistence/database.js';
import { ImplantService, type ImplantRow, type ImplantStore } from '../src/modules/health-profile/implants.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';

describe('Plan v2 Phase 3 T1: implants and the emergency contact', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let b: TestPatient;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test', emailAccount: true });
    b = await createPatient({ fullName: 'Ravi Test', emailAccount: true });
    app = createApp();
  });

  const as = (p: TestPatient) => ({
    get: (url: string) => request(app).get(`${API}/patient${url}`).set('Authorization', p.token),
    post: (url: string, body?: object) => request(app).post(`${API}/patient${url}`).set('Authorization', p.token).send(body ?? {}),
    put: (url: string, body: object) => request(app).put(`${API}/patient${url}`).set('Authorization', p.token).send(body),
    patch: (url: string, body: object) => request(app).patch(`${API}/patient${url}`).set('Authorization', p.token).send(body),
    del: (url: string, body?: object) => request(app).delete(`${API}/patient${url}`).set('Authorization', p.token).send(body ?? {}),
  });

  describe('implants', () => {
    it('adds, lists and keeps what was typed; missing values stay missing', async () => {
      const res = await as(a).post('/implants', { name: '  Pacemaker ', kind: 'PACEMAKER', bodyLocation: 'Left chest', placedYear: 2022, placedMonth: 3, serialNumber: 'SN-TEST-1234' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ name: 'Pacemaker', kind: 'PACEMAKER', bodyLocation: 'Left chest', placedYear: 2022, placedMonth: 3, hospital: null, brandModel: null, notes: null, serialNumber: 'SN-TEST-1234', removedAt: null, source: 'USER' });
      const bare = await as(a).post('/implants', { name: 'Testmed knee', hospital: '   ' });
      expect(bare.body.data).toMatchObject({ kind: null, bodyLocation: null, placedYear: null, placedMonth: null, hospital: null });
      const list = await as(a).get('/implants');
      expect(list.body.data.implants.map((i: any) => i.name)).toEqual(['Pacemaker', 'Testmed knee']);
      expect(list.body.data.removed).toEqual([]);
    });

    it('validates: name required, enums, strict body, no client patient id, date rules', async () => {
      const post = (body: object) => as(a).post('/implants', body);
      expect((await post({})).status).toBe(400);
      expect((await post({ name: '' })).status).toBe(400);
      expect((await post({ name: 'x'.repeat(101) })).status).toBe(400);
      expect((await post({ name: 'Stent', kind: 'ROBOT' })).status).toBe(400);
      expect((await post({ name: 'Stent', patientProfileId: b.patientProfileId })).status).toBe(400);
      expect((await post({ name: 'Stent', placedMonth: 13, placedYear: 2020 })).status).toBe(400);
      // A month with no year is never guessed into a date.
      const monthOnly = await post({ name: 'Stent', placedMonth: 5 });
      expect(monthOnly.status).toBe(400);
      expect(monthOnly.body.error.fields[0].path).toBe('placedMonth');
      const future = await post({ name: 'Stent', placedYear: new Date().getUTCFullYear() + 1 });
      expect(future.status).toBe(400);
      expect((await as(a).get('/implants')).body.data.implants).toEqual([]);
    });

    it('edits, merges the date on the stored values, and clearing the year clears the month', async () => {
      const id = (await as(a).post('/implants', { name: 'Stent', placedYear: 2020, placedMonth: 6 })).body.data.id;
      const edited = await as(a).patch(`/implants/${id}`, { brandModel: 'Testmed A', placedMonth: null });
      expect(edited.body.data).toMatchObject({ name: 'Stent', brandModel: 'Testmed A', placedYear: 2020, placedMonth: null });
      const cleared = await as(a).patch(`/implants/${id}`, { placedYear: null });
      expect(cleared.body.data).toMatchObject({ placedYear: null, placedMonth: null });
      expect((await as(a).patch(`/implants/${id}`, { placedMonth: 4 })).status).toBe(400);
    });

    it('removes with a reason, keeps the row as history, and restores', async () => {
      const id = (await as(a).post('/implants', { name: 'Knee replacement' })).body.data.id;
      expect((await as(a).del(`/implants/${id}`, { reason: 'TAKEN_OUT' })).status).toBe(204);
      let list = (await as(a).get('/implants')).body.data;
      expect(list.implants).toEqual([]);
      expect(list.removed[0]).toMatchObject({ id, removalReason: 'TAKEN_OUT' });
      expect(list.removed[0].removedAt).toEqual(expect.any(String));
      const kept = (await sys(() => getPrismaClient().implant.findUnique({ where: { id } })))!;
      expect(kept.deletedAt).toBeInstanceOf(Date);
      expect((await as(a).del(`/implants/${id}`)).status).toBe(404);
      expect((await as(a).patch(`/implants/${id}`, { notes: 'x' })).status).toBe(404);
      expect((await as(a).del(`/implants/${crypto.randomUUID()}`)).status).toBe(404);
      const restored = await as(a).post(`/implants/${id}/restore`);
      expect(restored.status).toBe(200);
      expect(restored.body.data).toMatchObject({ id, removalReason: null, removedAt: null });
      list = (await as(a).get('/implants')).body.data;
      expect(list.implants).toHaveLength(1);
      expect((await as(a).post(`/implants/${id}/restore`)).status).toBe(404);
    });

    it('a bad removal reason is refused without removing', async () => {
      const id = (await as(a).post('/implants', { name: 'Stent' })).body.data.id;
      expect((await as(a).del(`/implants/${id}`, { reason: 'BECAUSE' })).status).toBe(400);
      expect((await as(a).get('/implants')).body.data.implants).toHaveLength(1);
    });

    it('date check uses the clock: this year is fine up to this month', async () => {
      const store = { create: async (_p: string, input: object) => ({ id: 'x', createdAt: new Date(), updatedAt: new Date(), deletedAt: null, removalReason: null, patientProfileId: 'p', ...input }) as ImplantRow, getBirthDate: async () => null } as unknown as ImplantStore;
      const svc = new ImplantService(store, () => new Date('2026-12-10T00:00:00Z'));
      expect((await svc.add('u', 'p', { name: 'Stent', placedYear: 2026, placedMonth: 12 })).ok).toBe(true);
      expect((await svc.add('u', 'p', { name: 'Stent', placedYear: 2026 })).ok).toBe(true);
      expect((await svc.add('u', 'p', { name: 'Stent', placedYear: 2027 })).ok).toBe(false);
      const r = await svc.add('u', 'p', { name: 'Stent', placedYear: 2026, placedMonth: 1 });
      expect(r.ok).toBe(true);
    });
  });

  describe('emergency contact', () => {
    it('starts empty (null), saves with the phone as E.164, and replaces as a whole', async () => {
      expect((await as(a).get('/emergency-contact')).body).toEqual({ data: null });
      const saved = await as(a).put('/emergency-contact', { name: ' Ravi Test ', relationship: 'Brother', phone: '98765 43210' });
      expect(saved.status).toBe(200);
      expect(saved.body.data).toMatchObject({ name: 'Ravi Test', relationship: 'Brother', phone: '+919876543210' });
      const intl = await as(a).put('/emergency-contact', { name: 'Ravi Test', phone: '+44 7400 123456' });
      expect(intl.body.data).toMatchObject({ name: 'Ravi Test', relationship: null, phone: '+447400123456' });
      expect((await as(a).get('/emergency-contact')).body.data).toMatchObject({ relationship: null, phone: '+447400123456' });
      // Each part is optional on its own: a missing part stays missing.
      const phoneless = await as(a).put('/emergency-contact', { name: 'Ravi Test', relationship: '   ' });
      expect(phoneless.body.data).toMatchObject({ phone: null, relationship: null });
    });

    it('refuses a bad phone, an empty contact, unknown fields and a client patient id', async () => {
      for (const body of [{ name: 'Ravi Test', phone: 'call me' }, { phone: '12345' }, { phone: '+99 123' }, {}, { name: '  ' }, { name: 'x'.repeat(101) }, { name: 'Ravi Test', patientProfileId: b.patientProfileId }, { name: 'Ravi Test', email: 'a@b.c' }]) {
        const res = await as(a).put('/emergency-contact', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect((await as(a).get('/emergency-contact')).body.data).toBeNull();
    });

    it('deletes, and a second delete is 404', async () => {
      await as(a).put('/emergency-contact', { name: 'Ravi Test' });
      expect((await as(a).del('/emergency-contact')).status).toBe(204);
      expect((await as(a).get('/emergency-contact')).body.data).toBeNull();
      expect((await as(a).del('/emergency-contact')).status).toBe(404);
    });
  });

  describe('another patient is never reachable (rule 4)', () => {
    it('implants: every id route is 404 for B and leaves A unchanged; lists are isolated', async () => {
      const id = (await as(a).post('/implants', { name: 'Pacemaker', notes: 'planted' })).body.data.id;
      expect((await as(b).patch(`/implants/${id}`, { notes: 'taken over' })).status).toBe(404);
      expect((await as(b).del(`/implants/${id}`)).status).toBe(404);
      expect((await as(b).post(`/implants/${id}/restore`)).status).toBe(404);
      expect((await as(b).get('/implants')).body.data).toEqual({ implants: [], removed: [] });
      // B restoring A's removed implant is also 404.
      await as(a).del(`/implants/${id}`);
      expect((await as(b).post(`/implants/${id}/restore`)).status).toBe(404);
      expect((await as(b).get('/implants')).body.data.removed).toEqual([]);
      const mine = (await as(a).get('/implants')).body.data.removed;
      expect(mine[0]).toMatchObject({ id, notes: 'planted' });
    });

    it('implants: a malformed id is 404 before any handler, never 400 or 500', async () => {
      for (const bad of ['not-a-uuid', '123', '%27%20OR%201=1', 'x'.repeat(200)]) {
        expect((await as(a).patch(`/implants/${bad}`, { notes: 'x' })).status).toBe(404);
        expect((await as(a).del(`/implants/${bad}`)).status).toBe(404);
        expect((await as(a).post(`/implants/${bad}/restore`)).status).toBe(404);
      }
    });

    it('emergency contact: B sees none of A, cannot delete it, and writes only their own', async () => {
      await as(a).put('/emergency-contact', { name: 'Ravi Test', phone: '9876543210' });
      expect((await as(b).get('/emergency-contact')).body.data).toBeNull();
      expect((await as(b).del('/emergency-contact')).status).toBe(404);
      await as(b).put('/emergency-contact', { name: 'Meera Test' });
      expect((await as(a).get('/emergency-contact')).body.data).toMatchObject({ name: 'Ravi Test', phone: '+919876543210' });
      expect((await as(b).get('/emergency-contact')).body.data).toMatchObject({ name: 'Meera Test', phone: null });
    });

    it('all new routes need a signed-in patient', async () => {
      for (const [m, url] of [['get', '/implants'], ['post', '/implants'], ['get', '/emergency-contact'], ['put', '/emergency-contact'], ['delete', '/emergency-contact']] as const) {
        expect((await (request(app) as any)[m](`${API}/patient${url}`)).status).toBe(401);
      }
    });

    it('row-level security alone hides the rows from another patient (no query filter needed)', async () => {
      await as(a).post('/implants', { name: 'Pacemaker' });
      await as(a).put('/emergency-contact', { name: 'Ravi Test' });
      const { asPatient } = await import('./support/db.js');
      const seen = await asPatient(b.patientProfileId, async () => ({
        implants: await getPrismaClient().implant.count(),
        contacts: await getPrismaClient().emergencyContact.count(),
      }));
      expect(seen).toEqual({ implants: 0, contacts: 0 });
    });
  });

  describe('T2: audit rows are ids and action codes only', () => {
    const PLANTED = ['Planted-Pacemaker-Quux', 'planted-where-corge', 'Planted-Hosp-Grault', 'Planted-Brand-Garply', 'PLANTED-SERIAL-9876', 'planted-notes-waldo', 'Planted-Contact-Fred', 'Planted-Relation-Plugh', '9123456780', '+919123456780', 'Planted-Allergen-Xyzzy', 'planted-reaction-thud', 'AB_NEG', '171.3', '66.6'];
    const auditRows = () => sys(() => getBasePrismaClient().auditEvent.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'asc' } }));

    it('every create, update and delete writes one code, with ids only', async () => {
      const pf = as(a);
      await pf.put('/health-profile', { height: { value: 171.3, unit: 'cm' }, weight: { value: 66.6, unit: 'kg' }, bloodGroup: 'AB_NEG' });
      const allergy = await pf.post('/allergies', { allergenAsTyped: 'Planted-Allergen-Xyzzy', reaction: 'planted-reaction-thud', severity: 'SEVERE' });
      await pf.patch(`/allergies/${allergy.body.data.id}`, { reaction: 'planted-reaction-thud' });
      await pf.del(`/allergies/${allergy.body.data.id}`);
      const implant = await pf.post('/implants', { name: 'Planted-Pacemaker-Quux', kind: 'PACEMAKER', bodyLocation: 'planted-where-corge', hospital: 'Planted-Hosp-Grault', brandModel: 'Planted-Brand-Garply', serialNumber: 'PLANTED-SERIAL-9876', notes: 'planted-notes-waldo', placedYear: 2020 });
      await pf.patch(`/implants/${implant.body.data.id}`, { notes: 'planted-notes-waldo' });
      await pf.del(`/implants/${implant.body.data.id}`, { reason: 'OTHER' });
      await pf.post(`/implants/${implant.body.data.id}/restore`);
      await pf.put('/emergency-contact', { name: 'Planted-Contact-Fred', relationship: 'Planted-Relation-Plugh', phone: '9123456780' });
      await pf.put('/emergency-contact', { name: 'Planted-Contact-Fred', phone: '9123456780' });
      await pf.del('/emergency-contact');

      const rows = await auditRows();
      expect(rows.map((r) => [r.action, r.resourceType])).toEqual([
        ['HEALTH_PROFILE_UPDATED', 'HEALTH_PROFILE'],
        // Plan v2 Phase 9 D12: the weight sent with the profile is a new reading.
        ['MEASUREMENT_CREATED', 'MEASUREMENT'],
        ['ALLERGY_CREATED', 'ALLERGY'],
        ['ALLERGY_UPDATED', 'ALLERGY'],
        ['ALLERGY_DELETED', 'ALLERGY'],
        ['IMPLANT_CREATED', 'IMPLANT'],
        ['IMPLANT_UPDATED', 'IMPLANT'],
        ['IMPLANT_DELETED', 'IMPLANT'],
        ['IMPLANT_RESTORED', 'IMPLANT'],
        ['EMERGENCY_CONTACT_CREATED', 'EMERGENCY_CONTACT'],
        ['EMERGENCY_CONTACT_UPDATED', 'EMERGENCY_CONTACT'],
        ['EMERGENCY_CONTACT_DELETED', 'EMERGENCY_CONTACT'],
      ]);
      // The resource id is the row's own id (the patient's id for the profile and the contact).
      expect(rows[0]!.resourceId).toBe(a.patientProfileId);
      expect(rows[2]!.resourceId).toBe(allergy.body.data.id);
      expect(rows[5]!.resourceId).toBe(implant.body.data.id);
      expect(rows[9]!.resourceId).toBe(a.patientProfileId);
      const text = JSON.stringify(rows);
      for (const planted of PLANTED) expect(text).not.toContain(planted);
      // Only these columns exist, so nothing else can carry a value.
      expect(Object.keys(rows[0]!).sort()).toEqual(['action', 'createdAt', 'id', 'patientProfileId', 'resourceId', 'resourceType', 'userId']);
    });

    it('refused and not-found calls write no audit row', async () => {
      await as(a).put('/health-profile', { height: { value: 999, unit: 'cm' } });
      await as(a).post('/implants', { name: '' });
      await as(a).put('/emergency-contact', { phone: 'x' });
      await as(a).patch(`/implants/${crypto.randomUUID()}`, { notes: 'x' });
      await as(a).del(`/implants/${crypto.randomUUID()}`);
      await as(a).del('/emergency-contact');
      const id = (await as(a).post('/implants', { name: 'Stent' })).body.data.id;
      await as(b).patch(`/implants/${id}`, { notes: 'x' });
      await as(b).del(`/implants/${id}`);
      expect((await auditRows()).map((r) => r.action)).toEqual(['IMPLANT_CREATED']);
      expect(await sys(() => getBasePrismaClient().auditEvent.count({ where: { userId: b.userId } }))).toBe(0);
    });
  });

  describe('T2: no health values in logs', () => {
    const lines: string[] = [];
    let spies: Array<{ mockRestore: () => void }> = [];
    beforeEach(() => {
      lines.length = 0;
      const capture = (...args: unknown[]) => lines.push(args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
      spies = [
        vi.spyOn(console, 'log').mockImplementation(capture),
        vi.spyOn(console, 'info').mockImplementation(capture),
        vi.spyOn(console, 'warn').mockImplementation(capture),
        vi.spyOn(console, 'error').mockImplementation(capture),
        vi.spyOn(process.stdout, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
        vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (capture(String(c)), true)) as any),
      ];
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    it('across implants and the emergency contact: success, refusal and not-found', async () => {
      const pf = as(a);
      const imp = await pf.post('/implants', { name: 'Planted-Pacemaker-Quux', hospital: 'Planted-Hosp-Grault', serialNumber: 'PLANTED-SERIAL-9876', notes: 'planted-notes-waldo' });
      await pf.post('/implants', { name: 'Planted-Pacemaker-Quux', kind: 'Planted-Bad-Kind' });
      await pf.patch(`/implants/${imp.body.data.id}`, { notes: 'planted-notes-waldo', placedMonth: 3 });
      await as(b).patch(`/implants/${imp.body.data.id}`, { notes: 'planted-notes-waldo' });
      await pf.del(`/implants/${imp.body.data.id}`, { reason: 'Planted-Bad-Reason' });
      await pf.del(`/implants/${imp.body.data.id}`, { reason: 'OTHER' });
      await pf.put('/emergency-contact', { name: 'Planted-Contact-Fred', relationship: 'Planted-Relation-Plugh', phone: '9123456780' });
      await pf.put('/emergency-contact', { name: 'Planted-Contact-Fred', phone: 'planted-bad-phone-55' });
      await pf.del('/emergency-contact');
      const text = lines.join('\n');
      for (const planted of ['Planted-', 'planted-', 'PLANTED-SERIAL', '9123456780']) expect(text).not.toContain(planted);
    });
  });

  describe('T2 / D3: allergies, implants and the contact trigger nothing', () => {
    const TABLES_ALLOWED_TO_CHANGE = new Set(['allergies', 'health_profiles', 'implants', 'emergency_contacts', 'audit_events']);

    async function counts(): Promise<Record<string, number>> {
      const prisma = getBasePrismaClient();
      const tables = await sys(() => prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
      const out: Record<string, number> = {};
      for (const { tablename } of tables) {
        const [{ n }] = await sys(() => prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${tablename}"`)) as { n: number }[];
        out[tablename] = n;
      }
      return out;
    }

    it('saving, editing and removing a severe allergy changes no table but its own, and creates no warning, reminder or timeline entry', async () => {
      const before = await counts();
      const pf = as(a);
      const made = await pf.post('/allergies', { allergenAsTyped: 'Testmed A', matchedName: 'Penicillin', severity: 'SEVERE', reaction: 'Swelling' });
      await pf.patch(`/allergies/${made.body.data.id}`, { severity: 'MODERATE' });
      await pf.put('/health-profile', { bloodGroup: 'O_POS' });
      await pf.post('/implants', { name: 'Pacemaker', kind: 'PACEMAKER' });
      await pf.put('/emergency-contact', { name: 'Ravi Test', phone: '9876543210' });
      await pf.del(`/allergies/${made.body.data.id}`);
      const after = await counts();
      const changed = Object.keys(after).filter((t) => after[t] !== before[t]);
      expect(changed.filter((t) => !TABLES_ALLOWED_TO_CHANGE.has(t))).toEqual([]);
      for (const t of ['courses', 'schedule_versions', 'intake_entries', 'timeline_events', 'prescriptions']) expect(after[t]).toBe(before[t]);

      // The medication views carry no allergy fields at all.
      for (const url of [`${API}/courses`, `${API}/today`, `${API}/timeline`]) {
        const res = await request(app).get(url).set('Authorization', a.token);
        expect(JSON.stringify(res.body).toLowerCase()).not.toMatch(/allerg|warning|interaction/);
      }
    });
  });
});
