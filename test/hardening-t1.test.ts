/** Launch hardening T1 (December 2026): regressions for the API findings. Synthetic data only. */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { foldText } from '../src/modules/text/fold.js';
import { nextDoseAfter } from '../src/modules/medicines/engine.js';
import { useDb } from './support/db.js';
import { buildFamilyWorld, API, type FamilyWorld, type Person } from './support/family-world.js';


describe('T1 hardening', () => {
  useDb();
  let w: FamilyWorld;
  let me: Person;
  beforeEach(async () => {
    w = buildFamilyWorld();
    me = await w.signIn('+919876500001', { name: 'Asha Test' });
  });

  const course = async (schedule: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    w.api('post', `${API}/courses`, me, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule, ...extra });

  it('T1-03: half a surrogate pair is a 400, never a 500, and nothing is stored', async () => {
    for (const [url, body] of [
      [`${API}/patient/allergies`, { allergenAsTyped: 'Testmed \ud800' }],
      [`${API}/conditions`, { nameAsTyped: 'x \udc00 y' }],
      [`${API}/courses`, { kind: 'medicine', nameAsWritten: 'a\ud83d', schedule: { asNeeded: true } }],
    ] as const) {
      const res = await w.api('post', url, me, body);
      expect(res.status, url).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Whole emoji 😀' })).status).toBe(201);
  });

  it('T1-09: a stop date before the last dose recorded as taken is refused', async () => {
    const id = (await course({ asNeeded: true, startDate: '2026-01-01' })).body.data.id;
    const made = await w.api('post', `${API}/courses/${id}/intakes`, me, { status: 'taken', actualAt: new Date(w.clock.now.getTime() - 1000).toISOString() });
    expect(made.status).toBe(201);
    const early = await w.api('post', `${API}/courses/${id}/stop`, me, { stoppedOn: '2026-01-02' });
    expect(early.status).toBe(400);
    expect(early.body.error.fields[0].path).toBe('stoppedOn');
    expect((await w.api('post', `${API}/courses/${id}/stop`, me, { stoppedOn: new Date(w.clock.now.getTime() + 330 * 60_000).toISOString().slice(0, 10) })).status).toBe(200);
  });

  it('T1-10: a reaction cannot be dated in the future', async () => {
    const res = await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Penicillin', reactions: [{ when: { year: 2099 } }] });
    expect(res.status).toBe(400);
    expect((await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Penicillin', reactions: [{ when: { year: 2020 } }] })).status).toBe(201);
  });

  it('T1-14: invisible characters do not make a second allergy entry or defeat the match', async () => {
    expect(foldText('Peni\u200bci\u00adllin\u200e')).toBe('penicillin');
    await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Penicillin' });
    expect((await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Peni\u00adcillin' })).status).toBe(409);
  });

  it('T1-15: two pauses at once give one 200, one 409 and one Paused event', async () => {
    const id = (await course({ times: ['08:00'] })).body.data.id;
    const both = await Promise.all([w.api('post', `${API}/courses/${id}/pause`, me, {}), w.api('post', `${API}/courses/${id}/pause`, me, {})]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const timeline = await w.api('get', `${API}/medical-timeline`, me);
    expect(JSON.stringify(timeline.body).match(/PAUSED/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('a double tap saves one allergy and one reading, not two', async () => {
    const allergy = () => w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Testmed' });
    expect((await Promise.all([allergy(), allergy()])).map((r) => r.status).sort()).toEqual([201, 409]);
    const takenAt = new Date(w.clock.now.getTime() - 60_000).toISOString();
    const reading = () => w.api('post', `${API}/measurements`, me, { type: 'WEIGHT', value: '60', unit: 'kg', takenAt });
    expect((await Promise.all([reading(), reading()])).map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('T1-18 and T1-19: an edit keeps the reminder switch, and a matched course says how severe', async () => {
    await w.api('post', `${API}/patient/allergies`, me, { allergenAsTyped: 'Testmed', severity: 'SEVERE' });
    const made = (await course({ times: ['08:00'], remindersOn: true })).body.data;
    expect(made.reactionDetails[0]).toMatchObject({ mostSevere: 'SEVERE' });
    const edited = await w.api('put', `${API}/courses/${made.id}/schedule`, me, { times: ['09:00'] });
    expect(edited.body.data.schedule.remindersOn).toBe(true);
    const off = await w.api('put', `${API}/courses/${made.id}/schedule`, me, { times: ['09:00'], remindersOn: false });
    expect(off.body.data.schedule.remindersOn).toBe(false);
  });

  it('T1-20: a course starting far ahead still has a next dose', () => {
    const slot = nextDoseAfter(
      [{ id: 'v', version: 1, timesOfDay: ['08:00'], daysOfWeek: [], startDate: '2028-02-29', endDate: null, asNeeded: false, timeZone: 'Asia/Kolkata', effectiveFrom: null, effectiveUntil: null }],
      new Date('2026-12-22T00:00:00Z'),
    );
    expect(slot?.date).toBe('2028-02-29');
  });

  it("T1-21: It's Correct does not move the settings' time", async () => {
    const saved = await w.api('put', `${API}/patient/emergency-card/settings`, me, { showGender: false });
    const stamp = saved.body.data.settingsUpdatedAt;
    const reviewed = await w.api('post', `${API}/patient/emergency-card/reviewed`, me, {});
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.data.settingsUpdatedAt).toBe(stamp);
  });

  it('T1-22: an offset is not a time zone, a file size is whole bytes, S03 takes no patient id', async () => {
    const s03 = { fullName: 'Asha Test', dateOfBirth: '1990-05-01', gender: 'FEMALE', healthDataConsentVersion: '2026-11-health-data-v1' };
    expect((await w.api('put', `${API}/auth/account`, me, { ...s03, patientProfileId: me.pid })).status).toBe(400);
    expect((await course({ times: ['08:00'], timeZone: '+05:30' })).status).toBe(400);
    const intent = await w.api('post', `${API}/documents/upload-intent`, me, { filename: 'a.png', mimeType: 'image/png', fileSizeBytes: 10.5 });
    expect(intent.status).toBe(400);
  });

  it('T3-11: the same clientCourseId makes one new course, not two', async () => {
    const id = (await course({ times: ['08:00'] })).body.data.id;
    await w.api('post', `${API}/courses/${id}/stop`, me, {});
    const body = { schedule: { times: ['08:00'] }, clientCourseId: '6f1c0a52-7b0e-4d0b-9a55-1f0f5a3c2b11' };
    const a = await w.api('post', `${API}/courses/${id}/new-course`, me, body);
    const b = await w.api('post', `${API}/courses/${id}/new-course`, me, body);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.data.id).toBe(a.body.data.id);
  });

  it('T1-06: the per-IP code cap answers with the time actually left', async () => {
    // signIn above used one code; move on, then fill the hour from one address.
    const ask = (i: number) =>
      request(w.app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', '10.200.0.1').send({ phone: `98765010${String(i).padStart(2, '0')}`, installId: crypto.randomUUID(), termsVersion: '2026-11-terms-privacy-v1' });
    for (let i = 0; i < 20; i++) {
      expect((await ask(i)).status).toBe(200);
      w.advance(60);
    }
    const res = await ask(20);
    expect(res.status).toBe(429);
    expect(res.body.error.details).toMatchObject({ reason: 'TOO_MANY_CODES', retryAfterSeconds: 3600 - 20 * 60 });
  });
});
