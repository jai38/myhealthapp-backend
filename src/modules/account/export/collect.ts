import type { PrismaClient } from '@prisma/client';
import { runAsPatient, runAsSystem } from '../../persistence/patient-context.js';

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
  checked: Array<{ kind: string; group: string; state: string; fields: Record<string, string | null> }>;
  notChecked?: { label: string; items: Array<{ kind: string; group: string; state: string; fields: Record<string, string | null> }> };
  files: string[];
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
  notifications: unknown[];
  /** Who can manage this profile: names, roles, levels, dates and the dated consent events. No health data. */
  access: { managers: Array<Record<string, unknown>>; events: Array<Record<string, unknown>> };
  accountPauses: unknown[];
  files: ExportFile[];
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
    if (!userId) return { user: null, consents: [] as unknown[], devices: [] as unknown[] };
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
    const consents = await prisma.consentRecord.findMany({ where: { userId }, orderBy: { acceptedAt: 'asc' }, select: { kind: true, version: true, action: true, acceptedAt: true } });
    const devices = await prisma.device.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { name: true, platform: true, model: true, createdAt: true, lastSeenAt: true, revokedAt: true } });
    return { user, consents, devices };
  });

  // Who can manage this profile (grants on it, with the managers' names and the dated consent events). Read as system,
  // because a grantee's name is on their own profile. Names, roles, levels and dates only: no health data, no numbers.
  const access = await runAsSystem(async () => {
    const grants = await prisma.profileGrant.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' } });
    const names = new Map<string, string | null>();
    for (const g of grants) {
      if (!names.has(g.granteeUserId)) names.set(g.granteeUserId, (await prisma.patientProfile.findUnique({ where: { userId: g.granteeUserId }, select: { fullName: true } }))?.fullName ?? null);
    }
    const events = await prisma.profileGrantEvent.findMany({ where: { patientProfileId: pid }, orderBy: { createdAt: 'asc' } });
    return {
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
      events: events.map((e) => ({ grantId: e.grantId, event: e.event, accessLevel: e.accessLevel, noticeVersion: e.noticeVersion, at: iso(e.createdAt) })),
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
      prisma.healthRecordPage.findMany({ where: { ...where, isSplitCopy: false }, orderBy: [{ recordId: 'asc' }, { position: 'asc' }], include: { document: true } }),
      prisma.recordReading.findMany({ where: { ...where, supersededAt: null }, orderBy: { createdAt: 'desc' } }),
      prisma.recordReadingItem.findMany({ where, orderBy: [{ groupKey: 'asc' }, { position: 'asc' }] }),
      prisma.recordReadingField.findMany({ where, orderBy: [{ key: 'asc' }, { position: 'asc' }] }),
    ]);

    // The current reading of each record: the newest one not superseded.
    const currentReading = new Map<string, string>();
    for (const r of readings) if (!currentReading.has(r.recordId)) currentReading.set(r.recordId, r.id);
    const fieldsByItem = new Map<string, Record<string, string | null>>();
    for (const f of fields) {
      const m = fieldsByItem.get(f.itemId) ?? {};
      // What the person kept: their own value when they edited it, otherwise what was read and then confirmed.
      m[f.key] = f.source === 'unable' || f.source === 'not_on_document' ? null : (f.userValue ?? f.readValue);
      fieldsByItem.set(f.itemId, m);
    }

    const files: ExportFile[] = [];
    const exportRecords: ExportRecord[] = records.map((r) => {
      const folder = folderFor(r);
      const recPages = pages.filter((p) => p.recordId === r.id);
      const names: string[] = [];
      recPages.forEach((p, i) => {
        const name = `page-${String(i + 1).padStart(2, '0')}.${extOf(p.document.mimeType)}`;
        files.push({ documentId: p.documentId, storageKey: p.document.storageKey, mimeType: p.document.mimeType, sizeBytes: p.document.fileSizeBytes, folder, name });
        names.push(`files/${folder}/${name}`);
      });
      const readingId = currentReading.get(r.id);
      const recItems = readingId ? items.filter((it) => it.readingId === readingId) : [];
      const view = (it: (typeof recItems)[number]) => ({ kind: it.kind, group: it.groupKey, state: it.state, fields: fieldsByItem.get(it.id) ?? {} });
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
        checked,
        ...(unchecked.length ? { notChecked: { label: 'Read from your document. Not checked by you', items: unchecked } } : {}),
        files: names,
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
      doses: doses.map(strip),
      measurements: fromKept(measurements, 'sourceRecordId'),
      labTestLinks: labTestLinks.map(strip),
      conditions: fromKept(conditions, 'sourceRecordId'),
      conditionLinks: [...fromKept(recLinks, 'recordId'), ...courseLinks.map(strip)],
      conditionHistory: fromKept(conditionHistory, 'recordId'),
      conditionMerges: conditionMerges.map(strip),
      notifications: notifications.filter((n) => keepRecord(n.recordId)),
      access,
      accountPauses: pauses,
      files,
    };
  });
}
