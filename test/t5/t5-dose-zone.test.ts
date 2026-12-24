/**
 * T5-04: a dose is named by (course, date, wall-clock time) with no zone. After a schedule edit made in another time
 * zone, a later dose that has the same date and wall-clock time takes over the earlier dose's entry: it shows Taken
 * though nobody took it, and cannot be recorded (409 INTAKE_EXISTS). Rules 14 and 15. FAILS on main at 9b671c8.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { zonedToInstant } from '../../src/modules/medicines/time.js';
import { createPatient, useDb, type TestPatient } from '../support/db.js';

const API = '/api/v1';

describe('T5-04 dose identity across time zones', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let clock: Date;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    clock = zonedToInstant('2026-12-11', '08:05', 'Asia/Kolkata');
    app = createApp({ now: () => clock });
  });
  const post = (url: string, body: object) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const put = (url: string, body: object) => request(app).put(`${API}${url}`).set('Authorization', a.token).send(body);
  const get = (url: string) => request(app).get(`${API}${url}`).set('Authorization', a.token);

  it('a dose still to come in the new zone is not Taken because of the entry made in the old zone', async () => {
    const c = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', schedule: { times: ['08:00'], startDate: '2026-12-01', timeZone: 'Asia/Kolkata' } });
    expect(c.status).toBe(201);
    const id = c.body.data.id as string;
    // 08:00 IST on 11 Dec, taken at 08:05 IST.
    expect((await post(`/courses/${id}/intakes`, { status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00' })).status).toBe(201);
    // The phone now reports Europe/London (the app sends the device zone with every schedule edit). 08:00 London on
    // 11 Dec is 13:30 IST: five and a half hours ahead, a different dose.
    clock = zonedToInstant('2026-12-11', '09:00', 'Asia/Kolkata');
    expect((await put(`/courses/${id}/schedule`, { times: ['08:00'], timeZone: 'Europe/London' })).status).toBe(200);
    const today = await get('/today?timeZone=Europe/London');
    const doses = today.body.data.groups.flatMap((g: { doses: Array<{ scheduledAt: string; status: string; entry: unknown }> }) => g.doses);
    const london = doses.find((d: { scheduledAt: string }) => d.scheduledAt === zonedToInstant('2026-12-11', '08:00', 'Europe/London').toISOString());
    expect(london, 'the 08:00 London dose exists').toBeTruthy();
    expect(london.status).toBe('UPCOMING');
    expect(london.entry).toBeNull();
    // The 08:00 IST dose really was taken (02:30 UTC, same London day); the London dose is not.
    expect(today.body.data.hero.taken).toBe(1);
    expect(today.body.data.hero.total).toBe(2);
    // The London dose can still be recorded (before: 409 INTAKE_EXISTS), with its instant, and then it is Taken too.
    // T03-13: within 2 hours of the London dose (13:30 IST).
    clock = zonedToInstant('2026-12-11', '11:45', 'Asia/Kolkata');
    const rec = await post(`/courses/${id}/intakes`, { status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00', scheduledAt: london.scheduledAt });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    // Without scheduledAt a second tap on the same date/time goes to the dose that has no entry yet, never over the taken one.
    const again = await post(`/courses/${id}/intakes`, { status: 'taken', scheduledDate: '2026-12-11', scheduledTime: '08:00' });
    expect(again.status).toBe(409);
    const after = await get('/today?timeZone=Europe/London');
    expect(after.body.data.hero.taken).toBe(2);
  });
});
