import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { toCentimetres, toKilograms } from '../src/modules/health-profile/units.js';

const API = '/api/v1';
let A: string;
let B: string;

describe('Phase 6: health profile and allergies (tasks 5 and 6)', () => {
  useDb();
  let app: Express;
  let patientA: TestPatient;
  beforeEach(async () => {
    // Mock email-style accounts with no name given: signup stores the placeholder until S03.
    patientA = await createPatient({ fullName: 'Patient Profile', emailAccount: true });
    A = patientA.token;
    B = (await createPatient({ fullName: 'Patient Profile', emailAccount: true })).token;
    app = createApp();
  });

  const get = (token = A) => request(app).get(`${API}/patient/health-profile`).set('Authorization', token);
  const put = (body: object, token = A) => request(app).put(`${API}/patient/health-profile`).set('Authorization', token).send(body);
  const addAllergy = (body: object, token = A) => request(app).post(`${API}/patient/allergies`).set('Authorization', token).send(body);

  describe('health profile', () => {
    it('starts empty, with every field null', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        heightCm: null, heightUnit: null, heightValue: null, weightKg: null, weightUnit: null, weightValue: null,
        bloodGroup: null, allergyStatus: null, allergies: [],
      });
    });

    it('converts exactly and keeps the typed unit (hard rule 6)', async () => {
      const res = await put({ height: { value: 64, unit: 'in' }, weight: { value: 130, unit: 'lb' } });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ heightCm: 162.56, heightUnit: 'in', heightValue: 64, weightUnit: 'lb', weightValue: 130 });
      // Height is stored exactly in decimal. Weight is a reading now (Plan v2 Phase 9 D12): the number as typed, in its unit, never converted.
      const stored = (await sys(() => getPrismaClient().healthProfile.findUnique({ where: { patientProfileId: patientA.patientProfileId } })))!;
      expect(stored.heightCm!.toString()).toBe('162.56');
      expect(stored.weightKg).toBeNull();
      const reading = (await sys(() => getPrismaClient().measurement.findMany({ where: { patientProfileId: patientA.patientProfileId } })))[0]!;
      expect([reading.type, reading.valueText, reading.unit, reading.source]).toEqual(['WEIGHT', '130', 'lb', 'USER']);
      // The older figure is derived from the reading for clients that still read it: 130 × 0.45359237 = 58.9670081.
      expect(res.body.data.weightKg).toBe(58.9670081);
    });

    it('conversion helpers are exact for every tenth across the range', () => {
      for (let tenths = 120; tenths <= 980; tenths++) {
        const inches = tenths / 10;
        expect(toCentimetres(inches, 'in').div('2.54').toNumber()).toBe(inches);
      }
      for (let tenths = 50; tenths <= 7700; tenths += 7) {
        const lb = tenths / 10;
        expect(toKilograms(lb, 'lb').div('0.45359237').toNumber()).toBe(lb);
      }
    });

    it('a left-out field stays, null clears it', async () => {
      await put({ height: { value: 163, unit: 'cm' }, bloodGroup: 'B_POS' });
      await put({ weight: { value: 58.5, unit: 'kg' } });
      let res = await get();
      expect(res.body.data).toMatchObject({ heightCm: 163, bloodGroup: 'B_POS', weightKg: 58.5 });
      await put({ height: null });
      res = await get();
      expect(res.body.data).toMatchObject({ heightCm: null, heightUnit: null, bloodGroup: 'B_POS' });
    });

    it('refuses out-of-range and over-precise values with field paths, saving nothing', async () => {
      const low = await put({ height: { value: 20, unit: 'cm' }, bloodGroup: 'A_POS' });
      expect(low.status).toBe(400);
      expect(low.body.error).toMatchObject({ code: 'VALIDATION_ERROR', fields: [{ path: 'height.value', message: expect.any(String) }] });
      expect((await get()).body.data.bloodGroup).toBeNull();
      expect((await put({ weight: { value: 800, unit: 'lb' } })).status).toBe(400);
      expect((await put({ weight: { value: 58.25, unit: 'kg' } })).status).toBe(400);
      expect((await put({ height: { value: 160, unit: 'ft' } })).status).toBe(400);
      expect((await put({ bloodGroup: 'Z_POS' })).status).toBe(400);
      expect((await put({ patientProfileId: crypto.randomUUID() })).status).toBe(400);
    });

    it('"I don\'t know" blood group counts as answered, never guessed', async () => {
      await put({ bloodGroup: 'UNKNOWN' });
      const res = await get();
      expect(res.body.data.bloodGroup).toBe('UNKNOWN');
      expect(res.body.data.completeness.missing).not.toContain('bloodGroup');
    });
  });

  describe('completeness (the S05 "N/8")', () => {
    it('counts the 4 S03 items and the 4 S04 items', async () => {
      // A mock email account: no S03 date of birth or gender, and no verified phone.
      let res = await get();
      expect(res.body.data.completeness).toEqual({
        done: 0, total: 8,
        missing: ['fullName', 'dateOfBirth', 'gender', 'phone', 'height', 'weight', 'bloodGroup', 'allergies'],
      });
      await put({ height: { value: 163, unit: 'cm' }, weight: { value: 58, unit: 'kg' }, bloodGroup: 'UNKNOWN', allergyStatus: 'NONE_KNOWN' });
      res = await get();
      expect(res.body.data.completeness).toEqual({ done: 4, total: 8, missing: ['fullName', 'dateOfBirth', 'gender', 'phone'] });
    });

    it('a phone account after S03 has the 4 S03 items done', async () => {
      const sender = new MemoryWhatsAppSender();
      const phoneAuth = new PhoneAuthService({ store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())), sender, hmacSecret: env.OTP_HMAC_SECRET, jwtSecret: env.JWT_SECRET, dailyCap: 10 });
      const phoneApp = createApp({ phoneAuthService: phoneAuth });
      const r = await request(phoneApp).post(`${API}/auth/otp/request`).send({ phone: '9876500001', installId: crypto.randomUUID(), termsVersion: '2026-11-terms-privacy-v1' });
      const v = await request(phoneApp).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: sender.lastCodeFor('+919876500001'), device: { installId: crypto.randomUUID(), name: 'p', platform: 'android' } });
      const token = `Bearer ${v.body.data.accessToken}`;
      // Before S03, health data routes are closed (Phase 5 account gate).
      expect((await request(phoneApp).get(`${API}/patient/health-profile`).set('Authorization', token)).status).toBe(403);
      await request(phoneApp).put(`${API}/auth/account`).set('Authorization', token).send({ fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' });
      const res = await request(phoneApp).get(`${API}/patient/health-profile`).set('Authorization', token);
      expect(res.body.data.completeness).toEqual({ done: 4, total: 8, missing: ['height', 'weight', 'bloodGroup', 'allergies'] });
      await request(phoneApp).put(`${API}/patient/health-profile`).set('Authorization', token).send({ height: { value: 163, unit: 'cm' } });
      const after = await request(phoneApp).get(`${API}/patient/health-profile`).set('Authorization', token);
      expect(after.body.data.completeness).toMatchObject({ done: 5, total: 8 });
    });

    it('"has allergies" with none saved is still missing', async () => {
      await put({ allergyStatus: 'HAS_ALLERGIES' });
      expect((await get()).body.data.completeness.missing).toContain('allergies');
      await addAllergy({ allergenAsTyped: 'Penic', matchedName: 'Penicillin' });
      expect((await get()).body.data.completeness.missing).not.toContain('allergies');
    });
  });

  describe('allergies', () => {
    it('suggests from the short list', async () => {
      const res = await request(app).get(`${API}/patient/allergies/suggestions?q=pen`).set('Authorization', A);
      expect(res.status).toBe(200);
      expect(res.body.data.suggestions[0]).toEqual({ name: 'Penicillin', category: 'MEDICINE' });
      const none = await request(app).get(`${API}/patient/allergies/suggestions?q=`).set('Authorization', A);
      expect(none.body.data.suggestions).toEqual([]);
    });

    it('keeps exactly what was typed apart from the matched name (rule 12 spirit)', async () => {
      const res = await addAllergy({ allergenAsTyped: '  penic ', matchedName: 'Penicillin', reaction: 'Rash', severity: 'MODERATE' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ allergenAsTyped: 'penic', matchedName: 'Penicillin', category: 'MEDICINE', reaction: 'Rash', severity: 'MODERATE' });
      const asTyped = await addAllergy({ allergenAsTyped: 'Grandma’s curry powder', category: 'FOOD' });
      expect(asTyped.body.data).toMatchObject({ matchedName: null, category: 'FOOD', severity: null });
      // A matched name must come from the list; nothing typed is presented as a match.
      const fake = await addAllergy({ allergenAsTyped: 'x', matchedName: 'Made-up drug' });
      expect(fake.status).toBe(400);
      expect(fake.body.error.fields[0].path).toBe('matchedName');
    });

    it('saving an allergy sets "has allergies", and "none known" is refused while any is saved', async () => {
      await addAllergy({ allergenAsTyped: 'Peanuts', matchedName: 'Peanuts' });
      expect((await get()).body.data.allergyStatus).toBe('HAS_ALLERGIES');
      const res = await put({ allergyStatus: 'NONE_KNOWN' });
      expect(res.status).toBe(400);
      expect(res.body.error.fields[0].path).toBe('allergyStatus');
    });

    it('edits, then deletes softly: gone for the person, kept as history (hard rule 5)', async () => {
      const created = await addAllergy({ allergenAsTyped: 'Latex', matchedName: 'Latex', severity: 'MILD' });
      const id = created.body.data.id;
      const edited = await request(app).patch(`${API}/patient/allergies/${id}`).set('Authorization', A).send({ severity: 'SEVERE', reaction: 'Hives' });
      expect(edited.body.data).toMatchObject({ severity: 'SEVERE', reaction: 'Hives', allergenAsTyped: 'Latex' });

      const del = await request(app).delete(`${API}/patient/allergies/${id}`).set('Authorization', A);
      expect(del.status).toBe(204);
      expect((await get()).body.data.allergies).toEqual([]);
      const kept = (await sys(() => getPrismaClient().allergy.findUnique({ where: { id } })))!;
      expect(kept.deletedAt).toBeInstanceOf(Date);
      expect(kept.allergenAsTyped).toBe('Latex');
      expect((await request(app).delete(`${API}/patient/allergies/${id}`).set('Authorization', A)).status).toBe(404);
      expect((await request(app).patch(`${API}/patient/allergies/${id}`).set('Authorization', A).send({ severity: 'MILD' })).status).toBe(404);
    });

    it("another patient's allergy is 404 and stays unchanged (rule 4)", async () => {
      const created = await addAllergy({ allergenAsTyped: 'Sesame', matchedName: 'Sesame' });
      const id = created.body.data.id;
      expect((await request(app).patch(`${API}/patient/allergies/${id}`).set('Authorization', B).send({ reaction: 'x' })).status).toBe(404);
      expect((await request(app).delete(`${API}/patient/allergies/${id}`).set('Authorization', B)).status).toBe(404);
      expect((await get(B)).body.data.allergies).toEqual([]);
      expect((await get()).body.data.allergies.map((a: any) => [a.id, a.reaction])).toEqual([[id, null]]);
    });
  });

  describe('hard rules', () => {
    it('no code outside the health-profile module reads allergies except through the one shared matcher (hard rule 4)', () => {
      // Reading allergy records means importing the module, or touching the allergy table or its store.
      const READS = /health-profile\/|\.allergy\b|prisma\.allergy|listActiveAllergies|HealthProfileStore|HealthProfileService|allergyStatus/;
      const root = path.resolve(__dirname, '../src');
      const offenders: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.ts$/.test(entry.name) && READS.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
        }
      };
      walk(root);
      // app.ts only wires the module's router to /patient, behind the access guard.
      // Plan v2 Phase 6 D10 and Phase 7 D8: the medicine engine and reconcile read the allergen words only through the one
      // shared matcher (health-profile/allergy-matcher.ts), for information-only flags. They never block or change anything
      // of the allergy, and reconcile blocks only "Track" for a matching line (checked in test/reconcile.test.ts).
      // Plan v2 Phase 10 T3: the data export reads the person's own allergies into their own file (GDPR Art. 15). It never
      // warns, blocks or matches anything.
      // The export's csv takes only the matcher's mostSevere rule, so it names the same severity as the Emergency card.
      // Plan v2 Phase 9 T5: the dev seed writes synthetic allergy rows (writes only, never a read of stored allergies).
      // Phase 12: the family seed does the same for its synthetic people, and so do the dev test-persona seed and the random-account tool.
      expect(offenders.filter((f) => !f.startsWith('modules/health-profile/')).sort()).toEqual(['app.ts', 'modules/account/export/builder.ts', 'modules/account/export/collect.ts', 'modules/account/export/summary-pdf.ts', 'modules/emergency-card/service.ts', 'modules/medical-timeline/service.ts', 'modules/medicines/service.ts', 'modules/reconcile/service.ts', 'scripts/seed-dev/asha-timeline.ts', 'scripts/seed-dev/family.ts', 'scripts/seed-dev/random-users.ts', 'scripts/seed-dev/test-personas.ts', 'scripts/seed-dev/write.ts']);
      // Plan v2 Phase 9 T3: the medical timeline lists the person's dated reactions through health-profile/dated-reactions.ts,
      // which stays in this module; the timeline itself never touches the allergy table.
      // Plan v2 Phase 9 T4: the emergency card reads the profile and allergies through health-profile/card-facts.ts, which uses the
      // matcher's reader; the card itself never touches the allergy table.
      // Neither of them touches the allergy table itself: one reader, in the matcher.
      for (const f of ['modules/medicines/service.ts', 'modules/reconcile/service.ts', 'modules/emergency-card/service.ts']) {
        expect(fs.readFileSync(path.join(root, f), 'utf8').match(/prisma\.allergy\.\w+|tx\.allergy\.\w+/g) ?? [], f).toEqual([]);
      }
      const matcher = fs.readFileSync(path.join(root, 'modules/health-profile/allergy-matcher.ts'), 'utf8').match(/db\.allergy\.\w+/g) ?? [];
      expect(matcher).toEqual(['db.allergy.findMany']);
      const wiring = fs.readFileSync(path.join(root, 'app.ts'), 'utf8').split('\n').filter((l) => READS.test(l));
      expect(wiring.every((l) => /import|} from '|HealthProfileService\(|HealthProfileStore|healthProfileStore/.test(l))).toBe(true);
    });

    describe('no allergen, reaction or measurement in logs', () => {
      const lines: string[] = [];
      let spies: Array<{ mockRestore: () => void }> = [];
      beforeEach(() => {
        lines.length = 0;
        const capture = (...args: unknown[]) => lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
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

      it('across profile, allergy add, edit, refusal and delete', async () => {
        await put({ height: { value: 171.3, unit: 'cm' }, weight: { value: 66.6, unit: 'kg' }, bloodGroup: 'AB_NEG' });
        await put({ height: { value: 999, unit: 'cm' } });
        const a = await addAllergy({ allergenAsTyped: 'Planted-Allergen-Quux', reaction: 'planted-reaction-corge', severity: 'SEVERE' });
        await request(app).patch(`${API}/patient/allergies/${a.body.data.id}`).set('Authorization', A).send({ reaction: 'planted-reaction-two' });
        await addAllergy({ allergenAsTyped: 'Planted-Bad', matchedName: 'Planted-Not-A-Suggestion' });
        await request(app).delete(`${API}/patient/allergies/${a.body.data.id}`).set('Authorization', A);
        const text = lines.join('\n');
        for (const planted of ['Planted-Allergen-Quux', 'planted-reaction', 'Planted-Not-A-Suggestion', '171.3', '66.6', 'AB_NEG']) {
          expect(text).not.toContain(planted);
        }
      });
    });
  });
});
