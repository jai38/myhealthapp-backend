import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { getPrismaClient } from '../src/modules/persistence/database.js';
import { knownFrequency, normalizeExtraction, type ExtractedItem } from '../src/modules/ai-extraction/reading-output.js';
import { renderItem, type RecordCtx } from '../src/modules/notifications/items.js';
import { ACTIVITY_LABELS, activityLabel } from '../src/modules/family/activity-labels.js';
import { createPatient, sys, useDb, type TestPatient } from './support/db.js';
import { API, buildFamilyWorld, nextPhone } from './support/family-world.js';

/** Regressions for the December end-to-end run. Synthetic data only. */

const med = (medicineName: string, more: Record<string, string> = {}) => ({
  group: 'medicines',
  kind: 'medicine',
  page: 1,
  line: medicineName,
  fields: Object.fromEntries(Object.entries({ medicineName, ...more }).map(([k, v]) => [k, { text: v }])),
});
const field = (item: ExtractedItem, key: string) => item.fields.find((f) => f.key === key)!;

describe('reading output', () => {
  it('a group the model did not report is unreadable, never none (T05-01, rule 13)', () => {
    for (const type of ['imaging_report', 'medical_bill', 'other_document', 'hospitalization', 'consultation'] as const) {
      const out = normalizeExtraction(type, { items: [] }, 1);
      expect(Object.values(out.sections).every((v) => v === 'unreadable')).toBe(true);
    }
    expect(normalizeExtraction('consultation', { sections: { diagnosis: 'none' }, items: [] }, 1).sections).toMatchObject({ diagnosis: 'none', notes: 'unreadable' });
  });

  it('"Nil" and "None." are the page saying none, never a medicine or a test (T05-04)', () => {
    const raw = {
      sections: { medicines: 'found', tests_followups: 'found' },
      items: [med('Nil'), { group: 'tests_followups', kind: 'test', fields: { text: { text: 'None.' } } }, med('No medicines prescribed.')],
    };
    const out = normalizeExtraction('consultation', raw, 1);
    expect(out.items.filter((i) => i.group !== 'details')).toEqual([]);
    expect(out.sections).toMatchObject({ medicines: 'none', tests_followups: 'none' });
  });

  it('a blank mark is dropped without claiming none, and sodium ("NA") with a result is kept', () => {
    for (const mark of ['NA', 'N/A', '-', 'nil.']) {
      const out = normalizeExtraction('prescription', { items: [med(mark)] }, 1);
      expect(out.items.filter((i) => i.group === 'medicines')).toEqual([]);
      expect(out.sections.medicines).toBe(mark === 'nil.' ? 'none' : 'unreadable');
    }
    const lab = normalizeExtraction('laboratory_report', { items: [{ group: 'results', kind: 'result', fields: { testName: { text: 'NA' }, result: { text: '140' } } }] }, 1);
    expect(lab.items.filter((i) => i.group === 'results')).toHaveLength(1);
  });

  it('a 12-digit ID number is dropped from the reference id fields too (T05-17)', () => {
    const vax = normalizeExtraction('vaccination', { items: [{ group: 'details', kind: 'details', line: 'ID 0000 1111 2222', fields: { referenceId: { text: '0000 1111 2222' }, nameOnDocument: { text: 'Asha Test' } } }] }, 1);
    expect(JSON.stringify(vax)).not.toContain('0000 1111 2222');
    const other = normalizeExtraction('other_document', { items: [{ group: 'details', kind: 'details', fields: { referenceNumber: { text: '000011112222' } } }] }, 1);
    expect(JSON.stringify(other)).not.toContain('000011112222');
    const kept = normalizeExtraction('vaccination', { items: [{ group: 'details', kind: 'details', fields: { referenceId: { text: 'TEST-CERT-00012' } } }] }, 1);
    expect(field(kept.items[0]!, 'referenceId').readValue).toBe('TEST-CERT-00012');
  });

  it('a frequency that is not a known pattern is flagged unclear and kept as written (T05-02)', () => {
    for (const ok of ['1-0-1', '½-0-½', '1 - 1 - 1 - 1', 'OD', 'b.d.', 'Q.I.D.', 'q8h', 'SOS', 'once daily', 'Twice a day', '3 times a day', 'every 8 hours', 'once a week', 'alternate days', 'at bedtime', 'when required', '1 tab twice daily after food', '1-0-1 x 5 days']) {
      expect(knownFrequency(ok), ok).toBe(true);
    }
    for (const bad of ['0-(Redacted)ight', '1-?-1', 'as per chart xyz', 'after food', '[...]']) expect(knownFrequency(bad), bad).toBe(false);
    const out = normalizeExtraction('prescription', { items: [med('Testmed A', { frequency: '0-(Redacted)ight' })] }, 1);
    expect(field(out.items.find((i) => i.group === 'medicines')!, 'frequency')).toMatchObject({ asWritten: '0-(Redacted)ight', unclear: true });
  });
});

describe('bell wording', () => {
  const rec = (over: Partial<RecordCtx>): RecordCtx => ({ title: 'Synthetic gene title', createdAt: new Date('2026-12-24T05:00:00Z'), documentDate: new Date('2026-01-02'), documentType: 'genetic_report', isRestricted: true, savedAt: null, ...over });

  it('never names a restricted record by its title or kind (T05-07)', () => {
    for (const type of ['record_ready', 'record_check_reminder', 'reading_nothing_to_check'] as const) {
      for (const r of [rec({}), rec({ savedAt: new Date() }), rec({ documentType: 'other_document' })]) {
        const text = JSON.stringify(renderItem(type, { count: 1 }, { record: r, today: '2026-12-24' }));
        expect(text).not.toContain('Synthetic gene title');
        expect(text.toLowerCase()).not.toContain('genetic');
      }
    }
    expect(renderItem('record_ready', { count: 1 }, { record: rec({}), today: '2026-12-24' }).detail).toBe('Restricted record · 24 Dec · 1 item to check');
  });

  it('says "saved" only for a saved record (T05-06)', () => {
    const r = rec({ isRestricted: false, documentType: null });
    expect(renderItem('reading_nothing_to_check', {}, { record: r, today: '2026-12-24' }).title).toBe("We couldn't tell what this document is");
    expect(renderItem('reading_nothing_to_check', {}, { record: { ...r, documentType: 'imaging_report', savedAt: new Date() }, today: '2026-12-24' }).title).toBe('Your scan report is saved');
  });
});

describe('dates before birth, Today and the timeline', () => {
  useDb();
  let app: Express;
  let a: TestPatient;
  const send = (method: 'get' | 'post' | 'patch', url: string, body?: object) => {
    const r = request(app)[method](`/api/v1${url}`).set('Authorization', a.token);
    return body ? r.send(body) : r;
  };

  beforeEach(async () => {
    a = await createPatient({ fullName: 'Asha Test' });
    await sys(() => getPrismaClient().patientProfile.update({ where: { id: a.patientProfileId }, data: { dateOfBirth: new Date('1985-04-12') } }));
    app = createApp();
  });

  it('refuses a date before birth everywhere it can be typed (T06-02)', async () => {
    const refused = async (res: request.Response) => {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('DATE_BEFORE_BIRTH');
    };
    await refused(await send('post', '/measurements', { type: 'PULSE', value: 70, unit: 'bpm', takenAt: '1980-01-01T00:00:00Z' }));
    await refused(await send('post', '/conditions', { nameAsTyped: 'Testcond', status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 1980 } }));
    await refused(await send('post', '/patient/implants', { name: 'Stent', placedYear: 1985, placedMonth: 3 }));
    await refused(await send('post', '/patient/allergies', { allergenAsTyped: 'Latex', reactions: [{ when: { year: 1980 } }] }));
    const allergy = await send('post', '/patient/allergies', { allergenAsTyped: 'Latex' });
    expect(allergy.status).toBe(201);
    await refused(await send('post', `/patient/allergies/${allergy.body.data.id}/reactions`, { when: { year: 1984 } }));
    // The month of birth itself is fine.
    expect((await send('post', '/patient/implants', { name: 'Stent', placedYear: 1985, placedMonth: 4 })).status).toBe(201);
    const c = await send('post', '/conditions', { nameAsTyped: 'Testcond', status: 'CURRENT', certainty: 'CONFIRMED', since: { year: 1985 } });
    expect(c.status).toBe(201);
    await refused(await send('patch', `/conditions/${c.body.data.id}`, { since: { year: 1984 } }));
  });

  it('GET /today says when a reaction is on record for a dose (T06-03)', async () => {
    await send('post', '/patient/allergies', { allergenAsTyped: 'Testmed P' });
    for (const nameAsWritten of ['Testmed P 500 mg', 'Testmed Q 5 mg']) {
      expect((await send('post', '/courses', { kind: 'medicine', nameAsWritten, schedule: { times: ['08:00'] } })).status).toBe(201);
    }
    const res = await send('get', '/today');
    const doses = res.body.data.groups.flatMap((g: { doses: Array<{ nameAsWritten: string; reactionOnRecord: boolean }> }) => g.doses);
    expect(doses.map((d: { nameAsWritten: string; reactionOnRecord: boolean }) => [d.nameAsWritten, d.reactionOnRecord]).sort()).toEqual([
      ['Testmed P 500 mg', true],
      ['Testmed Q 5 mg', false],
    ]);
  });

  it('a timeline page at 2,000 entries stays fast (T07-12)', async () => {
    await sys(() =>
      getPrismaClient().condition.createMany({
        data: Array.from({ length: 1000 }, (_, i) => ({ patientProfileId: a.patientProfileId, nameAsTyped: `Testcond ${i}`, status: 'PAST', certainty: 'CONFIRMED', sinceYear: 1990 + (i % 30), untilYear: 2021 })),
      }),
    );
    await send('get', '/medical-timeline?limit=1');
    const started = Date.now();
    const res = await send('get', '/medical-timeline?limit=50');
    const took = Date.now() - started;
    expect(res.body.data.total).toBe(2000);
    expect(res.body.data.entries).toHaveLength(50);
    // Generous for a shared CI machine; about 30 ms on its own.
    expect(took).toBeLessThan(1500);
  }, 60_000);
});

describe('family', () => {
  useDb();

  it('tells the other guardian when one stops (T07-08), and Activity names each action (T07-09)', async () => {
    const w = buildFamilyWorld({ childSwitch: true });
    const one = await w.signIn(nextPhone(), { name: 'Asha Test', dateOfBirth: '1985-04-12' });
    const two = await w.signIn(nextPhone(), { name: 'Ravi Test', dateOfBirth: '1984-04-12' });
    const child = await sys(() => getPrismaClient().patientProfile.create({ data: { kind: 'DEPENDENT', fullName: 'Riya Test', dateOfBirth: new Date('2018-01-01') } }));
    const grant = (userId: string) =>
      sys(() => getPrismaClient().profileGrant.create({ data: { patientProfileId: child.id, granteeUserId: userId, grantedByUserId: userId, role: 'GUARDIAN', accessLevel: 'FULL', status: 'ACTIVE', consentMethod: 'GUARDIAN_DECLARATION_OTP', consentedByUserId: userId, consentedAt: new Date(), consentOtpVerifiedAt: new Date() } }));
    await grant(one.userId);
    const theirs = await grant(two.userId);
    expect((await w.api('delete', `${API}/family/grants/${theirs.id}`, two)).status).toBe(200);
    const bell = JSON.stringify((await w.api('get', `${API}/notifications`, one)).body.data);
    expect(bell).toContain('Ravi Test is no longer a guardian of Riya Test');

    const rows = await w.api('get', `${API}/family/access/activity`, one);
    for (const row of rows.body.data) expect(row.label).toBe(activityLabel(row.action));
  });

  it('every audit code in the code has its own words', () => {
    const root = path.resolve(__dirname, '../src/modules');
    const codes = new Set<string>();
    for (const file of ['medicines/audit.ts', 'records/audit.ts', 'conditions/audit.ts', 'measurements/audit.ts', 'health-profile/audit.ts', 'emergency-card/audit.ts', 'family/service.ts']) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      for (const m of text.matchAll(/'((?:COURSE|INTAKE|MEDICINE_RECORDED|HEALTH_RECORD|CONDITION|MEASUREMENT|UNITS|LAB_TESTS|HEALTH_PROFILE|ALLERGY|IMPLANT|EMERGENCY_C[A-Z]+|FAMILY|CHILD_PROFILE|DEPENDENT_AI|PROFILE_CLAIMED)_[A-Z_0-9]+)'/g)) codes.add(m[1]!);
    }
    // Resource types and error codes that share a prefix.
    const notActions = new Set(['HEALTH_RECORD_ITEM', 'INTAKE_ENTRY', 'LAB_TEST_LINK', 'EMERGENCY_CARD', 'EMERGENCY_CONTACT', 'HEALTH_PROFILE']);
    expect([...codes].filter((c) => !notActions.has(c) && !(c in ACTIVITY_LABELS))).toEqual([]);
  });
});
