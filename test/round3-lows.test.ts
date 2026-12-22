/** Round 3: R3-09 (records cursor), R3-10 (web-deletion CORS in any case) and R3-11 (allergy class names). */
import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { decodeRecordCursor } from '../src/modules/records/records.js';
import { nameMatchesAllergen } from '../src/modules/health-profile/allergy-matcher.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { createPatient, useDb } from './support/db.js';

useDb();
afterAll(async () => {
  await getPrismaClient().$disconnect();
});
const API = '/api/v1';
const ID = '00000000-0000-0000-0000-000000000000';
const cursor = (at: string) => Buffer.from(`${at}|${ID}`).toString('base64url');

describe('R3-09: the records cursor', () => {
  const bad = ['-271821-04-20T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '0000-01-01T00:00:00.000Z', '+002026-01-01T00:00:00.000Z', '2026-01-01', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00Z'];
  it('takes only the exact form with a 4-digit year', async () => {
    expect(decodeRecordCursor(cursor('2026-01-01T00:00:00.000Z'))).not.toBeNull();
    const patient = await createPatient({ fullName: 'Asha Test', emailAccount: true });
    const app = createApp();
    for (const at of bad) {
      const r = await request(app).get(`${API}/records?cursor=${cursor(at)}`).set('Authorization', patient.token);
      expect([at, r.status, r.body.error?.code]).toEqual([at, 400, 'VALIDATION_ERROR']);
    }
  });
});

describe('R3-10: web deletion in any case', () => {
  it('never answers with the app CORS', async () => {
    const app = createApp();
    const appOrigin = env.CLIENT_URL === '*' ? 'https://app.example.test' : env.CLIENT_URL;
    for (const path of [`${API}/public/account-deletion/code`, `${API}/PUBLIC/account-deletion/code`, `${API.toUpperCase()}/Public/Account-Deletion/code`]) {
      const stranger = await request(app).options(path).set('Origin', appOrigin).set('Access-Control-Request-Method', 'POST');
      expect([path, stranger.headers['access-control-allow-origin'], stranger.headers['access-control-allow-credentials']]).toEqual([path, undefined, undefined]);
      const site = await request(app).options(path).set('Origin', 'https://ayoreni.com').set('Access-Control-Request-Method', 'POST');
      expect([path, site.headers['access-control-allow-origin']]).toEqual([path, 'https://ayoreni.com']);
    }
  });
});

describe('R3-11: class members written as combination names', () => {
  it.each(['Co-trimoxazole', 'Co trimoxazole', 'Cotrimoxazole', 'Tab Co-trimoxazole DS', 'Co-trimazine', 'Cotrim DS'])('%s is a sulfa drug', (name) => {
    expect(nameMatchesAllergen(name, 'Sulfa drug')).toBe(true);
  });
  it.each(['Co-amoxiclav 625', 'Co amoxiclav', 'Coamoxiclav', 'Amoxiclav', 'Amoxyclav 625', 'Amox-Clav', 'Tab Co-amoxiclav', 'Co-fluampicil'])('%s is a penicillin', (name) => {
    expect(nameMatchesAllergen(name, 'Penicillin')).toBe(true);
  });
  it('keeps the negatives (R2-09)', () => {
    for (const name of ['Penicillinase', 'Test Penicillinase 500', 'Clotrimazole', 'Trimetazidine', 'Potassium clavulanate']) {
      expect([name, nameMatchesAllergen(name, 'Penicillin'), nameMatchesAllergen(name, 'Sulfa drug')]).toEqual([name, false, false]);
    }
  });
});
