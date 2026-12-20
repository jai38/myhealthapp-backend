import type { Prisma } from '@prisma/client';
import type { WorldBuilder } from './builder.js';
import { med } from './catalog.js';
import { ASHA_TEST_PHONE, addRecord, checked } from './asha-timeline.js';

/**
 * Plan v2 Phase 10 T5: synthetic accounts in each account state, for the Phase 10 dev check. All are
 * `@seed.ayoreni.test`, with dev test numbers from the reserved +91 99999 0xxxx block (infra OTP_TEST_NUMBERS).
 *
 * - "Nila Test" (+91 99999 00007): active, one medicine with recent doses. The dev check deactivates and reactivates it.
 * - "Deactivated Test" (00004): DEACTIVATED, with an open pause. Signing in offers Reactivate.
 * - "Pending Test" (00005): PENDING_DELETION, purge date 20 days out. Signing in offers Restore.
 * - "Due Test" (00006): PENDING_DELETION with the purge date already passed and two documents, so the next purge
 *   run removes it.
 * - Asha Test (00001, from asha-timeline.ts): a ready export from yesterday and a closed pause three weeks ago.
 */
export const ACCOUNT_STATE_PHONES = {
  // 00002 and 00003 belong to the family people (family.ts); Nila moved to 00007.
  nila: '+919999900007',
  deactivated: '+919999900004',
  pending: '+919999900005',
  due: '+919999900006',
} as const;

const DAY = 86_400_000;

function phoneAccount(b: WorldBuilder, userId: string, phone: string): void {
  const user = b.world.users.find((u) => u.id === userId);
  if (!user) return;
  user.phoneE164 = phone;
  user.phoneVerifiedAt = new Date(b.now.getTime() - 200 * DAY);
  user.lastActiveAt = new Date(b.now.getTime() - DAY);
}

export function buildAccountStates(b: WorldBuilder): void {
  const now = b.now;
  const at = (days: number) => new Date(now.getTime() + days * DAY);
  const w = b.world;
  const pauses = w.accountPauses;
  const dataExports = w.dataExports;

  // Active, to be deactivated in the dev check.
  const nila = b.addUser({
    slug: 'nila-test',
    persona: 'Active phone account for the Phase 10 deactivate and reactivate check',
    covers: ['Deactivate signs out; Reactivate shows no doses for paused days and turns reminders off'],
    fullName: 'Nila Test',
    dob: new Date('1990-06-15T00:00:00Z'),
    gender: 'Female',
    createdAt: at(-120),
  });
  phoneAccount(b, nila.info.userId, ACCOUNT_STATE_PHONES.nila);
  nila.addManualMedication({ med: med('shelcal'), frequency: '0-1-0', start: at(-30), status: 'ACTIVE', reminderTimes: ['13:00'] });

  // Deactivated a week ago: the pause is open.
  const deact = b.addUser({
    slug: 'deactivated-test',
    persona: 'Deactivated account (Phase 10 D2)',
    covers: ['Sign-in offers Reactivate or Delete Instead', 'Access token answers 401 ACCOUNT_INACTIVE'],
    fullName: 'Deactivated Test',
    dob: new Date('1985-01-20T00:00:00Z'),
    gender: 'Male',
    createdAt: at(-200),
  });
  phoneAccount(b, deact.info.userId, ACCOUNT_STATE_PHONES.deactivated);
  setState(b, deact.info.userId, { accountState: 'DEACTIVATED', deactivatedAt: at(-7) });
  pauses.push({ id: b.rng.uuid(), patientProfileId: deact.info.profileId, startedAt: at(-7), endedAt: null });

  // Waiting for deletion, 20 days left.
  const pending = b.addUser({
    slug: 'pending-test',
    persona: 'Account waiting for deletion (Phase 10 D3)',
    covers: ['Sign-in on a new phone asks the second factor first, then Restore or Keep Deletion', '"This isn\'t my account" shows the date'],
    fullName: 'Pending Test',
    dob: new Date('1979-11-02T00:00:00Z'),
    gender: 'Female',
    createdAt: at(-300),
  });
  phoneAccount(b, pending.info.userId, ACCOUNT_STATE_PHONES.pending);
  setState(b, pending.info.userId, { accountState: 'PENDING_DELETION', deletionRequestedAt: at(-10), purgeAfter: at(20) });
  pauses.push({ id: b.rng.uuid(), patientProfileId: pending.info.profileId, startedAt: at(-10), endedAt: null });

  // Due: its 30 days ended yesterday. The next purge run removes it, documents included.
  const due = b.addUser({
    slug: 'due-test',
    persona: 'Account past its 30-day window (Phase 10 D10)',
    covers: ['The scheduled purge removes the account, its rows and its files'],
    fullName: 'Due Test',
    dob: new Date('1995-04-09T00:00:00Z'),
    gender: 'Male',
    createdAt: at(-400),
  });
  phoneAccount(b, due.info.userId, ACCOUNT_STATE_PHONES.due);
  setState(b, due.info.userId, { accountState: 'PENDING_DELETION', deletionRequestedAt: at(-31), purgeAfter: at(-1) });
  pauses.push({ id: b.rng.uuid(), patientProfileId: due.info.profileId, startedAt: at(-31), endedAt: null });
  for (const [i, iso] of [at(-60), at(-45)].entries()) {
    addRecord(b, due.info.profileId, due.info.userId, {
      type: 'laboratory_report',
      title: `Seed lab report ${i + 1}`,
      uploadedAt: iso.toISOString(),
      items: [
        checked('details', 'details', { labName: 'Testlab', nameOnDocument: 'Due Test', collectedDate: iso.toISOString().slice(0, 10) }),
        checked('results', 'result', { testName: 'Haemoglobin', result: '14.1', unit: 'g/dL', referenceRange: '13.0 - 17.0' }),
      ],
      file: { kind: 'pdf', heading: 'Testlab', name: `due-lab-${i + 1}.pdf` },
    });
  }

  // Asha: a closed pause three weeks ago, and a ready export from yesterday.
  const asha = w.users.find((u) => u.phoneE164 === ASHA_TEST_PHONE);
  const ashaProfile = asha ? w.profiles.find((p) => p.userId === asha.id) : undefined;
  if (asha && ashaProfile?.id) {
    pauses.push({ id: b.rng.uuid(), patientProfileId: ashaProfile.id, startedAt: at(-24), endedAt: at(-21) });
    const exportId = b.rng.uuid();
    // The writer builds the real file from the written rows and fills sizeBytes (write.ts, writeSeedExports).
    dataExports.push({
      id: exportId,
      patientProfileId: ashaProfile.id,
      userId: asha.id as string,
      status: 'ready',
      includeGenetic: false,
      forDeletion: false,
      storageKey: `exports/${ashaProfile.id}/${exportId}`,
      requestedAt: at(-1),
      startedAt: at(-1),
      readyAt: at(-1),
      expiresAt: at(6),
      attempts: 1,
    });
  }
}

function setState(b: WorldBuilder, userId: string, data: Partial<Prisma.UserCreateManyInput>): void {
  const user = b.world.users.find((u) => u.id === userId);
  if (user) Object.assign(user, data);
}
