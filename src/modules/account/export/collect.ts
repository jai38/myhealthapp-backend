import type { PrismaClient } from '@prisma/client';
import { runAsPatient, runAsSystem } from '../../persistence/patient-context.js';
import { DEFAULT_EXPORT_TIME_ZONE, isValidTimeZone } from './local-time.js';

/**
 * Plan v2 Phase 10 D8: everything stored about one person, gathered for the export.
 *
 * - Patient rows are read inside the patient's own row-level-security scope; account rows (user, consents, devices)
 *   are keyed to the user id.
 * - Genetic and restricted records are left out completely, every row that points at them included, unless the
 *   person turned them on (PR-01 §5.1, D33).
 * - Rule 10: a reading item the person has not checked is never presented as a fact. It is kept only under
 *   `notChecked` on its record, and the PDF and CSVs never read that key.
 * - Rule 15: only dose entries the person recorded are here. Nothing is worked out from the schedule.
 * - Secrets and internal hashes (recovery code, install id, push tokens, password) are never read.
 */

/** Item states that mean the person looked at the item and kept it. */
const CHECKED_STATES = new Set(['confirmed', 'edited', 'added_by_you']);
/** Item states that are still only what the reading saw. Removed and not-on-document items are not data. */
const UNCHECKED_STATES = new Set(['needs_check', 'unable_to_verify']);

export interface ExportFile {
  documentId: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  folder: string;
  name: string;
}

/** One field of a reading item, with where each value came from (G6). */
export interface ExportFieldDetail {
  asWritten: string | null;
  /** The value the AI read (a draft until checked). Null when nothing was read. */
  readByAi: string | null;
  /** The value you typed or corrected. Null when you left the reading as it was. */
  yourValue: string | null;
  source: string;
  unclear: boolean;
  history: unknown;
}

export interface ExportItem {
  kind: string;
  group: string;
  state: string;
  fields: Record<string, string | null>;
  /** G6: per field, what was read, what you kept and the earlier values. */
  detail: Record<string, ExportFieldDetail>;
}

export interface ExportRecord {
  id: string;
  title: string | null;
  documentType: string | null;
  documentDate: string | null;
  savedAt: string | null;
  createdAt: string;
  deletedAt: string | null;
  verificationStatus: string;
  restricted: boolean;
  /** The "finish checking" reminder, when one was set. */
  checkReminderAt: string | null;
  /** The record this one is an updated copy of, and the record it was split from (ids in this file). */
  previousVersionId: string | null;
  splitFromRecordId: string | null;
  checked: ExportItem[];
  notChecked?: { label: string; items: ExportItem[] };
  /** Paths of the original files of this record. A record made by a split names the file it was cut from (see `pages`). */
  files: string[];
  /** G3: each page, with the page range of the file when the record was cut from a larger PDF. */
  pages: Array<{ position: number; file: string | null; originalFileName?: string; splitCopy: boolean; pdfPageFrom: number | null; pdfPageTo: number | null }>;
  /** G6: the AI reading this record's items came from. Null when the record was never read. */
  reading: { provider: string | null; status: string; readAt: string | null; requestedType: string | null; suggestedType: string | null; extractedType: string | null } | null;
  /** Earlier readings made out of date by a change of type. */
  earlierReadings: Array<{ provider: string | null; readAt: string | null; supersededAt: string | null }>;
}

export interface ExportData {
  generatedAt: Date;
  includeGenetic: boolean;
  excludedRestrictedCount: number;
  account: Record<string, unknown>;
  consents: unknown[];
  devices: unknown[];
  healthProfile: Record<string, unknown> | null;
  healthProfileChanges: unknown[];
  allergies: Array<Record<string, unknown>>;
  implants: Array<Record<string, unknown>>;
  emergencyContact: Record<string, unknown> | null;
  emergencyCardSettings: Record<string, unknown> | null;
  records: ExportRecord[];
  courses: Array<Record<string, unknown>>;
  scheduleVersions: unknown[];
  courseEvents: unknown[];
  courseDetailHistory: unknown[];
  doses: Array<Record<string, unknown>>;
  measurements: Array<Record<string, unknown>>;
  labTestLinks: unknown[];
  conditions: Array<Record<string, unknown>>;
  conditionLinks: unknown[];
  conditionHistory: unknown[];
  conditionMerges: unknown[];
  /** The words your documents used for a condition, and the suggestions from documents you dismissed. */
  conditionWordings: unknown[];
  dismissedSuggestions: unknown[];
  /** Entries of the first version of the timeline, still stored. */
  timelineEvents: unknown[];
  notifications: unknown[];
  /** Who can manage this profile: names, roles, levels, dates and the dated consent events. No health data. */
  access: {
    managers: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
    /** Profiles this person manages (name, role, level, status, dates; no health data of the other person). */
    managing: Array<Record<string, unknown>>;
    /** Requests this person sent to a number, masked. */
    invitesSent: Array<Record<string, unknown>>;
    /** Numbers this profile blocked, masked. */
    blockedNumbers: Array<Record<string, unknown>>;
    /** Handovers of this profile to the person it is about, numbers masked. */
    handovers: Array<Record<string, unknown>>;
  };
  accountPauses: unknown[];
  files: ExportFile[];
  /** The time zone the local times are shown in: the one of the person's medicine schedules, else India time. */
  timeZone: string;
  /** True when this is a managed profile (a child) exported by a guardian: the file does not include the guardian's own account. */
  isDependentProfile: boolean;
  prescriptions: Array<Record<string, unknown>>;
  /** Tests and follow-ups added to the plan from a record. */
  planTasks: Array<Record<string, unknown>>;
  /** What was decided for each line of a saved record. */
  reconcile: Array<Record<string, unknown>>;
  /** Who Ayoreni shared data with, and when (AI readings). */
  processing: { processors: Array<Record<string, unknown>>; aiReadings: Array<Record<string, unknown>> };
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
const day = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

function shortId(id: string): string {
  return id.replace(/-/g, '').slice(0, 8);
}

/** A file name with no record title or original filename in it: only dates, the type and ids (rule 8 in logs too). */
function folderFor(r: { id: string; documentType: string | null; documentDate: Date | null; createdAt: Date }): string {
  const date = day(r.documentDate) ?? day(r.createdAt)!;
  const type = (r.documentType ?? 'document').replace(/[^a-z_]/g, '');
  return `${date}_${type}_${shortId(r.id)}`;
}

function extOf(mime: string): string {
  return mime === 'application/pdf' ? 'pdf' : mime === 'image/png' ? 'png' : 'jpg';
}

/** Drops a row's keys that only say which patient it belongs to. */
function strip<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const { patientProfileId: _p, ...rest } = row as Record<string, unknown>;
  return rest;
}

export async function collectExport(prisma: PrismaClient, input: { userId: string; patientProfileId: string; includeGenetic: boolean; now: Date }): Promise<ExportData> {
  const { patientProfileId: pid, includeGenetic } = input;

  // Phase 12: the account rows (login, consents, phones) are the ones of the profile's OWN login, not the requester's. A
  // guardian exporting a dependent gets none of the guardian's account data; a dependent has no login, so none at all.
  const account = await runAsSystem(async () => {
    const owner = await prisma.patientProfile.findUnique({ where: { id: pid }, select: { userId: true } });
    const userId = owner?.userId ?? null;
    if (!userId) return { user: null, ownerUserId: null as string | null, consents: [] as unknown[], devices: [] as unknown[] };
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        phoneE164: true,
        phoneVerifiedAt: true,
        accountState: true,
        deactivatedAt: true,
        deletionRequestedAt: true,
        purgeAfter: true,
        supportReference: true,
        createdAt: true,
        recoveryCodeCreatedAt: true,
        recoveryCodeConfirmedAt: true,
      },
    });
    const consents = await prisma.consentRecord.findMany({ where: { userId }, orderBy: { acceptedAt: 'asc' }, select: { kind: true, version: true, action: true, acceptedAt: true, textSha256: true, language: true } });
    const devices = await prisma.device.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { name: true, platform: true, model: true, createdAt: true, lastSeenAt: true, revokedAt: true } });
    return { user, ownerUserId: userId as string | null, consents, devices };
  });

  // Who can manage this profile (grants on it, with the managers' names and the dated consent events). Read as system,
  // because a grantee's name is on their own profile. Names, roles, levels and dates only: no health data, no numbers.
  const access = await runAsSystem(async () => {
    const ownerUserId = account.ownerUserId;
    const grants = await prisma.profileGrant.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' } });
    const names = new Map<string, string | null>();
    for (const g of grants) {
      if (!names.has(g.granteeUserId)) names.set(g.granteeUserId, (await prisma.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { fullName: true } }))?.fullName ?? null);
    }
    const events = await prisma.profileGrantEvent.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' } });
    const grantee = new Map(grants.map((g) => [g.id, g.granteeUserId]));
    // "you" is this profile's own login; a guardian's own account is never named here.
    const actorOf = (e: { grantId: string; actorUserId: string | null }) =>
      !e.actorUserId ? null : e.actorUserId === ownerUserId ? 'you' : e.actorUserId === grantee.get(e.grantId) ? 'the manager' : 'someone else';

    // Profiles this login manages, and the requests it sent. Only for a profile with its own login.
    const managedGrants = ownerUserId ? await prisma.profileGrant.findMany({ where: { granteeUserId: ownerUserId }, orderBy: { createdAt: 'asc' }, include: { patientProfile: { select: { fullName: true, kind: true } } } }) : [];
    const invites = ownerUserId ? await prisma.profileInvite.findMany({ where: { inviterUserId: ownerUserId }, orderBy: { createdAt: 'asc' } }) : [];
    const blocked = await prisma.profileBlockedNumber.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' }, select: { phoneMasked: true, createdAt: true } });
    const claims = await prisma.profileClaim.findMany({
      where: { patientProfileId: pid },
      orderBy: { createdAt: 'asc' },
      select: { phoneMasked: true, status: true, endReason: true, createdAt: true, expiresAt: true, claimedAt: true },
    });
    return {
      handovers: claims.map((h) => ({ number: h.phoneMasked, status: h.status, endReason: h.endReason, startedAt: iso(h.createdAt), expiresAt: iso(h.expiresAt), claimedAt: iso(h.claimedAt) })),
      managers: grants.map((g) => ({
        grantId: g.id,
        name: names.get(g.granteeUserId) ?? null,
        role: g.role,
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
        status: g.status,
        endReason: g.endReason,
        requestedAt: iso(g.requestedAt),
        consentedAt: iso(g.consentedAt),
        consentMethod: g.consentMethod,
        consentNoticeVersion: g.consentNoticeVersion,
        revokedAt: iso(g.revokedAt),
      })),
      events: events.map((e) => ({ grantId: e.grantId, event: e.event, accessLevel: e.accessLevel, noticeVersion: e.noticeVersion, by: actorOf(e), at: iso(e.createdAt) })),
      managing: managedGrants.map((g) => ({
        grantId: g.id,
        profileName: g.patientProfile.fullName,
        profileKind: g.patientProfile.kind,
        // The label this person chose for the profile, kept on their side.
        yourLabel: g.requesterDisplayName,
        yourRelationship: g.requesterRelationship,
        role: g.role,
        accessLevel: g.accessLevel,
        alertLevel: g.alertLevel,
        status: g.status,
        endReason: g.endReason,
        requestedAt: iso(g.requestedAt),
        consentedAt: iso(g.consentedAt),
        revokedAt: iso(g.revokedAt),
      })),
      invitesSent: invites.map((i) => ({ kind: i.kind, number: i.phoneMasked, accessLevel: i.accessLevel, status: i.status, yourLabel: i.requesterDisplayName, sentAt: iso(i.createdAt), expiresAt: iso(i.expiresAt) })),
      blockedNumbers: blocked.map((b) => ({ number: b.phoneMasked, blockedAt: iso(b.createdAt) })),
    };
  });

  return runAsPatient(pid, async () => {
    const where = { patientProfileId: pid };
    const [profile, healthProfile, healthProfileChanges, allergies, reactions, implants, emergencyContact, cardSettings] = await Promise.all([
      prisma.patientProfile.findUnique({ where: { id: pid } }),
      prisma.healthProfile.findUnique({ where }),
      prisma.healthProfileChange.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.allergy.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.allergyReaction.findMany({ where }),
      prisma.implant.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.emergencyContact.findUnique({ where }),
      prisma.emergencyCardSettings.findUnique({ where }),
    ]);

    const allRecords = await prisma.healthRecord.findMany({ where, orderBy: { createdAt: 'asc' } });
    const restricted = new Set(allRecords.filter((r) => r.isRestricted).map((r) => r.id));
    const keepRecord = (id: string | null | undefined) => !id || includeGenetic || !restricted.has(id);
    const records = allRecords.filter((r) => keepRecord(r.id));

    const [pages, readings, items, fields] = await Promise.all([
      prisma.healthRecordPage.findMany({ where, orderBy: [{ recordId: 'asc' }, { position: 'asc' }], include: { document: true } }),
      prisma.recordReading.findMany({ where, orderBy: { createdAt: 'desc' } }),
      prisma.recordReadingItem.findMany({ where, orderBy: [{ groupKey: 'asc' }, { position: 'asc' }] }),
      prisma.recordReadingField.findMany({ where, orderBy: [{ key: 'asc' }, { position: 'asc' }] }),
    ]);

    // The current reading of each record: the newest one not superseded.
    const currentReading = new Map<string, string>();
    for (const r of readings) if (!r.supersededAt && !currentReading.has(r.recordId)) currentReading.set(r.recordId, r.id);
    const fieldsByItem = new Map<string, Record<string, string | null>>();
    const detailByItem = new Map<string, Record<string, ExportFieldDetail>>();
    for (const f of fields) {
      const m = fieldsByItem.get(f.itemId) ?? {};
      // What the person kept: their own value when they edited it, otherwise what was read and then confirmed.
      m[f.key] = f.source === 'unable' || f.source === 'not_on_document' ? null : (f.userValue ?? f.readValue);
      fieldsByItem.set(f.itemId, m);
      const d = detailByItem.get(f.itemId) ?? {};
      d[f.key] = { asWritten: f.asWritten, readByAi: f.readValue, yourValue: f.userValue, source: f.source, unclear: f.unclear, history: f.history };
      detailByItem.set(f.itemId, d);
    }

    // T1-07: without genetic reports, a PDF that a restricted record was cut from is left out whole: the file holds those pages.
    const restrictedDocs = new Set(pages.filter((p) => restricted.has(p.recordId)).map((p) => p.documentId));
    const keepDoc = (id: string) => includeGenetic || !restrictedDocs.has(id);

    const files: ExportFile[] = [];
    // G3: a document is stored once. A record cut from a larger PDF (a split) names that file and its page range instead of
    // getting a second copy. The first exported record that holds the document owns the file.
    const placed = new Map<string, string>();
    const exportRecords: ExportRecord[] = records.map((r) => {
      const folder = folderFor(r);
      const recPages = pages.filter((p) => p.recordId === r.id);
      const names: string[] = [];
      const pageViews: ExportRecord['pages'] = [];
      let n = 0;
      for (const p of recPages) {
        if (!keepDoc(p.documentId)) {
          pageViews.push({ position: p.position, file: null, splitCopy: p.isSplitCopy, pdfPageFrom: p.pdfPageFrom, pdfPageTo: p.pdfPageTo });
          continue;
        }
        let path = placed.get(p.documentId);
        if (!path) {
          n += 1;
          const name = `page-${String(n).padStart(2, '0')}.${extOf(p.document.mimeType)}`;
          files.push({ documentId: p.documentId, storageKey: p.document.storageKey, mimeType: p.document.mimeType, sizeBytes: p.document.fileSizeBytes, folder, name });
          path = `files/${folder}/${name}`;
          placed.set(p.documentId, path);
        }
        if (!names.includes(path)) names.push(path);
        pageViews.push({ position: p.position, file: path, originalFileName: p.document.originalFilename, splitCopy: p.isSplitCopy, pdfPageFrom: p.pdfPageFrom, pdfPageTo: p.pdfPageTo });
      }
      const readingId = currentReading.get(r.id);
      const recItems = readingId ? items.filter((it) => it.readingId === readingId) : [];
      const view = (it: (typeof recItems)[number]): ExportItem => ({ kind: it.kind, group: it.groupKey, state: it.state, fields: fieldsByItem.get(it.id) ?? {}, detail: detailByItem.get(it.id) ?? {} });
      const recReadings = readings.filter((x) => x.recordId === r.id);
      const cur = recReadings.find((x) => x.id === readingId);
      const checked = recItems.filter((it) => CHECKED_STATES.has(it.state)).map(view);
      const unchecked = recItems.filter((it) => UNCHECKED_STATES.has(it.state)).map(view);
      return {
        id: r.id,
        title: r.title,
        documentType: r.documentType,
        documentDate: day(r.documentDate),
        savedAt: iso(r.savedAt),
        createdAt: r.createdAt.toISOString(),
        deletedAt: iso(r.deletedAt),
        verificationStatus: r.verificationStatus,
        restricted: r.isRestricted,
        checkReminderAt: iso(r.checkReminderAt),
        previousVersionId: keepRecord(r.previousVersionId) ? r.previousVersionId : null,
        splitFromRecordId: keepRecord(r.splitFromRecordId) ? r.splitFromRecordId : null,
        checked,
        ...(unchecked.length ? { notChecked: { label: 'Read from your document. Not checked by you', items: unchecked } } : {}),
        files: names,
        pages: pageViews,
        reading: cur ? { provider: cur.providerName, status: cur.status, readAt: iso(cur.completedAt), requestedType: cur.requestedType, suggestedType: cur.suggestedType, extractedType: cur.extractedType } : null,
        earlierReadings: recReadings.filter((x) => x.supersededAt).map((x) => ({ provider: x.providerName, readAt: iso(x.completedAt), supersededAt: iso(x.supersededAt) })),
      };
    });

    const [courses, scheduleVersions, courseEvents, courseDetailHistory, doses] = await Promise.all([
      prisma.course.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.scheduleVersion.findMany({ where, orderBy: [{ courseId: 'asc' }, { version: 'asc' }] }),
      prisma.courseEvent.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.courseDetailHistory.findMany({ where, orderBy: { replacedAt: 'asc' } }),
      // Rule 15: recorded entries only.
      prisma.intakeEntry.findMany({ where, orderBy: { occurredAt: 'asc' } }),
    ]);

    const [measurements, labTestLinks, conditions, recLinks, courseLinks, conditionHistory, conditionMerges, notifications, pauses] = await Promise.all([
      prisma.measurement.findMany({ where, orderBy: { takenAt: 'asc' } }),
      prisma.labTestLink.findMany({ where }),
      prisma.condition.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.conditionRecordLink.findMany({ where }),
      prisma.conditionCourseLink.findMany({ where }),
      prisma.conditionHistory.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.conditionMerge.findMany({ where }),
      prisma.notification.findMany({ where, orderBy: { createdAt: 'asc' }, select: { type: true, groupKind: true, createdAt: true, readAt: true, doneAt: true, doneReason: true, dismissedAt: true, recordId: true, courseId: true } }),
      prisma.accountPause.findMany({ where, orderBy: { startedAt: 'asc' }, select: { startedAt: true, endedAt: true } }),
    ]);

    const [prescriptions, rxItems, tasks, decisions] = await Promise.all([
      prisma.prescription.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.prescriptionItem.findMany({ where: { prescription: { patientProfileId: pid } }, orderBy: { createdAt: 'asc' } }),
      prisma.recordTask.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.reconcileDecision.findMany({ where, orderBy: { decidedAt: 'asc' } }),
    ]);
    // A prescription read from a genetic record's document stays out with it (keepDoc).
    const [wordings, dismissals, timelineEvents] = await Promise.all([
      prisma.conditionWording.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.conditionSuggestionDismissal.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.timelineEvent.findMany({ where, orderBy: { createdAt: 'asc' } }),
    ]);

    // G10: who data went to. AWS always; the AI provider with the dates of each reading; the phone-number checker (Meta) and
    // the phone notification service are named as services, because their per-message dates are not kept.
    const aiReadings = readings
      .filter((x) => keepRecord(x.recordId) && x.providerName)
      .map((x) => ({ recordId: x.recordId, provider: x.providerName, readAt: iso(x.completedAt ?? x.startedAt ?? x.createdAt), status: x.status }));
    const scheduleZones = scheduleVersions.map((v) => v.timeZone).filter(isValidTimeZone);
    const timeZone = scheduleZones.length ? scheduleZones[scheduleZones.length - 1]! : DEFAULT_EXPORT_TIME_ZONE;

    const fromKept = <T extends Record<string, unknown>>(rows: T[], ...keys: string[]) =>
      rows.filter((row) => keys.every((k) => keepRecord(row[k] as string | null | undefined))).map(strip);

    return {
      generatedAt: input.now,
      includeGenetic,
      excludedRestrictedCount: includeGenetic ? 0 : restricted.size,
      account: {
        fullName: profile?.fullName ?? null,
        dateOfBirth: day(profile?.dateOfBirth),
        gender: profile?.gender ?? null,
        genderSelfDescription: profile?.genderSelfDescription ?? null,
        email: profile?.contactEmail ?? null,
        phone: account.user?.phoneE164 ?? null,
        phoneVerifiedAt: iso(account.user?.phoneVerifiedAt),
        accountCreatedAt: iso(account.user?.createdAt),
        profileCompletedAt: iso(profile?.profileCompletedAt),
        accountState: account.user?.accountState ?? null,
        supportReference: account.user?.supportReference ?? null,
        recoveryCodeCreatedAt: iso(account.user?.recoveryCodeCreatedAt),
        deletionRequestedAt: iso(account.user?.deletionRequestedAt),
        purgeAfter: iso(account.user?.purgeAfter),
      },
      consents: account.consents,
      devices: account.devices,
      healthProfile: healthProfile ? strip(healthProfile) : null,
      healthProfileChanges: healthProfileChanges.map(strip),
      allergies: allergies
        .filter((a) => keepRecord(a.sourceRecordId))
        .map((a) => ({ ...strip(a), reactions: reactions.filter((x) => x.allergyId === a.id).map(strip) })),
      implants: fromKept(implants, 'sourceRecordId'),
      emergencyContact: emergencyContact ? strip(emergencyContact) : null,
      emergencyCardSettings: cardSettings ? strip(cardSettings) : null,
      records: exportRecords,
      courses: courses.map(strip),
      scheduleVersions: scheduleVersions.map(strip),
      courseEvents: courseEvents.map(strip),
      courseDetailHistory: courseDetailHistory.map(strip),
      // T1-23: dates as the API gives them; internal ids (another user's, the phone's retry key) stay out.
      doses: doses.map(({ recordedByUserId: _u, clientEntryId: _c, rangeFrom, rangeTo, ...d }) =>
        strip({ ...d, rangeFrom: rangeFrom ? rangeFrom.toISOString().slice(0, 10) : null, rangeTo: rangeTo ? rangeTo.toISOString().slice(0, 10) : null }),
      ),
      // Another person's user id (a manager who added a reading) is not part of this file.
      measurements: fromKept(measurements.map(({ createdByUserId: _u, ...m }) => m), 'sourceRecordId'),
      labTestLinks: labTestLinks.map(strip),
      conditions: fromKept(conditions, 'sourceRecordId'),
      conditionLinks: [...fromKept(recLinks, 'recordId'), ...courseLinks.map(strip)],
      conditionHistory: fromKept(conditionHistory, 'recordId'),
      conditionMerges: conditionMerges.map(strip),
      conditionWordings: fromKept(wordings, 'recordId'),
      dismissedSuggestions: fromKept(dismissals, 'recordId'),
      timelineEvents: timelineEvents.filter((e) => keepDoc(e.sourceDocumentId)).map(strip),
      notifications: notifications.filter((n) => keepRecord(n.recordId)),
      access,
      accountPauses: pauses,
      files,
      timeZone,
      isDependentProfile: profile?.kind === 'DEPENDENT',
      prescriptions: prescriptions
        .filter((rx) => keepDoc(rx.documentId))
        .map((rx) => ({ ...strip(rx), items: rxItems.filter((i) => i.prescriptionId === rx.id).map((i) => strip(i)) })),
      planTasks: tasks.filter((t) => keepRecord(t.recordId)).map(strip),
      reconcile: decisions.filter((x) => keepRecord(x.recordId)).map(strip),
      processing: {
        processors: [
          { name: 'Amazon Web Services', role: 'hosting and storage', receives: 'everything you store in Ayoreni, kept encrypted', since: iso(account.user?.createdAt) ?? iso(profile?.createdAt) },
          ...(aiReadings.length ? [{ name: aiReadings[0]!.provider, role: 'reading your documents (only while AI reading is on)', receives: 'the pages of a document you asked Ayoreni to read', readings: aiReadings.length, firstAt: aiReadings[aiReadings.length - 1]!.readAt, lastAt: aiReadings[0]!.readAt }] : []),
          { name: 'Meta (WhatsApp)', role: 'sending sign-in and confirmation codes to your number', receives: 'your phone number and the code. Dates of codes are not kept beyond one day' },
          { name: 'Expo', role: 'delivering reminders and alerts to your phone', receives: 'a phone token and generic text with no health details', note: 'Only if you allowed notifications' },
          { name: 'People who manage this profile', role: 'see this profile as their access level allows', receives: 'see access.json' },
        ],
        aiReadings,
      },
    };
  });
}
