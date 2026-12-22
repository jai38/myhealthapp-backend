import { Rng } from './rng.js';
import { SeedOptions, World, WorldBuilder } from './builder.js';
import { buildBulkUsers, buildPersonas } from './personas.js';
import { buildAshaTimeline } from './asha-timeline.js';
import { buildAccountStates } from './account-states.js';
import { buildFamily } from './family.js';
import { buildTestPersonas } from './test-personas.js';

export const DEFAULT_SEED = 20261107;

/** Builds the whole synthetic world in memory. Pure: no database, no network, no clock reads. */
export function generateWorld(opts: SeedOptions): World {
  const builder = new WorldBuilder(new Rng(opts.seed), opts);
  buildPersonas(builder);
  buildAshaTimeline(builder);
  buildAccountStates(builder);
  buildFamily(builder);
  buildBulkUsers(builder);
  // After the bulk users, so their random draws (and so their data) are unchanged.
  buildTestPersonas(builder);
  // Last, so no earlier random draw moves. No seeded persona models a withheld or withdrawn consent.
  grantPersonaConsents(builder);
  return builder.world;
}

/** Every account whose own profile is complete has accepted the terms and health-data notices. */
function grantPersonaConsents(b: WorldBuilder): void {
  const complete = new Set(b.world.profiles.filter((p) => p.profileCompletedAt).map((p) => p.userId));
  for (const u of b.world.users) {
    if (complete.has(u.id as string)) b.grantConsents(u.id as string, u.createdAt as Date);
  }
}

export function worldCounts(w: World): Record<string, number> {
  return {
    users: w.users.length,
    patientProfiles: w.profiles.length,
    documents: w.documents.length,
    uploadIntents: w.uploadIntents.length,
    prescriptions: w.prescriptions.length,
    prescriptionItems: w.items.length,
    courses: w.courses.length,
    scheduleVersions: w.schedules.length,
    intakeEntries: w.intakes.length,
    timelineEvents: w.timeline.length,
    auditEvents: w.audits.length,
    healthRecords: w.healthRecords.length,
    courseEvents: w.courseEvents.length,
    conditions: w.conditions.length,
    measurements: w.measurements.length,
    allergies: w.allergies.length,
    accountPauses: w.accountPauses.length,
    dataExports: w.dataExports.length,
    grants: w.grants.length,
    grantEvents: w.grantEvents.length,
    profileInvites: w.profileInvites.length,
    consents: w.consents.length,
  };
}
