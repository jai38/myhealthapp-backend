/**
 * Phase 12 B1: the schema (migration 0019), its checks, row-level security for the new tables, the app_set_scope database
 * lock, and the migration's backfill on a database that holds pre-0019 data. Synthetic people only.
 */
import { describe, it, expect, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { useDb, createPatient, sys, type TestPatient } from './support/db.js';
import { adminUrl, assertLocal, urlFor } from './support/db-config.js';
import { getPrismaClient, runTransaction } from '../src/modules/persistence/database.js';
import { runAsPatient, runAsUser } from '../src/modules/persistence/patient-context.js';
import { errorHandler } from '../src/middleware/errorHandler.js';

const prisma = () => getPrismaClient();
// A Prisma query is lazy: it must be awaited inside the scope, so the scoped helpers await for the caller.
const inPatient = <T>(pid: string, fn: () => PromiseLike<T> | T, userId?: string): Promise<T> => runAsPatient(pid, async () => await fn(), userId);
const inUser = <T>(userId: string, fn: () => PromiseLike<T> | T): Promise<T> => runAsUser(userId, async () => await fn());
type Create = Parameters<ReturnType<typeof getPrismaClient>['profileGrant']['create']>[0]['data'];

function grantData(pid: string, grantee: TestPatient, over: Partial<Create> = {}): Create {
  return {
    patientProfileId: pid,
    granteeUserId: grantee.userId,
    role: 'MANAGER',
    accessLevel: 'FULL',
    status: 'ACTIVE',
    grantedByUserId: grantee.userId,
    consentMethod: 'ADULT_OTP',
    consentedAt: new Date(),
    ...over,
  } as Create;
}
const addGrant = (pid: string, grantee: TestPatient, over: Partial<Create> = {}) => sys(() => prisma().profileGrant.create({ data: grantData(pid, grantee, over) }));
const makeDependent = (over: Record<string, unknown> = {}) =>
  sys(() => prisma().patientProfile.create({ data: { userId: null, kind: 'DEPENDENT', fullName: 'Riya Test', dateOfBirth: new Date('2015-05-05'), ...over } as never }));

afterAll(async () => {
  await getPrismaClient().$disconnect();
});

describe('Phase 12 B1: the database lock (app_set_scope)', () => {
  useDb();

  it('a request scope is refused unless the user is linked to the patient, on every query', async () => {
    const A = await createPatient({ fullName: 'Mom Test' });
    const M = await createPatient();
    const read = (userId?: string) => inPatient(A.patientProfileId, () => prisma().patientProfile.findMany(), userId);

    expect((await read(A.userId)).map((p) => p.id)).toEqual([A.patientProfileId]); // the owner's own row
    await expect(read(M.userId)).rejects.toThrow(/app_set_scope_denied/); // no link at all
    await expect(read(crypto.randomUUID())).rejects.toThrow(/app_set_scope_denied/);
    await expect(inPatient('not-a-uuid', () => prisma().patientProfile.findMany(), A.userId)).rejects.toThrow(/app_set_scope_denied/);

    // Only ACTIVE gives access.
    for (const status of ['PENDING', 'REVOKED', 'EXPIRED', 'PENDING_OWNER_DECISION'] as const) {
      const U = await createPatient();
      await addGrant(A.patientProfileId, U, { status, ...(status === 'PENDING' || status === 'EXPIRED' ? { consentMethod: null, consentedAt: null } : {}) });
      await expect(read(U.userId), status).rejects.toThrow(/app_set_scope_denied/);
    }

    // An ACTIVE grant gives access, and the owner's account state matters: deactivated or pending deletion is refused.
    const grant = await addGrant(A.patientProfileId, M);
    expect((await read(M.userId)).map((p) => p.id)).toEqual([A.patientProfileId]);
    for (const state of ['DEACTIVATED', 'PENDING_DELETION'] as const) {
      await sys(() => prisma().user.update({ where: { id: A.userId }, data: { accountState: state } }));
      await expect(read(M.userId), state).rejects.toThrow(/app_set_scope_denied/);
    }
    await sys(() => prisma().user.update({ where: { id: A.userId }, data: { accountState: 'ACTIVE' } }));

    // A revoke committed in the middle of a request stops the request's next query (and the interactive path too).
    await runAsPatient(
      A.patientProfileId,
      async () => {
        expect((await prisma().patientProfile.findMany()).length).toBe(1);
        await sys(() => prisma().profileGrant.update({ where: { id: grant.id }, data: { status: 'REVOKED', revokedAt: new Date() } }));
        await expect(prisma().patientProfile.findMany()).rejects.toThrow(/app_set_scope_denied/);
        await expect(runTransaction(prisma(), (tx) => tx.course.findMany())).rejects.toThrow(/app_set_scope_denied/);
      },
      M.userId,
    );
  });

  it('a revoke that lands after the guard answers 404 through the error handler', async () => {
    const A = await createPatient();
    const M = await createPatient();
    const app = express();
    app.get('/x', (_req, res, next) => {
      runAsPatient(A.patientProfileId, () => prisma().course.findMany().then((rows) => res.json({ rows }), next), M.userId);
    });
    app.use(errorHandler);
    const res = await request(app).get('/x');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  it('code with no user (workers, system, tests) is not checked here, and no patient and no system sees nothing', async () => {
    const A = await createPatient();
    expect((await inPatient(A.patientProfileId, () => prisma().patientProfile.findMany())).length).toBe(1);
    expect(await prisma().patientProfile.findMany()).toEqual([]);
  });
});

describe('Phase 12 B1: row-level security of the new tables', () => {
  useDb();

  it('profile_grants: the owner sees who manages them, a manager sees only their own links, and nobody writes through the read-only policy', async () => {
    const A = await createPatient();
    const B = await createPatient();
    const M = await createPatient();
    const N = await createPatient();
    const onA = await addGrant(A.patientProfileId, M);
    const onB = await addGrant(B.patientProfileId, M);
    await addGrant(A.patientProfileId, N, { accessLevel: 'VIEW' });

    // Patient scope A: A's grants, never B's.
    const seenByA = await inPatient(A.patientProfileId, () => prisma().profileGrant.findMany(), A.userId);
    expect(seenByA.map((g) => g.patientProfileId)).toEqual([A.patientProfileId, A.patientProfileId]);
    // User scope M with no patient: exactly M's links (the switcher's list), on two profiles.
    const mine = await inUser(M.userId, () => prisma().profileGrant.findMany());
    expect(mine.map((g) => g.id).sort()).toEqual([onA.id, onB.id].sort());
    expect(await inUser(M.userId, () => prisma().patientProfile.findMany())).toEqual([]);
    // Read only: the grantee policy cannot create, change or delete a grant.
    await expect(inUser(M.userId, () => prisma().profileGrant.create({ data: grantData(A.patientProfileId, N) }))).rejects.toThrow();
    expect((await inUser(M.userId, () => prisma().profileGrant.updateMany({ where: { id: onA.id }, data: { accessLevel: 'VIEW' } }))).count).toBe(0);
    expect((await inUser(M.userId, () => prisma().profileGrant.deleteMany({ where: { id: onA.id } }))).count).toBe(0);
    expect((await sys(() => prisma().profileGrant.findUnique({ where: { id: onA.id } })))?.accessLevel).toBe('FULL');
    // No scope at all sees nothing, and another patient's scope cannot write a grant for A.
    expect(await prisma().profileGrant.findMany()).toEqual([]);
    await expect(inPatient(B.patientProfileId, () => prisma().profileGrant.create({ data: grantData(A.patientProfileId, N) }), B.userId)).rejects.toThrow();
  });

  it('grant events, invites, claims and notification marks are scoped; invites and claims are system only', async () => {
    const A = await createPatient();
    const B = await createPatient();
    const M = await createPatient();
    const grant = await addGrant(A.patientProfileId, M);
    await sys(() => prisma().profileGrantEvent.create({ data: { grantId: grant.id, patientProfileId: A.patientProfileId, actorUserId: M.userId, event: 'CONSENTED', accessLevel: 'FULL', noticeVersion: 'n1' } }));
    const dep = await makeDependent();
    await sys(() => prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: M.userId, phoneHmac: 'h', phoneMasked: '+91 •••••3210', accessLevel: 'FULL', expiresAt: new Date(Date.now() + 86_400_000) } }));
    await sys(() => prisma().profileClaim.create({ data: { patientProfileId: dep.id, initiatedByUserId: M.userId, phoneHmac: 'h', phoneMasked: '+91 •••••3210', expiresAt: new Date(Date.now() + 86_400_000) } }));
    const note = await sys(() => prisma().notification.create({ data: { patientProfileId: A.patientProfileId, type: 'record_ready', groupKind: 'updates', dedupeKey: 'k1' } }));
    await sys(() => prisma().notificationUserState.create({ data: { notificationId: note.id, userId: M.userId, readAt: new Date() } }));

    // Events: A's scope sees them, B's does not.
    expect(await inPatient(A.patientProfileId, () => prisma().profileGrantEvent.count(), A.userId)).toBe(1);
    expect(await inPatient(B.patientProfileId, () => prisma().profileGrantEvent.count(), B.userId)).toBe(0);
    // Marks follow the notification's patient.
    expect(await inPatient(A.patientProfileId, () => prisma().notificationUserState.count(), A.userId)).toBe(1);
    expect(await inPatient(B.patientProfileId, () => prisma().notificationUserState.count(), B.userId)).toBe(0);
    // Invites and claims: a patient scope, a user scope and no scope all see nothing, even their own; system sees them.
    for (const scoped of [
      () => inPatient(A.patientProfileId, () => Promise.all([prisma().profileInvite.count(), prisma().profileClaim.count()]), A.userId),
      () => inPatient(dep.id, () => Promise.all([prisma().profileInvite.count(), prisma().profileClaim.count()])),
      () => inUser(M.userId, () => Promise.all([prisma().profileInvite.count(), prisma().profileClaim.count()])),
    ]) {
      expect(await scoped()).toEqual([0, 0]);
    }
    expect(await sys(() => Promise.all([prisma().profileInvite.count(), prisma().profileClaim.count()]))).toEqual([1, 1]);
    await expect(inUser(M.userId, () => prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: M.userId, phoneHmac: 'h2', phoneMasked: 'x', accessLevel: 'VIEW', expiresAt: new Date() } }))).rejects.toThrow();
  });
});

describe('Phase 12 B1: the database checks', () => {
  useDb();
  const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re);

  it('a guardian is always FULL and can never have critical alerts switched off', async () => {
    const G = await createPatient();
    const dep = await makeDependent();
    await refused(addGrant(dep.id, G, { role: 'GUARDIAN', accessLevel: 'VIEW', consentMethod: 'GUARDIAN_DECLARATION_OTP' }), /profile_grants_guardian_full_check/);
    await refused(addGrant(dep.id, G, { role: 'GUARDIAN', alertLevel: 'NONE', consentMethod: 'GUARDIAN_DECLARATION_OTP' }), /profile_grants_guardian_alerts_check/);
    await addGrant(dep.id, G, { role: 'GUARDIAN', alertLevel: 'CRITICAL_ONLY', consentMethod: 'GUARDIAN_DECLARATION_OTP' });
    // A manager of an adult may be View only, and may switch every alert off.
    const A = await createPatient();
    const M = await createPatient();
    await addGrant(A.patientProfileId, M, { accessLevel: 'VIEW', alertLevel: 'NONE' });
    // And the guardian's alerts can't be turned off later either.
    await refused(sys(() => prisma().profileGrant.updateMany({ where: { granteeUserId: G.userId }, data: { alertLevel: 'NONE' } })), /profile_grants_guardian_alerts_check/);
  });

  it('a grant is ACTIVE only with a recorded consent; an end reason is one of the known codes', async () => {
    const A = await createPatient();
    const M = await createPatient();
    await refused(addGrant(A.patientProfileId, M, { consentMethod: null }), /profile_grants_active_consented_check/);
    await refused(addGrant(A.patientProfileId, M, { consentedAt: null }), /profile_grants_active_consented_check/);
    await refused(addGrant(A.patientProfileId, M, { status: 'REVOKED', endReason: 'BECAUSE' }), /profile_grants_end_reason_check/);
  });

  it('a guardian grant needs a dependent profile, and nobody holds a grant on their own profile', async () => {
    const A = await createPatient();
    const M = await createPatient();
    await refused(addGrant(A.patientProfileId, M, { role: 'GUARDIAN', consentMethod: 'GUARDIAN_DECLARATION_OTP' }), /a guardian grant needs a dependent profile/);
    await refused(addGrant(A.patientProfileId, A), /a user cannot hold a grant on their own profile/);
    // After a handover a former guardian grant may wait for the owner's decision on what is now a SELF profile.
    const dep = await makeDependent();
    const G = await createPatient();
    const g = await addGrant(dep.id, G, { role: 'GUARDIAN', consentMethod: 'GUARDIAN_DECLARATION_OTP' });
    const young = await sys(() => prisma().user.create({ data: { phoneE164: '+919000099999', authProvider: 'PHONE', isVerified: true } }));
    await sys(() => prisma().patientProfile.update({ where: { id: dep.id }, data: { userId: young.id, kind: 'SELF', claimedAt: new Date() } }));
    await sys(() => prisma().profileGrant.update({ where: { id: g.id }, data: { status: 'PENDING_OWNER_DECISION' } }));
    await refused(sys(() => prisma().profileGrant.update({ where: { id: g.id }, data: { status: 'ACTIVE' } })), /a guardian grant needs a dependent profile/);
  });

  it('one live grant per person and profile; a closed one does not block a new request', async () => {
    const A = await createPatient();
    const M = await createPatient();
    const first = await addGrant(A.patientProfileId, M);
    await refused(addGrant(A.patientProfileId, M, { accessLevel: 'VIEW' }), /Unique constraint|profile_grants_one_live_key/);
    await sys(() => prisma().profileGrant.update({ where: { id: first.id }, data: { status: 'REVOKED', revokedAt: new Date() } }));
    await addGrant(A.patientProfileId, M, { accessLevel: 'VIEW' });
  });

  it('a dependent has a date of birth and no login; a profile without a login must be a dependent', async () => {
    await refused(makeDependent({ dateOfBirth: null }), /patient_profiles_dependent_dob_check/);
    await refused(sys(() => prisma().patientProfile.create({ data: { userId: null, kind: 'SELF', fullName: 'No Login Test' } })), /patient_profiles_login_or_dependent_check/);
    const dep = await makeDependent();
    expect(dep).toMatchObject({ userId: null, kind: 'DEPENDENT' });
    // Dependents are many: user_id stays unique but NULLs are not equal.
    await makeDependent({ fullName: 'Second Test' });
  });

  it('invites and claims: one pending of each kind per number or profile', async () => {
    const M = await createPatient();
    const dep = await makeDependent();
    const invite = (hmac = 'h', over: Record<string, unknown> = {}) =>
      sys(() => prisma().profileInvite.create({ data: { kind: 'ADULT_MANAGE', inviterUserId: M.userId, phoneHmac: hmac, phoneMasked: 'x', accessLevel: 'FULL', expiresAt: new Date(Date.now() + 1000), ...over } as never }));
    await invite();
    await refused(invite(), /Unique constraint|profile_invites_one_pending_key/); // an adult invite has no profile: still one per number
    await invite('other');
    await invite('h', { kind: 'SECOND_GUARDIAN', patientProfileId: dep.id });
    const claim = () => sys(() => prisma().profileClaim.create({ data: { patientProfileId: dep.id, initiatedByUserId: M.userId, phoneHmac: 'h', phoneMasked: 'x', expiresAt: new Date(Date.now() + 1000) } }));
    await claim();
    await refused(claim(), /Unique constraint|profile_claims_one_pending_key/);
    await refused(sys(() => prisma().profileClaim.updateMany({ data: { dobCheckAttempts: 4 } })), /profile_claims_attempts_check/);
  });

  it('the new columns and enum values exist with safe defaults', async () => {
    const A = await createPatient();
    const device = await sys(() => prisma().device.create({ data: { userId: A.userId, installIdHmac: 'i', name: 'Test phone', platform: 'android' } }));
    expect(device.lockScreenNames).toBe(false);
    const purposes = await sys(() => prisma().$queryRawUnsafe<{ v: string }[]>(`SELECT unnest(enum_range(NULL::"OtpPurpose"))::text AS v`));
    expect(purposes.map((p) => p.v)).toEqual(expect.arrayContaining(['SIGN_IN', 'GRANT_CONSENT', 'GUARDIAN_CONSENT']));
    const profile = await sys(() => prisma().patientProfile.findUnique({ where: { id: A.patientProfileId } }));
    expect(profile).toMatchObject({ kind: 'SELF', createdByUserId: null, claimedAt: null });
  });

  it('deleting a login removes the grants it holds, and deleting a profile removes the grants on it and their receipts', async () => {
    const A = await createPatient();
    const M = await createPatient();
    const grant = await addGrant(A.patientProfileId, M);
    await sys(() => prisma().profileGrantEvent.create({ data: { grantId: grant.id, patientProfileId: A.patientProfileId, event: 'CONSENTED' } }));
    await sys(() => prisma().user.delete({ where: { id: M.userId } }));
    expect(await sys(() => prisma().profileGrant.count())).toBe(0);
    expect(await sys(() => prisma().profileGrantEvent.count())).toBe(0);
    const N = await createPatient();
    await addGrant(A.patientProfileId, N);
    await sys(() => prisma().user.delete({ where: { id: A.userId } }));
    expect(await sys(() => prisma().profileGrant.count())).toBe(0);
  });
});

describe('Phase 12 B1: migration 0019 on a database with existing data', () => {
  it('adds the new schema, keeps every existing account as it was and backfills the owner rows', async () => {
    const admin = adminUrl();
    assertLocal(admin);
    const dbName = `ayoreni_test_mig0019_${crypto.randomBytes(4).toString('hex')}`;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig0019-'));
    const adminClient = new PrismaClient({ datasourceUrl: admin });
    const scratchUrl = urlFor(admin, dbName);
    const deploy = () =>
      execFileSync(path.resolve('node_modules/.bin/prisma'), ['migrate', 'deploy', '--schema', path.join(root, 'schema.prisma')], {
        env: { ...process.env, DATABASE_URL: scratchUrl },
        stdio: ['ignore', 'ignore', 'inherit'],
      });
    try {
      await adminClient.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      // Everything before 0019 first.
      const migrations = path.resolve('prisma/migrations');
      fs.copyFileSync(path.resolve('prisma/schema.prisma'), path.join(root, 'schema.prisma'));
      fs.mkdirSync(path.join(root, 'migrations'));
      fs.copyFileSync(path.join(migrations, 'migration_lock.toml'), path.join(root, 'migrations/migration_lock.toml'));
      const all = fs.readdirSync(migrations).filter((n) => /^\d{4}_/.test(n) && n <= '0019_family_profiles').sort();
      expect(all[all.length - 1]).toBe('0019_family_profiles');
      for (const name of all.slice(0, -1)) fs.cpSync(path.join(migrations, name), path.join(root, 'migrations', name), { recursive: true });
      deploy();

      const db = new PrismaClient({ datasourceUrl: scratchUrl });
      try {
        const [u1, u2, u3] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const [p1, p2, p3] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        for (const [i, u] of [u1, u2, u3].entries()) {
          await db.$executeRawUnsafe(`INSERT INTO users (id, phone_e164, auth_provider, is_verified, updated_at) VALUES ('${u}', '+91900000000${i}', 'PHONE', true, now())`);
        }
        for (const [i, [p, u]] of [[p1, u1], [p2, u2], [p3, u3]].entries()) {
          await db.$executeRawUnsafe(`INSERT INTO patient_profiles (id, user_id, full_name, updated_at) VALUES ('${p}', '${u}', 'Existing Test ${i}', now())`);
        }
        // p1 has its owner row; p2 has none (the backfill adds it); p3's owner row was revoked (the backfill leaves it so).
        await db.$executeRawUnsafe(`INSERT INTO patient_access (id, user_id, patient_profile_id, role) VALUES (gen_random_uuid(), '${u1}', '${p1}', 'OWNER')`);
        await db.$executeRawUnsafe(`INSERT INTO patient_access (id, user_id, patient_profile_id, role, revoked_at) VALUES (gen_random_uuid(), '${u3}', '${p3}', 'OWNER', now())`);
        await db.$executeRawUnsafe(`INSERT INTO devices (id, user_id, install_id_hmac, name, platform, updated_at) VALUES (gen_random_uuid(), '${u1}', 'i', 'Test phone', 'android', now())`).catch(async () => {
          await db.$executeRawUnsafe(`INSERT INTO devices (id, user_id, install_id_hmac, name, platform) VALUES (gen_random_uuid(), '${u1}', 'i', 'Test phone', 'android')`);
        });

        fs.cpSync(path.join(migrations, '0019_family_profiles'), path.join(root, 'migrations/0019_family_profiles'), { recursive: true });
        deploy();

        const rows = <T>(sql: string) => db.$queryRawUnsafe<T[]>(sql);
        expect(await rows<{ kind: string; user_id: string | null; created_by_user_id: string | null }>(`SELECT kind::text, user_id::text, created_by_user_id::text FROM patient_profiles ORDER BY full_name`)).toEqual([
          { kind: 'SELF', user_id: u1, created_by_user_id: null },
          { kind: 'SELF', user_id: u2, created_by_user_id: null },
          { kind: 'SELF', user_id: u3, created_by_user_id: null },
        ]);
        const access = await rows<{ patient_profile_id: string; user_id: string; role: string; revoked: boolean }>(`SELECT patient_profile_id::text, user_id::text, role::text, (revoked_at IS NOT NULL) AS revoked FROM patient_access ORDER BY patient_profile_id`);
        expect(access.sort((x, y) => x.patient_profile_id.localeCompare(y.patient_profile_id))).toEqual(
          [
            { patient_profile_id: p1, user_id: u1, role: 'OWNER', revoked: false },
            { patient_profile_id: p2, user_id: u2, role: 'OWNER', revoked: false },
            { patient_profile_id: p3, user_id: u3, role: 'OWNER', revoked: true },
          ].sort((x, y) => x.patient_profile_id.localeCompare(y.patient_profile_id)),
        );
        // No grants, invites or claims are created, and nothing else moved.
        for (const t of ['profile_grants', 'profile_grant_events', 'profile_invites', 'profile_claims', 'notification_user_states']) {
          expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n, t).toBe(0);
        }
        expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM users`))[0]!.n).toBe(3);
        expect((await rows<{ lock_screen_names: boolean }>(`SELECT lock_screen_names FROM devices`))[0]).toEqual({ lock_screen_names: false });
        expect((await rows<{ is_nullable: string }>(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'patient_profiles' AND column_name = 'user_id'`))[0]!.is_nullable).toBe('YES');
        // The lock function is installed.
        expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'app_set_scope'`))[0]!.n).toBe(1);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await adminClient.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminClient.$disconnect();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
