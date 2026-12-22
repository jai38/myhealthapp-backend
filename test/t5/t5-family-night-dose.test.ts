/**
 * T5-10: the "not confirmed yet" follow-up for a manager is worked out from `today()` in the default zone. A dose at
 * 22:00 or later only becomes "not confirmed" after midnight, when it is no longer one of "today's" doses, so the
 * follow-up for a bedtime medicine is never sent. FAILS on main at 9b671c8.
 *
 * T5-17: the bell item "…dose is not confirmed yet" stays as it is after the dose has been recorded.
 */
import { describe, it, expect } from 'vitest';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { MedicineService } from '../../src/modules/medicines/service.js';
import type { FamilyAlerts } from '../../src/modules/family/alerts.js';
import { sys, useDb } from '../support/db.js';
import { API, buildFamilyWorld } from '../support/family-world.js';

let n = 0;
const nextPhone = () => `+91987653${String(1000 + n++).padStart(4, '0')}`;

describe('T5-10/17 family follow-up for doses that are not confirmed', () => {
  useDb();

  it('T5-10 a 22:30 dose that nobody recorded makes a follow-up after its window (00:30 next day)', async () => {
    // 21 Dec 2026, 09:00 IST.
    const w = buildFamilyWorld({ now: '2026-12-21T03:30:00.000Z' });
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const son = await w.signIn(nextPhone(), { name: 'Son Test' });
    await w.link(son, mom);
    const course = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['22:30'], timeZone: 'Asia/Kolkata' } });
    expect(course.status, JSON.stringify(course.body)).toBe(201);
    const meds = new MedicineService(getPrismaClient(), () => w.clock.now);
    const alerts = w.app.locals.familyAlerts as FamilyAlerts;
    let made = 0;
    // The API sweeps every 10 minutes: from 22:30 IST to 03:00 IST the next day.
    w.clock.now = new Date('2026-12-21T17:00:00.000Z');
    for (let i = 0; i < 27; i++) {
      made += await alerts.sweep(meds);
      w.advance(600);
    }
    expect(made).toBe(1);
  });

  it('T5-17 once the dose is recorded, the bell item no longer says it is not confirmed', async () => {
    // 21 Dec 2026, 11:30 IST: the 08:00 dose is past its window.
    const w = buildFamilyWorld({ now: '2026-12-21T06:00:00.000Z' });
    const mom = await w.signIn(nextPhone(), { name: 'Mom Test' });
    const son = await w.signIn(nextPhone(), { name: 'Son Test' });
    await w.link(son, mom);
    const course = await w.api('post', `${API}/courses`, mom, { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'], startDate: '2026-12-21', timeZone: 'Asia/Kolkata' } });
    expect(course.status).toBe(201);
    const meds = new MedicineService(getPrismaClient(), () => w.clock.now);
    expect(await (w.app.locals.familyAlerts as FamilyAlerts).sweep(meds)).toBe(1);
    // Mom records it (taken at 08:10, told late).
    const taken = await w.api('post', `${API}/courses/${course.body.data.id}/intakes`, mom, { status: 'taken', scheduledDate: '2026-12-21', scheduledTime: '08:00', actualAt: '2026-12-21T02:40:00.000Z' });
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    const feed = await w.api('get', `${API}/notifications`, son, undefined, mom.pid);
    expect(feed.status, JSON.stringify(feed.body)).toBe(200);
    const open = JSON.stringify(feed.body.data).match(/not confirmed yet/gi) ?? [];
    const item = await sys(() => getPrismaClient().notification.findFirst({ where: { patientProfileId: mom.pid, type: 'family_not_confirmed' } }));
    expect(item?.doneAt !== null || open.length === 0, 'the item still says "not confirmed yet" and is not done').toBe(true);
  });
});
