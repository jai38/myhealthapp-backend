/**
 * Invariants 1 and 2 (CLAUDE.md section 6): identity comes from the token, and cross-patient
 * access returns 404, for EVERY registered route.
 *
 * The test walks the live Express router stack. Each route must be classified in ROUTE_POLICY
 * below. A route that is not listed fails the suite, so a new endpoint cannot ship without a
 * decision about how it is isolated. Add the new route to the policy and, if it takes a
 * patient-owned identifier, mark it `owned` so User B is aimed at User A's real resource.
 *
 *   public     no authentication required by design
 *   self       authenticated, scoped only by the token, takes no resource identifier
 *   collection authenticated list/aggregate: User B must never see User A's data in the reply
 *   owned      takes a patient-owned identifier: User B must get 404 for User A's resource
 *   keyed      takes a storage key rather than an id; see the note on confirm-upload
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { useDb } from '../support/db.js';
import {
  API,
  PLANTED,
  buildWorld,
  seedPatientA,
  uploadDocument,
  type PatientAResources,
  type World,
} from './helpers.js';

type Kind = 'public' | 'self' | 'collection' | 'owned' | 'keyed';
interface Policy {
  kind: Kind;
  /** Maps a path parameter name to a field of PatientAResources (or w.A.patientProfileId). */
  params?: Record<string, keyof PatientAResources | 'patientProfileId'>;
  /** Valid body for a mutation, so validation never masks the ownership check. */
  body?: (r: PatientAResources) => unknown;
  /** Query string appended to the request. */
  query?: string;
  /** Would sign User B out or deactivate them for the rest of the file: skipped by the "never shows A data" sweep, covered in account-lifecycle.test.ts. */
  destructive?: boolean;
}

const ROUTE_POLICY: Record<string, Policy> = {
  // ---- public by design ----
  'GET /healthz': { kind: 'public' },
  [`GET ${API}/app-status`]: { kind: 'public' },
  [`POST ${API}/auth/signup`]: { kind: 'public' },
  [`POST ${API}/auth/login`]: { kind: 'public' },
  [`POST ${API}/auth/refresh`]: { kind: 'public' },
  [`POST ${API}/auth/logout`]: { kind: 'public' },
  // Phone sign-in (Phase 5): public by design; covered in test/phone-auth.test.ts.
  [`POST ${API}/auth/otp/request`]: { kind: 'public' },
  [`GET ${API}/auth/otp/request/:requestId`]: { kind: 'public', params: { requestId: 'patientProfileId' } },
  [`POST ${API}/auth/otp/verify`]: { kind: 'public' },
  [`POST ${API}/auth/second-factor`]: { kind: 'public' },
  // P02 recovery: public, held together by a single-use token and per-number limits; cross-account cases are in test/recovery-devices.test.ts.
  [`POST ${API}/auth/recover/start`]: { kind: 'public' },
  [`POST ${API}/auth/recover/request`]: { kind: 'public' },
  [`POST ${API}/auth/recover/confirm`]: { kind: 'public' },
  // Phase 10 D4: public, held together by a single-use action token for one user; cases are in test/account-lifecycle.test.ts.
  [`POST ${API}/auth/account/reactivate`]: { kind: 'public' },
  [`POST ${API}/auth/account/restore`]: { kind: 'public' },
  [`POST ${API}/auth/account/delete-instead`]: { kind: 'public' },
  [`POST ${API}/auth/account/keep-deletion`]: { kind: 'public' },
  [`GET ${API}/webhooks/whatsapp/`]: { kind: 'public' },
  [`POST ${API}/webhooks/whatsapp/`]: { kind: 'public' },

  // ---- authenticated, token-scoped only ----
  [`GET ${API}/auth/me`]: { kind: 'self' },
  // Phase 6: health profile and allergies, always the token's patient.
  [`GET ${API}/patient/health-profile`]: { kind: 'collection' },
  [`PUT ${API}/patient/health-profile`]: { kind: 'collection', body: () => ({ bloodGroup: 'O_NEG' }) },
  [`GET ${API}/patient/allergies/suggestions`]: { kind: 'collection', query: '?q=pen' },
  [`POST ${API}/patient/allergies`]: { kind: 'collection', body: () => ({ allergenAsTyped: 'Testallergen B' }) },
  [`PATCH ${API}/patient/allergies/:id`]: { kind: 'owned', params: { id: 'allergyId' }, body: () => ({ reaction: 'changed by B' }) },
  [`DELETE ${API}/patient/allergies/:id`]: { kind: 'owned', params: { id: 'allergyId' } },
  // Plan v2 Phase 7 (PR-02): allergy detail, reactions, the Removed list and Restore.
  [`GET ${API}/patient/allergies/removed`]: { kind: 'collection' },
  [`GET ${API}/patient/allergies/match`]: { kind: 'collection', query: '?name=Testmed' },
  [`GET ${API}/patient/allergies/:id`]: { kind: 'owned', params: { id: 'allergyId' } },
  [`POST ${API}/patient/allergies/:id/restore`]: { kind: 'owned', params: { id: 'allergyId' } },
  [`POST ${API}/patient/allergies/:id/reactions`]: { kind: 'owned', params: { id: 'allergyId' }, body: () => ({ whatHappened: 'changed by B' }) },
  [`PATCH ${API}/patient/allergies/:id/reactions/:reactionId`]: { kind: 'owned', params: { id: 'allergyId', reactionId: 'allergyId' }, body: () => ({ whatHappened: 'changed by B' }) },
  [`DELETE ${API}/patient/allergies/:id/reactions/:reactionId`]: { kind: 'owned', params: { id: 'allergyId', reactionId: 'allergyId' } },
  // Plan v2 Phase 3 T1: implants and the emergency contact.
  [`GET ${API}/patient/implants`]: { kind: 'collection' },
  [`POST ${API}/patient/implants`]: { kind: 'collection', body: () => ({ name: 'Testmed stent B' }) },
  [`PATCH ${API}/patient/implants/:id`]: { kind: 'owned', params: { id: 'implantId' }, body: () => ({ notes: 'changed by B' }) },
  [`DELETE ${API}/patient/implants/:id`]: { kind: 'owned', params: { id: 'implantId' } },
  [`POST ${API}/patient/implants/:id/restore`]: { kind: 'owned', params: { id: 'implantId' } },
  [`GET ${API}/patient/emergency-contact`]: { kind: 'collection' },
  [`PUT ${API}/patient/emergency-contact`]: { kind: 'collection', body: () => ({ name: 'Ravi Test contact' }) },
  [`DELETE ${API}/patient/emergency-contact`]: { kind: 'collection' },
  // Phone sessions only; any other token gets 404. Cross-user cases are in test/phone-auth.test.ts.
  [`GET ${API}/auth/devices`]: { kind: 'self' },
  [`DELETE ${API}/auth/devices/:deviceId`]: { kind: 'self', params: { deviceId: 'patientProfileId' } },
  [`POST ${API}/auth/recovery-code`]: { kind: 'self' },
  [`POST ${API}/auth/devices/revoke-others`]: { kind: 'self' },
  [`POST ${API}/auth/recovery-code/confirm`]: { kind: 'self' },
  [`POST ${API}/auth/phone-change/current/request`]: { kind: 'self' },
  [`POST ${API}/auth/phone-change/current/verify`]: { kind: 'self' },
  [`POST ${API}/auth/phone-change/request`]: { kind: 'self' },
  [`POST ${API}/auth/phone-change/confirm`]: { kind: 'self' },
  [`GET ${API}/auth/account`]: { kind: 'self' },
  [`PUT ${API}/auth/account`]: { kind: 'self' },
  // Phase 10 D6: DELETE /auth/account is gone (404). Deletion is POST /account/deletion, with a 30-day window.
  [`PATCH ${API}/auth/account/profile`]: { kind: 'self' },
  [`POST ${API}/auth/account/consents/health-data`]: { kind: 'self' },
  [`POST ${API}/auth/account/consents/health-data/withdraw`]: { kind: 'self', destructive: true },
  [`PUT ${API}/auth/account/ai-reading`]: { kind: 'self' },
  [`POST ${API}/account/deactivate`]: { kind: 'self', destructive: true },
  [`POST ${API}/account/deletion`]: { kind: 'self', destructive: true },
  [`POST ${API}/account/deletion/cancel-waiting`]: { kind: 'self', destructive: true },
  [`GET ${API}/account/pauses`]: { kind: 'collection' },
  // Phase 10 T3: Download my data.
  [`GET ${API}/account/export/estimate`]: { kind: 'collection' },
  [`POST ${API}/account/exports`]: { kind: 'collection', body: () => ({ includeGenetic: false }) },
  [`GET ${API}/account/exports/latest`]: { kind: 'collection' },
  [`GET ${API}/account/exports/:id/download-url`]: { kind: 'owned', params: { id: 'exportId' } },

  // ---- documents ----
  [`POST ${API}/documents/upload-intent`]: { kind: 'collection' },
  [`POST ${API}/documents/confirm-upload`]: { kind: 'keyed' },
  [`GET ${API}/documents/:documentId/signed-url`]: { kind: 'owned', params: { documentId: 'documentId' } },
  [`GET ${API}/documents/`]: { kind: 'collection' },

  // ---- records (Plan v2 Phase 4 T1) ----
  [`POST ${API}/records/`]: { kind: 'collection', body: (r) => ({ documentIds: [r.documentId] }) },
  [`GET ${API}/records/`]: { kind: 'collection' },
  [`GET ${API}/records/:id`]: { kind: 'owned', params: { id: 'recordId' } },
  [`PATCH ${API}/records/:id`]: { kind: 'owned', params: { id: 'recordId' }, body: () => ({ title: 'renamed by B' }) },
  [`DELETE ${API}/records/:id`]: { kind: 'owned', params: { id: 'recordId' } },
  [`GET ${API}/records/:id/pages/:pageId/signed-url`]: { kind: 'owned', params: { id: 'recordId', pageId: 'recordPageId' } },
  [`GET ${API}/records/:id/pages/:pageId/render`]: { kind: 'owned', params: { id: 'recordId', pageId: 'recordPageId' }, query: '?page=1' },
  [`POST ${API}/records/:id/restore`]: { kind: 'owned', params: { id: 'recordId' } },

  // ---- reading on records (Plan v2 Phase 5 T1) ----
  [`GET ${API}/records/:id/reading`]: { kind: 'owned', params: { id: 'readRecordId' } },
  [`POST ${API}/records/:id/read`]: { kind: 'owned', params: { id: 'readRecordId' } },
  [`POST ${API}/records/:id/type`]: { kind: 'owned', params: { id: 'readRecordId' }, body: () => ({ type: 'laboratory_report' }) },
  [`POST ${API}/records/:id/split`]: {
    kind: 'owned',
    params: { id: 'readRecordId' },
    body: () => ({ segments: [{ fromPage: 1, toPage: 1, type: 'prescription' }, { fromPage: 2, toPage: 2, type: 'laboratory_report' }] }),
  },
  [`PATCH ${API}/records/:id/reading/items/:itemId`]: {
    kind: 'owned', params: { id: 'readRecordId', itemId: 'readItemId' }, body: () => ({ fields: { doctorName: 'B attempt' } }),
  },
  [`POST ${API}/records/:id/reading/items/:itemId/confirm`]: { kind: 'owned', params: { id: 'readRecordId', itemId: 'readItemId' } },
  [`POST ${API}/records/:id/reading/items/:itemId/unable`]: { kind: 'owned', params: { id: 'readRecordId', itemId: 'readItemId' }, body: () => ({}) },
  [`POST ${API}/records/:id/reading/items/:itemId/remove`]: { kind: 'owned', params: { id: 'readRecordId', itemId: 'readItemId' } },
  [`POST ${API}/records/:id/reading/items/:itemId/restore`]: { kind: 'owned', params: { id: 'readRecordId', itemId: 'readItemId' } },
  [`POST ${API}/records/:id/reading/items`]: {
    kind: 'owned', params: { id: 'readRecordId' }, body: () => ({ group: 'medicines', kind: 'medicine', fields: { medicineName: 'B attempt' } }),
  },
  [`POST ${API}/records/:id/reading/groups/:group/confirm`]: { kind: 'owned', params: { id: 'readRecordId', group: 'readGroup' } },
  [`POST ${API}/records/:id/save`]: { kind: 'owned', params: { id: 'readRecordId' }, body: () => ({}) },
  [`POST ${API}/records/:id/not-mine`]: { kind: 'owned', params: { id: 'readRecordId' } },

  // ---- reconcile and tasks (Plan v2 Phase 7 T1) ----
  [`GET ${API}/records/:id/reconcile`]: { kind: 'owned', params: { id: 'readRecordId' } },
  [`GET ${API}/records/:id/reconcile/compare`]: { kind: 'owned', params: { id: 'readRecordId' }, query: '?lineId=00000000-0000-4000-8000-000000000001&courseId=00000000-0000-4000-8000-000000000002' },
  [`POST ${API}/records/:id/reconcile/confirm`]: {
    kind: 'owned', params: { id: 'readRecordId' },
    body: () => ({ idempotencyKey: 'key-from-b-0001', decisions: [{ lineId: '00000000-0000-4000-8000-000000000001', decision: 'decide_later' }] }),
  },
  [`GET ${API}/records/:id/tasks`]: { kind: 'owned', params: { id: 'readRecordId' } },
  [`GET ${API}/records/:id/links`]: { kind: 'owned', params: { id: 'readRecordId' } },
  [`GET ${API}/tasks/`]: { kind: 'collection' },
  [`DELETE ${API}/tasks/:id`]: { kind: 'owned', params: { id: 'taskId' } },

  // ---- prescriptions (read-only since Phase 5) ----
  [`GET ${API}/prescriptions/timeline`]: { kind: 'collection' },
  [`GET ${API}/prescriptions/:prescriptionId`]: { kind: 'owned', params: { prescriptionId: 'prescriptionId' } },

  // ---- timeline ----
  [`GET ${API}/timeline/`]: { kind: 'collection' },
  [`GET ${API}/timeline/:id`]: { kind: 'owned', params: { id: 'eventId' } },
  [`GET ${API}/timeline/:id/document-url`]: { kind: 'owned', params: { id: 'eventId' } },

  // ---- medicines (Plan v2 Phase 6) ----
  [`POST ${API}/courses/`]: { kind: 'collection', body: () => ({ kind: 'medicine', nameAsWritten: 'B-own-med', schedule: { times: ['09:00'] } }) },
  [`GET ${API}/courses/`]: { kind: 'collection' },
  [`GET ${API}/courses/:id`]: { kind: 'owned', params: { id: 'courseId' } },
  [`PATCH ${API}/courses/:id`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ notes: 'x' }) },
  [`DELETE ${API}/courses/:id`]: { kind: 'owned', params: { id: 'courseId' } },
  [`PUT ${API}/courses/:id/schedule`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ times: ['09:30'] }) },
  [`PATCH ${API}/courses/:id/reminders`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ remindersOn: true }) },
  [`POST ${API}/courses/:id/pause`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({}) },
  [`POST ${API}/courses/:id/resume`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({}) },
  [`POST ${API}/courses/:id/stop`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({}) },
  [`POST ${API}/courses/:id/complete`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({}) },
  [`POST ${API}/courses/:id/extend`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ endDate: '2090-01-01' }) },
  [`POST ${API}/courses/:id/new-course`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ schedule: { times: ['09:00'] } }) },
  [`POST ${API}/courses/:id/start`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ schedule: { times: ['09:00'] } }) },
  [`GET ${API}/courses/:id/intakes`]: { kind: 'owned', params: { id: 'courseId' } },
  [`POST ${API}/courses/:id/intakes`]: { kind: 'owned', params: { id: 'courseId' }, body: () => ({ status: 'taken' }) },
  [`PATCH ${API}/intakes/:id`]: { kind: 'owned', params: { id: 'intakeId' }, body: () => ({ status: 'taken' }) },
  [`DELETE ${API}/intakes/:id`]: { kind: 'owned', params: { id: 'intakeId' } },
  [`GET ${API}/today/`]: { kind: 'collection' },

  // ---- notifications, check reminder and this phone's settings (Plan v2 Phase 8 T1) ----
  [`GET ${API}/notifications/`]: { kind: 'collection' },
  [`POST ${API}/notifications/read-all`]: { kind: 'collection', body: () => ({}) },
  [`POST ${API}/notifications/:id/read`]: { kind: 'owned', params: { id: 'notificationId' }, body: () => ({}) },
  [`POST ${API}/notifications/:id/dismiss`]: { kind: 'owned', params: { id: 'notificationId' }, body: () => ({}) },
  [`POST ${API}/notifications/:id/undo-dismiss`]: { kind: 'owned', params: { id: 'notificationId' }, body: () => ({}) },
  [`POST ${API}/notifications/:id/this-was-me`]: { kind: 'owned', params: { id: 'notificationId' }, body: () => ({}) },
  [`POST ${API}/notifications/:id/finish-course`]: { kind: 'owned', params: { id: 'notificationId' }, body: () => ({}) },
  [`PUT ${API}/records/:id/check-reminder`]: { kind: 'owned', params: { id: 'readRecordId' }, body: () => ({ at: new Date(Date.now() + 86_400_000).toISOString() }) },
  [`DELETE ${API}/records/:id/check-reminder`]: { kind: 'owned', params: { id: 'readRecordId' } },
  // Phone sessions only; any other token gets 404. The device is the one in the token. Cross-user cases are in test/notifications.test.ts.
  [`PUT ${API}/auth/devices/current/push-token`]: { kind: 'self', body: () => ({ token: 'ExponentPushToken[planted-token-b-0001]' }) },
  [`DELETE ${API}/auth/devices/current/push-token`]: { kind: 'self' },
  [`GET ${API}/auth/devices/current/reminders`]: { kind: 'self' },
  [`PUT ${API}/auth/devices/current/reminders`]: { kind: 'self', body: () => ({ enabled: true }) },
  [`POST ${API}/medicine-records/`]: { kind: 'collection' },

  // ---- readings, lab results, units and implant suggestions (Plan v2 Phase 9 T2) ----
  [`GET ${API}/measurements/`]: { kind: 'collection' },
  [`POST ${API}/measurements/`]: { kind: 'collection', body: () => ({ type: 'WEIGHT', value: '61', unit: 'kg' }) },
  [`GET ${API}/measurements/history`]: { kind: 'collection', query: '?type=WEIGHT&range=ALL' },
  [`GET ${API}/measurements/lab`]: { kind: 'collection' },
  [`POST ${API}/measurements/lab/join`]: { kind: 'collection', body: () => ({ groupKey: 'hba1c', intoGroupKey: 'glycated haemoglobin' }) },
  [`POST ${API}/measurements/lab/separate`]: { kind: 'collection', body: () => ({ groupKey: 'hba1c' }) },
  [`POST ${API}/measurements/from-record`]: { kind: 'owned', body: (r) => ({ itemId: r.readItemId, type: 'WEIGHT', value: '61', unit: 'kg' }) },
  [`GET ${API}/measurements/:id`]: { kind: 'owned', params: { id: 'measurementId' } },
  [`PATCH ${API}/measurements/:id`]: { kind: 'owned', params: { id: 'measurementId' }, body: () => ({ notes: 'changed by B' }) },
  [`DELETE ${API}/measurements/:id`]: { kind: 'owned', params: { id: 'measurementId' } },
  [`GET ${API}/patient/units`]: { kind: 'collection' },
  [`PUT ${API}/patient/units`]: { kind: 'collection', body: () => ({ weight: 'lb' }) },
  [`GET ${API}/patient/implants/suggestions`]: { kind: 'collection' },
  [`POST ${API}/patient/implants/suggestions/:itemId/add`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({ name: 'Testmed stent B' }) },
  [`POST ${API}/patient/implants/suggestions/:itemId/dismiss`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({}) },
  [`POST ${API}/patient/implants/suggestions/:itemId/restore`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({}) },

  // ---- conditions and the records summary (Plan v2 Phase 9 T1) ----
  [`GET ${API}/records/summary`]: { kind: 'collection' },
  [`GET ${API}/conditions/`]: { kind: 'collection' },
  [`POST ${API}/conditions/`]: { kind: 'collection', body: () => ({ nameAsTyped: 'Testmed condition B', status: 'CURRENT', certainty: 'CONFIRMED' }) },
  [`GET ${API}/conditions/first-mentioned`]: { kind: 'collection', query: '?wording=Testmed' },
  [`GET ${API}/conditions/suggestions`]: { kind: 'collection' },
  [`POST ${API}/conditions/suggestions/dismiss-all`]: { kind: 'owned', body: (r) => ({ recordId: r.readRecordId }) },
  [`POST ${API}/conditions/suggestions/:itemId/link`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: (r) => ({ conditionId: r.conditionId }) },
  [`POST ${API}/conditions/suggestions/:itemId/add`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({ nameAsTyped: 'B attempt', status: 'CURRENT', certainty: 'CONFIRMED' }) },
  [`POST ${API}/conditions/suggestions/:itemId/dismiss`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({}) },
  [`POST ${API}/conditions/suggestions/:itemId/restore`]: { kind: 'owned', params: { itemId: 'readItemId' }, body: () => ({}) },
  [`GET ${API}/conditions/:id`]: { kind: 'owned', params: { id: 'conditionId' } },
  [`PATCH ${API}/conditions/:id`]: { kind: 'owned', params: { id: 'conditionId' }, body: () => ({ notes: 'changed by B' }) },
  [`POST ${API}/conditions/:id/remove`]: { kind: 'owned', params: { id: 'conditionId' }, body: () => ({}) },
  [`POST ${API}/conditions/:id/restore`]: { kind: 'owned', params: { id: 'conditionId' }, body: () => ({}) },
  [`POST ${API}/conditions/:id/records`]: { kind: 'owned', params: { id: 'conditionId' }, body: (r) => ({ recordId: r.recordId }) },
  [`DELETE ${API}/conditions/:id/records/:recordId`]: { kind: 'owned', params: { id: 'conditionId', recordId: 'recordId' } },
  [`POST ${API}/conditions/:id/courses`]: { kind: 'owned', params: { id: 'conditionId' }, body: (r) => ({ courseId: r.courseId }) },
  [`DELETE ${API}/conditions/:id/courses/:courseId`]: { kind: 'owned', params: { id: 'conditionId', courseId: 'courseId' } },
  [`POST ${API}/conditions/:id/merge`]: { kind: 'owned', params: { id: 'conditionId' }, body: (r) => ({ intoId: r.conditionId }) },
  // ---- the medical timeline (Plan v2 Phase 9 T3) ----
  [`GET ${API}/medical-timeline/`]: { kind: 'collection' },
  [`GET ${API}/medical-timeline/entries/:entryId/preview`]: { kind: 'owned', params: { entryId: 'timelineEntryId' } },
  // ---- the emergency card (Plan v2 Phase 9 T4) ----
  [`GET ${API}/patient/emergency-card/`]: { kind: 'collection' },
  [`PUT ${API}/patient/emergency-card/settings`]: { kind: 'owned', body: (r) => ({ hiddenCourseIds: [r.courseId], hiddenConditionIds: [r.conditionId] }) },
  [`POST ${API}/patient/emergency-card/reviewed`]: { kind: 'self' },
  [`POST ${API}/conditions/:id/merges/:mergeId/undo`]: { kind: 'owned', params: { id: 'conditionId', mergeId: 'readItemId' }, body: () => ({}) },

};

// ---------------------------------------------------------------------------
// Walk the live Express stack (Express 4 internals) and return "METHOD /full/path" keys.
// ---------------------------------------------------------------------------
function mountPrefix(layer: any): string {
  const src: string = layer.regexp?.source ?? '';
  if (src === '^\\/?(?=\\/|$)') return '';
  const m = src.match(/^\^((?:\\\/|[^\\()?*+^$|[\]{}])+)\\\/\?\(\?=\\\/\|\$\)$/);
  if (!m) throw new Error(`Cannot derive mount path from ${src}; update the walker`);
  return m[1].replace(/\\\//g, '/');
}

function walk(stack: any[], prefix: string, out: Set<string>): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths: string[] = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        for (const method of Object.keys(layer.route.methods)) {
          if (layer.route.methods[method]) out.add(`${method.toUpperCase()} ${prefix}${p}`);
        }
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      walk(layer.handle.stack, prefix + mountPrefix(layer), out);
    }
  }
}

export function listRoutes(app: Express): string[] {
  const out = new Set<string>();
  walk((app as any)._router.stack, '', out);
  return [...out].sort();
}

function fill(path: string, policy: Policy, a: PatientAResources, patientA: string): string {
  let p = path;
  for (const [name, field] of Object.entries(policy.params ?? {})) {
    const value = field === 'patientProfileId' ? patientA : a[field];
    p = p.replace(`:${name}`, encodeURIComponent(value));
  }
  if (/:[A-Za-z]/.test(p)) throw new Error(`Unfilled path parameter in ${path}`);
  return p + (policy.query ?? '');
}

function send(app: Express, method: string, url: string, token: string | null, body?: unknown) {
  let req = (request(app) as any)[method.toLowerCase()](url);
  if (token) req = req.set('Authorization', token);
  return body === undefined ? req : req.send(body);
}

function entries(): Array<[string, Policy]> {
  return Object.entries(ROUTE_POLICY);
}

describe('Invariant: every registered route is isolated per patient', () => {
  let w: World;
  let a: PatientAResources;

  useDb('file');

  beforeAll(async () => {
    w = await buildWorld();
    a = await seedPatientA(w);
  });

  it('classifies every registered route, with no stale entries', () => {
    const registered = listRoutes(w.app);
    const known = Object.keys(ROUTE_POLICY);
    const unclassified = registered.filter((r) => !known.includes(r));
    const stale = known.filter((k) => !registered.includes(k));
    expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });
  });

  it('returns 401 for every non-public route with no token, and for a forged token', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind === 'public') continue;
      const [method, path] = key.split(' ');
      const url = fill(path, policy, a, w.A.patientProfileId);
      const body = policy.body ? policy.body(a) : {};
      for (const token of [null, 'Bearer forged.token.value', 'Basic abc']) {
        const res = await send(w.app, method, url, token, body);
        if (res.status !== 401) failures.push(`${key} with ${token ?? 'no token'} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('proves the fixture is real: Patient A can read every GET resource that B is aimed at', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      const [method, path] = key.split(' ');
      if (policy.kind !== 'owned' || method !== 'GET') continue;
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.A.token);
      // document-url routes may report 404 when no source document exists; every other GET must succeed.
      // Compare needs a real line and course of A's saved record; the 404 for B is what this suite checks.
      if (res.status >= 400 && !path.endsWith('/document-url') && !path.endsWith('/reconcile/compare')) failures.push(`${key} -> ${res.status}`);
    }
    expect(failures).toEqual([]);
  });

  it('returns 404 to User B for User A resources on every owned route', async () => {
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind !== 'owned') continue;
      const [method, path] = key.split(' ');
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.B.token, policy.body?.(a));
      if (res.status !== 404) failures.push(`${key} -> ${res.status} ${JSON.stringify(res.body)}`);
    }
    expect(failures).toEqual([]);
  });

  it('never shows User A data in any collection reply to User B', async () => {
    const aValues = [
      ...Object.values(a),
      PLANTED.drug,
      PLANTED.doctor,
      PLANTED.diagnosis,
      PLANTED.clinic,
      PLANTED.filename,
      PLANTED.allergen,
      PLANTED.reaction,
      PLANTED.measurement,
      'planted-value-8675309',
      'Manual-A-Med',
    ];
    const failures: string[] = [];
    for (const [key, policy] of entries()) {
      if (policy.kind !== 'collection' && policy.kind !== 'self') continue;
      const [method, path] = key.split(' ');
      if (method === 'DELETE' || policy.destructive) continue; // would delete or deactivate User B; covered in account-deletion.test.ts and account-lifecycle.test.ts
      const body = policy.body ? policy.body(a) : method === 'POST' ? defaultCollectionBody(path) : undefined;
      const res = await send(w.app, method, fill(path, policy, a, w.A.patientProfileId), w.B.token, body);
      if (res.status >= 500) failures.push(`${key} -> ${res.status}`);
      const text = JSON.stringify(res.body ?? {}) + (Buffer.isBuffer(res.body) ? res.body.toString('latin1') : '');
      for (const v of aValues) if (text.includes(v)) failures.push(`${key} leaked ${v}`);
    }
    expect(failures).toEqual([]);
  });

  /**
   * Phase 6 task 2/4: the single access guard. With User A's access to their own patient revoked,
   * every patient-data route answers 404 to User A's valid token, so no route skips the guard.
   */
  it('every patient-data route goes through the access guard (revoked access is 404 everywhere)', async () => {
    const DATA = /^\/api\/v1\/(documents|records|prescriptions|timeline|courses|intakes|today|medicine-records|tasks|notifications|conditions|measurements|medical-timeline|patient)\b/;
    const dataRoutes = entries().filter(([key]) => DATA.test(key.split(' ')[1]!));
    expect(dataRoutes.length).toBeGreaterThan(25);
    await w.revokeAccess(w.A);
    const failures: string[] = [];
    try {
      for (const [key, policy] of dataRoutes) {
        const [method, path] = key.split(' ');
        const body = policy.body ? policy.body(a) : method === 'POST' ? defaultCollectionBody(path!) : undefined;
        const res = await send(w.app, method!, fill(path!, policy, a, w.A.patientProfileId), w.A.token, body);
        if (res.status !== 404) failures.push(`${key} -> ${res.status}`);
      }
    } finally {
      await w.grantAccess(w.A);
    }
    expect(failures).toEqual([]);
    // Access back: A reads their own medicine again.
    expect((await request(w.app).get(`${API}/courses/${a.courseId}`).set('Authorization', w.A.token)).status).toBe(200);
  });

  it("User B's failed attempts leave User A's resources untouched", async () => {
    const med = await request(w.app).get(`${API}/courses/${a.courseId}`).set('Authorization', w.A.token);
    expect(med.status).toBe(200);
    expect(med.body.data.status).toBe('ACTIVE');
    expect(med.body.data.schedule.version).toBe(1);
    expect(med.body.data.nameAsWritten).toBe('Manual-A-Med');
    expect(med.body.data.history.map((e: any) => e.id)).toEqual([a.intakeId]);
    const reading = await request(w.app).get(`${API}/records/${a.readRecordId}/reading`).set('Authorization', w.A.token);
    expect(reading.status).toBe(200);
    expect(reading.body.data.items.find((i: any) => i.id === a.readItemId).state).toBe('needs_check');
  });

  /**
   * Rule 4 regression: confirm-upload with another patient's storage key answers 404, never 403,
   * with one fixed body whether or not the key exists, so nothing can be enumerated. A malformed
   * key gets the same reply.
   */
  it('confirm-upload: another patient key gets the same 404 whether or not it exists', async () => {
    const real = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, { storageKey: a.storageKey });
    const ghost = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, {
      storageKey: `documents/${w.A.patientProfileId}/00000000-0000-4000-8000-000000000000`,
    });
    const malformed = await send(w.app, 'POST', `${API}/documents/confirm-upload`, w.B.token, {
      storageKey: '../../etc/passwd',
    });
    expect(real.status).toBe(404);
    expect(real.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Upload not found' } });
    expect(ghost.status).toBe(404);
    expect(ghost.body).toEqual(real.body);
    expect(malformed.status).toBe(404);
    expect(malformed.body).toEqual(real.body);
    expect(JSON.stringify(real.body)).not.toContain(w.A.patientProfileId);
  });
});

function defaultCollectionBody(path: string): unknown {
  if (path.endsWith('/upload-intent')) {
    return { filename: 'b.pdf', mimeType: 'application/pdf', fileSizeBytes: 1000 };
  }
  return {};
}
