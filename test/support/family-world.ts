/**
 * A world for the Phase 12 B2 flows: the real app on Postgres, with real phone sign-in (so tokens are phone sessions and
 * codes really go through the in-memory WhatsApp sender), a clock the test moves, and a recording push sender.
 * Synthetic people only ("Asha Test", "Testmed A 500 mg").
 */
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { PhoneAuthService } from '../../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../../src/modules/phone-auth/whatsapp-sender.js';
import { getPrismaClient } from '../../src/modules/persistence/database.js';
import { asSystem } from '../../src/modules/persistence/patient-context.js';
import type { PushMessage, PushSender } from '../../src/modules/notifications/push.js';
import type { ReviewerAccess } from '../../src/modules/phone-auth/reviewer.js';
import { MemoryStorageProvider } from '../../src/modules/storage/storage-provider.js';
import { sys } from './db.js';

export const API = '/api/v1';
export const NOTICE = '2026-12-family-v1';
export const TERMS = '2026-11-terms-privacy-v1';

export class RecordingPush implements PushSender {
  readonly enabled = true;
  sent: PushMessage[] = [];
  async send(messages: PushMessage[]) {
    this.sent.push(...messages);
    return { invalidTokens: [], sent: messages.length };
  }
}

export interface Person {
  phone: string;
  userId: string;
  pid: string;
  deviceId: string;
  installId: string;
  token: string;
  refreshToken: string;
}

export interface FamilyWorld {
  app: Express;
  service: PhoneAuthService;
  wa: MemoryWhatsAppSender;
  push: RecordingPush;
  storage: MemoryStorageProvider;
  clock: { now: Date };
  advance(seconds: number): void;
  signIn(phone: string, profile?: { name?: string; dateOfBirth?: string; complete?: boolean }): Promise<Person>;
  api(method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, who: Person | { token: string }, body?: unknown, profile?: string): request.Test;
  /** Adult consent, end to end: `manager` asks for `owner`'s profile and `owner` allows it with a code. Returns the grant id. */
  link(manager: Person, owner: Person, level?: 'FULL' | 'VIEW'): Promise<string>;
  /** A code for a grant is sent to the consenter's own number; returns the request id and the code that arrived. */
  codeFor(consenter: Person, grantId: string): Promise<{ requestId: string; code: string }>;
}

let ipCounter = 0;
export const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

export function buildFamilyWorld(opts: { childSwitch?: boolean; familyEnabled?: boolean; now?: string; reviewer?: ReviewerAccess } = {}): FamilyWorld {
  const wa = new MemoryWhatsAppSender();
  const push = new RecordingPush();
  const storage = new MemoryStorageProvider();
  const clock = { now: new Date(opts.now ?? '2026-12-19T10:00:00.000Z') };
  const service = new PhoneAuthService({
    store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
    sender: wa,
    hmacSecret: env.OTP_HMAC_SECRET,
    jwtSecret: env.JWT_SECRET,
    dailyCap: 100000,
    clock: () => clock.now,
    reviewer: opts.reviewer,
  });
  const app = createApp({
    phoneAuthService: service,
    storageProvider: storage,
    pushSender: push,
    now: () => clock.now,
    familyProfilesEnabled: opts.familyEnabled ?? true,
    familyChildProfilesEnabled: opts.childSwitch ?? false,
    // The guard sweeps send hundreds of writes as one account; the write limit (T14-02) has its own tests.
    writeLimits: { writes: 100_000, doseWrites: 100_000 },
  });
  const advance = (s: number) => {
    clock.now = new Date(clock.now.getTime() + s * 1000);
  };

  const api: FamilyWorld['api'] = (method, url, who, body, profile) => {
    let r = (request(app) as any)[method](url).set('Authorization', `Bearer ${who.token.replace(/^Bearer /, '')}`).set('X-Forwarded-For', freshIp());
    if (profile) r = r.set('X-Profile-Id', profile);
    return body === undefined ? r : r.send(body);
  };

  const signIn: FamilyWorld['signIn'] = async (phone, profile = {}) => {
    const installId = crypto.randomUUID();
    const r = await request(app).post(`${API}/auth/otp/request`).set('X-Forwarded-For', freshIp()).send({ phone, installId, termsVersion: TERMS });
    if (r.status !== 200) throw new Error(`otp request ${r.status} ${JSON.stringify(r.body)}`);
    const v = await request(app)
      .post(`${API}/auth/otp/verify`)
      .send({ requestId: r.body.data.requestId, code: wa.lastCodeFor(phone), device: { installId, name: 'Test phone', platform: 'android' } });
    if (v.status !== 200 || v.body.data.status !== 'SIGNED_IN') throw new Error(`verify ${v.status} ${JSON.stringify(v.body)}`);
    advance(31);
    const user = await sys(() => getPrismaClient().user.findUniqueOrThrow({ where: { phoneE164: phone }, include: { patientProfile: true } }));
    if (profile.name) {
      await sys(() =>
        getPrismaClient().patientProfile.update({
          where: { id: user.patientProfile!.id },
          data: { fullName: profile.name!, ...(profile.complete === false ? {} : { dateOfBirth: new Date(profile.dateOfBirth ?? '1980-05-05'), gender: 'FEMALE', profileCompletedAt: new Date() }) },
        }),
      );
    }
    return { phone, userId: user.id, pid: user.patientProfile!.id, deviceId: v.body.data.deviceId, installId, token: v.body.data.accessToken, refreshToken: v.body.data.refreshToken };
  };

  const codeFor: FamilyWorld['codeFor'] = async (consenter, grantId) => {
    const r = await api('post', `${API}/family/requests/${grantId}/consent/code`, consenter, { installId: consenter.installId });
    if (r.status !== 200) throw new Error(`consent code ${r.status} ${JSON.stringify(r.body)}`);
    advance(31);
    return { requestId: r.body.data.requestId, code: wa.lastCodeFor(consenter.phone)! };
  };

  const link: FamilyWorld['link'] = async (manager, owner, level = 'FULL') => {
    // Each number may be sent only a few codes in ten minutes (the sign-in limit): keep the clock moving.
    advance(601);
    const req = await api('post', `${API}/family/requests`, manager, { phone: owner.phone, accessLevel: level });
    if (req.status !== 202) throw new Error(`request ${req.status} ${JSON.stringify(req.body)}`);
    const incoming = await api('get', `${API}/family/requests/incoming`, owner);
    const grantId: string = incoming.body.data.find((g: any) => g.accessLevel === level)?.grantId ?? incoming.body.data[0].grantId;
    const { requestId, code } = await codeFor(owner, grantId);
    const ok = await api('post', `${API}/family/requests/${grantId}/consent`, owner, { requestId, code, noticeVersion: NOTICE });
    if (ok.status !== 200) throw new Error(`consent ${ok.status} ${JSON.stringify(ok.body)}`);
    return grantId;
  };

  return { app, service, wa, push, storage, clock, advance, signIn, api, link, codeFor };
}

let phoneCounter = 0;
/** A fresh synthetic Indian mobile number per call. */
export const nextPhone = () => `+9198765${String(20000 + phoneCounter++).padStart(5, '0')}`;
