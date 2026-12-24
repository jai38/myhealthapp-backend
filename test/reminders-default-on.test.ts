/**
 * Medicine reminders are on by default: new timed schedules, the first phone to sign in, and (migration 0033) what
 * already existed. Recorded and not-started medicines never get reminders (rule 11). Synthetic data only.
 */
import fs from 'node:fs';
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { getBasePrismaClient, getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { zonedToInstant } from '../src/modules/medicines/time.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const PHONE = '+919876510044';
const MIGRATION = fs.readFileSync('prisma/migrations/0033_reminders_default_on/migration.sql', 'utf8');

/** Runs the migration's statements again on one connection, as `migrate deploy` does. */
async function migrate(): Promise<void> {
  const statements = MIGRATION.replace(/^\s*--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
  const p = getBasePrismaClient();
  await p.$transaction(statements.map((s) => p.$executeRawUnsafe(s)));
}

describe('medicine reminders are on by default', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  let clock: Date;
  let wa: MemoryWhatsAppSender;
  let ip = 0;

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    clock = zonedToInstant('2026-12-11', '07:00', 'Asia/Kolkata');
    wa = new MemoryWhatsAppSender();
    const phoneAuthService = new PhoneAuthService({
      store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: wa,
      hmacSecret: env.OTP_HMAC_SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: 100000,
      clock: () => clock,
    });
    app = createApp({ now: () => clock, phoneAuthService });
  });

  const post = (url: string, body: object = {}) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
  const create = async (schedule: Record<string, unknown>) => {
    const res = await post('/courses', { kind: 'medicine', nameAsWritten: 'Testmed A 500 mg', amountPerDose: '1 tablet', schedule });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const record = async () => {
    const res = await post('/medicine-records', { kind: 'medicine', nameAsWritten: 'Testmed B 5 mg', when: { type: 'once', approximate: { label: 'yesterday' } } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };
  const counts = () => sys(async () => ({ versions: await getBasePrismaClient().scheduleVersion.count(), intakes: await getBasePrismaClient().intakeEntry.count() }));

  async function signIn(installId: string, platform: 'android' | 'web' = 'android') {
    const r = await request(app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', `10.8.0.${++ip}`).send({ phone: PHONE, installId, termsVersion: '2026-11-terms-privacy-v1' });
    expect(r.status).toBe(200);
    const v = await request(app).post(`${API}/auth/otp/verify`).send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(PHONE), device: { installId, name: platform === 'web' ? 'Web browser' : 'Test phone', platform } });
    expect(v.status).toBe(200);
    clock = new Date(clock.getTime() + 31_000);
    return v.body.data.accessToken as string;
  }
  const state = async (token: string) => (await request(app).get(`${API}/auth/devices/current/reminders`).set('Authorization', `Bearer ${token}`)).body.data;
  const setPhone = (token: string, enabled: boolean) => request(app).put(`${API}/auth/devices/current/reminders`).set('Authorization', `Bearer ${token}`).send({ enabled });

  it('a web sign-in never takes reminders from a phone, before or after the phone signs in', async () => {
    const web = await signIn('0b8a2c1e-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'web');
    expect(await state(web)).toMatchObject({ remindersEnabled: false, ringsOn: null });
    const phone = await signIn('0b8a2c1e-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(await state(phone)).toMatchObject({ remindersEnabled: true, ringsOn: { current: true } });
    // Neither turning it on nor the first-use claim gives it to a browser.
    const again = await signIn('0b8a2c1e-cccc-4ccc-8ccc-cccccccccccc', 'web');
    expect((await setPhone(again, true)).body.data).toMatchObject({ remindersEnabled: false });
    const claim = await request(app).put(`${API}/auth/devices/current/reminders`).set('Authorization', `Bearer ${again}`).send({ useDefault: true });
    expect(claim.body.data).toMatchObject({ remindersEnabled: false, claimed: false, ringsOn: { name: 'Test phone' } });
  });

  it('a new timed schedule has reminders on; off stays off; when-needed has none and gets them when it becomes timed', async () => {
    expect((await create({ times: ['08:00'] })).schedule.remindersOn).toBe(true);
    expect((await create({ times: ['08:00'], remindersOn: false })).schedule.remindersOn).toBe(false);
    const prn = await create({ asNeeded: true });
    expect(prn.schedule.remindersOn).toBe(false);
    const timed = await request(app).put(`${API}/courses/${prn.id}/schedule`).set('Authorization', a.token).send({ times: ['09:00'] });
    expect(timed.body.data.schedule.remindersOn).toBe(true);
    // Creating a schedule with reminders on records nothing about any dose (rules 14 and 15).
    expect((await counts()).intakes).toBe(0);
  });

  it('a recorded medicine has no schedule and no reminders, before and after the migration (rule 11)', async () => {
    const rec = await record();
    expect(rec.schedule ?? null).toBeNull();
    const before = await counts();
    await migrate();
    expect(await counts()).toEqual(before);
    expect((await request(app).get(`${API}/courses/${rec.id}`).set('Authorization', a.token)).body.data.schedule ?? null).toBeNull();
  });

  it('the migration switches on the current version of active and paused courses only, and records no dose', async () => {
    const active = await create({ times: ['08:00'], remindersOn: false });
    const paused = await create({ times: ['08:00'], remindersOn: false });
    const stopped = await create({ times: ['08:00'], remindersOn: false });
    const prn = await create({ asNeeded: true });
    expect((await post(`/courses/${paused.id}/pause`)).status).toBe(200);
    expect((await post(`/courses/${stopped.id}/stop`)).status).toBe(200);
    await migrate();
    await migrate(); // safe to run again
    const on = async (id: string) => (await sys(() => getPrismaClient().scheduleVersion.findMany({ where: { courseId: id }, orderBy: { version: 'asc' } }))).map((v) => v.remindersOn);
    expect(await on(active.id)).toEqual([true]);
    expect(await on(paused.id)).toEqual([true]);
    expect(await on(stopped.id)).toEqual([false]);
    expect(await on(prn.id)).toEqual([false]);
    expect((await counts()).intakes).toBe(0);
  });

  it('the first phone to sign in rings; a second does not; a new phone takes over only when none is set', async () => {
    const one = await signIn('0b8a2c1e-1111-4111-8111-111111111111');
    expect((await state(one)).remindersEnabled).toBe(true);
    const two = await signIn('0b8a2c1e-2222-4222-8222-222222222222');
    expect((await state(two)).remindersEnabled).toBe(false);
    expect((await setPhone(one, false)).status).toBe(200);
    // A phone already known keeps the person's choice when it signs in again.
    const again = await signIn('0b8a2c1e-1111-4111-8111-111111111111');
    expect((await state(again)).remindersEnabled).toBe(false);
    const three = await signIn('0b8a2c1e-3333-4333-8333-333333333333');
    expect((await state(three)).remindersEnabled).toBe(true);
  });

  it('the migration turns on the most recently used phone of an account with none', async () => {
    const one = await signIn('0b8a2c1e-1111-4111-8111-111111111111');
    const two = await signIn('0b8a2c1e-2222-4222-8222-222222222222');
    await setPhone(one, false);
    await request(app).get(`${API}/auth/account`).set('Authorization', `Bearer ${two}`);
    await migrate();
    expect([(await state(one)).remindersEnabled, (await state(two)).remindersEnabled]).toEqual([false, true]);
  });
});
