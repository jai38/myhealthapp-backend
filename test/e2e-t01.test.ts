/**
 * End-to-end findings, lane T01 (sign-in, sign-up, consent): T01-05, -19, -20, -21, -22 and -23. Synthetic data only.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { DatabaseAuthProviderAdapter } from '../src/modules/auth/auth-adapter.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { asSystem } from '../src/modules/persistence/patient-context.js';
import { MemoryStorageProvider } from '../src/modules/storage/storage-provider.js';
import { MockReadingProvider, SYNTHETIC_PRESCRIPTION } from '../src/modules/ai-extraction/mock-provider.js';
import { QueuedReadingProvider, type ReadingProvider } from '../src/modules/ai-extraction/provider.js';
import { InMemoryMessageQueue } from '../src/modules/ai-extraction/message-queue.js';
import { QueueReadingDispatcher } from '../src/modules/ai-extraction/queue-dispatcher.js';
import { ExtractionWorker } from '../src/modules/ai-extraction/extraction-worker.js';
import { ReadingResultConsumer } from '../src/modules/ai-extraction/result-consumer.js';
import { NOTICE_VERSIONS, noticeText } from '../src/modules/legal/notices.js';
import { PhoneAuthService } from '../src/modules/phone-auth/phone-auth-service.js';
import { PrismaPhoneAuthStore } from '../src/modules/phone-auth/prisma-store.js';
import { MemoryWhatsAppSender } from '../src/modules/phone-auth/whatsapp-sender.js';
import { NotificationService } from '../src/modules/notifications/service.js';
import { renderItem } from '../src/modules/notifications/items.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';

const API = '/api/v1';
const TERMS = '2026-11-terms-privacy-v1';
const HEALTH = '2026-12-health-data-v2';
const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

describe('T01-22: a consent receipt hashes the text that was agreed to', () => {
  useDb();

  // A changed hash means a text was edited: add a new version instead.
  const PINNED: Record<string, string> = {
    'TERMS:2026-11-terms-privacy-v1': '38cb79fcaaffe293fd3d2da0979ab08901f16f731aabf99e19b9c7ebc482dd62',
    'HEALTH_DATA:2026-11-health-data-v1': '5763858ee89efafb6741d9fd5499953cbe91b327989b58031e717d59e791e491',
    'HEALTH_DATA:2026-12-health-data-v2': '71aa82cf6cab7955ce3ae4904176ebecfeaaaa80ccf28754b5ab65c754342c11',
    'AI_READING:ai-reading-1': 'ce28e2e3276ae1bc6c95c0ab224f62c08f4f26234adead84d21c0091689897fa',
    'FAMILY_ACCESS:2026-12-family-v1': 'bf66d997ff8066baf5b207b3d8c4aa195b3af66adb357126bd624bb3e33e9f4d',
  };

  it('every listed version has its text, and its hash is of that text, not of a label', () => {
    for (const n of NOTICE_VERSIONS) {
      expect(n.textSha256).toBe(sha256(noticeText(n.kind, n.version)));
      expect(n.textSha256).not.toBe(sha256(`ayoreni-notice:${n.kind}:${n.version}:${n.language}`));
    }
    expect(Object.fromEntries(NOTICE_VERSIONS.map((n) => [`${n.kind}:${n.version}`, n.textSha256]))).toEqual(PINNED);
    expect(noticeText('HEALTH_DATA', HEALTH).split('\n')[0]).toBe(
      'I consent to Ayoreni processing my health information to provide this service, including reading the documents I add with Google’s AI outside India.',
    );
  });

  it('a new receipt stores the content hash; an older label-hash receipt is left as it was', async () => {
    const service = new PhoneAuthService({ store: asSystem(new PrismaPhoneAuthStore(getPrismaClient())), sender: new MemoryWhatsAppSender(), hmacSecret: env.OTP_HMAC_SECRET, jwtSecret: env.JWT_SECRET, dailyCap: 100 });
    const userId = crypto.randomUUID();
    const label = sha256(`ayoreni-notice:HEALTH_DATA:${HEALTH}:en`);
    await sys(async () => {
      await getPrismaClient().user.create({ data: { id: userId, email: 'asha@seed.ayoreni.test' } });
      await getPrismaClient().consentRecord.create({ data: { userId, kind: 'HEALTH_DATA', version: HEALTH, textSha256: label, language: 'en', acceptedAt: new Date('2026-12-01T00:00:00Z') } });
    });
    await service.recordEmailSignupConsents(userId, { termsVersion: TERMS, healthDataConsentVersion: HEALTH });
    const rows = await sys(() => getPrismaClient().consentRecord.findMany({ where: { userId, kind: 'HEALTH_DATA' }, orderBy: { acceptedAt: 'asc' } }));
    expect(rows.map((r) => r.textSha256)).toEqual([label, sha256(noticeText('HEALTH_DATA', HEALTH))]);
  });
});

describe('T01-21: a reading does not complete after consent is withdrawn', () => {
  useDb();
  let a: TestPatient;
  let storage: MemoryStorageProvider;
  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    storage = new MemoryStorageProvider();
  });

  const consent = (kind: 'HEALTH_DATA' | 'AI_READING', action: 'GRANTED' | 'WITHDRAWN') =>
    sys(() => getPrismaClient().consentRecord.create({ data: { userId: a.userId, kind, version: kind === 'HEALTH_DATA' ? HEALTH : 'ai-reading-1', action, acceptedAt: new Date() } }));
  const mock = () => new MockReadingProvider({ extractions: { prescription: SYNTHETIC_PRESCRIPTION } });

  async function newRecord(app: ReturnType<typeof createApp>): Promise<string> {
    const pdf = await PDFDocument.create();
    pdf.addPage([400, 600]).drawText('Testmed');
    const bytes = Buffer.from(await pdf.save());
    const post = (url: string, body: object) => request(app).post(`${API}${url}`).set('Authorization', a.token).send(body);
    const intent = await post('/documents/upload-intent', { filename: 'a.pdf', mimeType: 'application/pdf', fileSizeBytes: bytes.length });
    const key: string = intent.body.data.storageKey;
    await storage.putObject(key, a.patientProfileId, bytes, 'application/pdf');
    const doc = await post('/documents/confirm-upload', { storageKey: key, clientChecksum: sha256(bytes) });
    const rec = await post('/records', { documentIds: [doc.body.data.id] });
    expect(rec.status).toBe(201);
    return rec.body.data.id;
  }

  async function expectCancelled(recordId: string) {
    const [reading] = await sys(() => getPrismaClient().recordReading.findMany({ where: { recordId } }));
    expect(reading).toMatchObject({ status: 'failed', failureCode: 'AI_READING_OFF', extractedType: null });
    expect(await sys(() => getPrismaClient().recordReadingItem.count({ where: { recordId } }))).toBe(0);
    expect(await sys(() => getPrismaClient().notification.count({ where: { recordId } }))).toBe(0);
  }

  for (const kind of ['HEALTH_DATA', 'AI_READING'] as const) {
    it(`${kind} withdrawn while the pages are being fetched: the provider is never called`, async () => {
      const provider = mock();
      const app = createApp({ storageProvider: storage, readingProvider: provider });
      const get = storage.getObjectBuffer.bind(storage);
      let withdrawn = false;
      vi.spyOn(storage, 'getObjectBuffer').mockImplementation(async (...args) => {
        const bytes = await get(...args);
        // The confirm step reads the file too; only the reading's fetch counts.
        const reading = await sys(() => getPrismaClient().recordReading.findFirst({ where: { status: 'reading' } }));
        if (reading && !withdrawn) {
          withdrawn = true;
          await consent(kind, 'WITHDRAWN');
        }
        return bytes;
      });
      const id = await newRecord(app);
      await app.locals.readingService.idle();
      expect(withdrawn).toBe(true);
      expect(provider.calls).toHaveLength(0);
      await expectCancelled(id);
    });

    it(`${kind} withdrawn during the first provider call: nothing more is sent and nothing is stored`, async () => {
      const inner = mock();
      const provider: ReadingProvider = {
        providerName: 'mock',
        classify: async (input) => {
          const out = await inner.classify(input);
          await consent(kind, 'WITHDRAWN');
          return out;
        },
        extract: (input, type) => inner.extract(input, type),
      };
      const app = createApp({ storageProvider: storage, readingProvider: provider });
      const id = await newRecord(app);
      await app.locals.readingService.idle();
      expect(inner.calls.map((c) => c.op)).toEqual(['classify']);
      await expectCancelled(id);
    });
  }

  for (const regrant of [false, true]) {
    it(`a worker answer arriving after a withdrawal${regrant ? ' and a new agreement' : ''} is dropped, with no health data in logs`, async () => {
      const jobs = new InMemoryMessageQueue();
      const results = new InMemoryMessageQueue();
      const logs: string[] = [];
      const app = createApp({ storageProvider: storage, readingDispatcher: new QueueReadingDispatcher(jobs), readingProvider: new QueuedReadingProvider('gemini-test') });
      const consumer = new ReadingResultConsumer(results, app.locals.readingService, (l) => logs.push(l));
      const id = await newRecord(app);
      await app.locals.readingService.idle();
      await new ExtractionWorker({ jobs, results, reader: storage, provider: mock(), log: (l) => logs.push(l) }).pollOnce(0);
      await consent('HEALTH_DATA', 'WITHDRAWN');
      if (regrant) await consent('HEALTH_DATA', 'GRANTED');
      expect(await consumer.pollOnce(0)).toBe(1);
      await expectCancelled(id);
      expect(logs.join('\n')).not.toMatch(/Testmed|Asha/);
    });
  }
});

describe('T01-23: an email account needs finished details and an age check before health routes', () => {
  useDb();

  it('is refused until S03, stays refused under 18, then gets in', async () => {
    const app = createApp({ authAdapter: asSystem(new DatabaseAuthProviderAdapter(getPrismaClient())) });
    const signup = await request(app).post(`${API}/auth/signup`).send({ email: 'asha@seed.ayoreni.test', password: 'correct horse battery', termsVersion: TERMS, healthDataConsentVersion: HEALTH });
    expect(signup.status).toBe(201);
    const auth = { Authorization: `Bearer ${signup.body.data.session.accessToken}` };
    const health = ['/today', '/records', '/patient/health-profile'];
    for (const path of health) {
      const r = await request(app).get(`${API}${path}`).set(auth);
      expect(r.status, path).toBe(403);
      expect(r.body.error.code).toBe('ACCOUNT_INCOMPLETE');
    }
    const s03 = (dateOfBirth: string) => request(app).put(`${API}/auth/account`).set(auth).send({ fullName: 'Asha Test', dateOfBirth, gender: 'FEMALE', healthDataConsentVersion: HEALTH });
    const child = await s03('2015-01-01');
    expect(child.status).toBe(422);
    expect(child.body.error.code).toBe('UNDER_18');
    expect((await request(app).get(`${API}/records`).set(auth)).status).toBe(403);
    expect((await s03('1990-05-01')).status).toBe(200);
    for (const path of health) expect((await request(app).get(`${API}${path}`).set(auth)).status, path).toBe(200);
  });
});

describe('T01-05 and T01-19', () => {
  useDb();

  it('refuses an 11-digit Indian number on the server', async () => {
    for (const phone of ['98765432109', '+9198765432109']) {
      const r = await request(createApp()).post(`${API}/auth/otp/request`).send({ phone, installId: crypto.randomUUID(), termsVersion: TERMS });
      expect(r.status, phone).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PHONE');
    }
  });

  it('a first recovery code is "made", not "replaced"', async () => {
    const p = await createPatient();
    await new NotificationService(getPrismaClient()).onAccountEvent({ type: 'recovery_code_changed', userId: p.userId, patientProfileId: p.patientProfileId, at: new Date(), currentDeviceId: crypto.randomUUID(), first: true });
    const row = await sys(() => getPrismaClient().notification.findFirstOrThrow({ where: { type: 'recovery_code_changed' } }));
    expect(row.params).toEqual({ first: true });
    const ctx = { today: '2026-12-24' } as Parameters<typeof renderItem>[2];
    expect(renderItem('recovery_code_changed', { first: true }, ctx).title).toBe('A recovery code was made');
    expect(renderItem('recovery_code_changed', {}, ctx).title).toBe('Your recovery code was replaced');
  });
});
