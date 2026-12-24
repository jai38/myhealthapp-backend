import { canRing } from '../persistence/reminder-phone.js';
import type { Prisma, PrismaClient, Notification } from '@prisma/client';
import { inOneScope, runTransaction } from '../persistence/database.js';
import { isUuid } from '../../middleware/ids.js';
import { runAsPatient } from '../persistence/patient-context.js';
import { effectiveStatus, type VersionFacts } from '../medicines/engine.js';
import { dateToIso, localDate } from '../medicines/time.js';
import type { MedicineService } from '../medicines/service.js';
import { recordNotificationAudit } from './audit.js';
import { createItem } from './events.js';
import { actionsOf, doneLabel, GROUP_OF, isOwnerOnly, opensOf, OWNER_ONLY_TYPES, renderItem, type DoneReason, type ItemType, type RenderCtx } from './items.js';
import { DisabledPushSender, type PushSender } from './push.js';

export class NotificationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly fields?: Array<{ path: string; message: string }>) {
    super(message);
  }
}
const notFound = (what = 'Notification') => new NotificationError(404, 'NOT_FOUND', `${what} not found`);

/** Updates and Done items are kept this long (NB-OD-2). Attention items stay until done or dismissed. */
export const KEEP_DAYS = 90;
const KEEP_MS = KEEP_DAYS * 86_400_000;
const TIDY_EVERY_MS = 3_600_000;
/** At most this many Updates and Done items are returned, newest first. */
export const UPDATES_LIMIT = 100;
/** A phone clock may run this far ahead or behind the server's. */
const SKEW_MS = 120_000;
const MAX_REMINDER_AHEAD_MS = 366 * 86_400_000;

export interface NotificationView {
  id: string;
  type: ItemType;
  group: 'attention' | 'updates';
  title: string;
  detail: string | null;
  createdAt: string;
  read: boolean;
  readAt: string | null;
  done: boolean;
  doneAt: string | null;
  doneLabel: string | null;
  dismissed: boolean;
  opens: string;
  actions: string[];
  recordId: string | null;
  courseId: string | null;
  deviceId: string | null;
}

export type AccountEvent =
  | { type: 'new_phone'; userId: string; patientProfileId: string; deviceId: string }
  | { type: 'recovery_code_used' | 'phone_changed' | 'account_restored' | 'schedule_back'; userId: string; patientProfileId: string; at: Date }
  | { type: 'recovery_code_changed'; userId: string; patientProfileId: string; at: Date; currentDeviceId: string; first?: boolean }
  | { type: 'device_revoked'; userId: string; deviceId: string }
  | { type: 'other_devices_revoked'; userId: string; currentDeviceId: string };

/**
 * Phase 12: who is looking at the bell. For a profile managed through a grant (`managed`), read and dismissed marks are the
 * viewer's own (notification_user_states), so a manager's tap never hides an item from the owner. The owner's marks stay
 * on the item, exactly as before. `done` is a fact about the task and stays on the item for everyone.
 */
export interface Viewer {
  userId: string;
  managed: boolean;
}
interface ViewerMarks {
  readAt: Date | null;
  dismissedAt: Date | null;
}

export interface RemindersState {
  remindersEnabled: boolean;
  /** Phase 12: whether this phone's lock screen may name the person a notification is about (default off). */
  lockScreenNames: boolean;
  phonesSignedIn: number;
  /** The phone that rings: this one when it is on, else another that is on, else null. */
  ringsOn: { id: string; name: string; model: string | null; current: boolean } | null;
}

export class NotificationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: { push?: PushSender; now?: () => Date } = {},
  ) {}

  private get push(): PushSender {
    return this.options.push ?? new DisabledPushSender();
  }
  private clock(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  // ---------------------------------------------------------------- the feed

  /** Works out what the feed needs from the current facts (course ended, reminder due, done tasks), then lists it. */
  async feed(userId: string, pid: string, viewer?: Viewer) {
    return inOneScope(this.prisma, () => this.buildFeed(userId, pid, viewer));
  }

  private async buildFeed(userId: string, pid: string, viewer?: Viewer) {
    const now = this.clock();
    await this.sync(userId, pid, now);
    const cutoff = new Date(now.getTime() - KEEP_MS);
    const marks = viewer?.managed ? await this.marksFor(viewer.userId, pid) : undefined;
    const dismissedByViewer = marks ? [...marks].filter(([, m]) => m.dismissedAt).map(([id]) => id) : [];
    const rows = await this.prisma.notification.findMany({
      where: {
        patientProfileId: pid,
        // Login and access items are the owner's alone.
        ...(viewer?.managed ? { type: { notIn: [...OWNER_ONLY_TYPES] } } : {}),
        // The owner's dismissal is the owner's own: a manager sees the item until the manager dismisses it.
        ...(marks ? { id: { notIn: dismissedByViewer } } : { dismissedAt: null }),
        OR: [{ doneAt: null, groupKind: 'attention' }, { doneAt: null, createdAt: { gte: cutoff } }, { doneAt: { gte: cutoff } }],
      },
      orderBy: { createdAt: 'desc' },
    });
    const views = await this.views(pid, rows, now, marks);
    const attention = views.filter((v) => v.group === 'attention' && !v.done);
    const updates = views
      .filter((v) => v.group === 'updates' || v.done)
      .sort((a, b) => Date.parse(b.doneAt ?? b.createdAt) - Date.parse(a.doneAt ?? a.createdAt))
      .slice(0, UPDATES_LIMIT);
    return {
      /** Unfinished Attention items: the bell count. Updates and Done items never add to it. */
      count: attention.length,
      unreadCount: [...attention, ...updates].filter((v) => !v.read && !v.done).length,
      attention,
      updates,
    };
  }

  /** When each profile was last tidied, in this process. Bounded: at the cap it starts again. */
  private readonly tidied = new Map<string, number>();

  private tidyDue(pid: string, now: Date): boolean {
    const last = this.tidied.get(pid);
    if (last !== undefined && now.getTime() - last < TIDY_EVERY_MS) return false;
    if (this.tidied.size >= 10_000) this.tidied.clear();
    this.tidied.set(pid, now.getTime());
    return true;
  }

  private async sync(userId: string, pid: string, now: Date): Promise<void> {
    const p = this.prisma;
    // Old Updates and Done items are dropped (not dismissed ones: they keep an event from coming back). This is only
    // tidying up (the list itself already leaves them out), so it runs at most once an hour per profile, not per poll.
    if (this.tidyDue(pid, now)) {
      const cutoff = new Date(now.getTime() - KEEP_MS);
      await p.notification.deleteMany({
        where: { patientProfileId: pid, dismissedAt: null, OR: [{ groupKind: 'updates', createdAt: { lt: cutoff } }, { doneAt: { lt: cutoff } }] },
      });
    }

    // Course ended: an ACTIVE course whose end date has passed (it shows Completed the day after, as everywhere).
    const courses = await p.course.findMany({ where: { patientProfileId: pid, status: 'ACTIVE' }, include: { schedules: { orderBy: { version: 'desc' }, take: 1 } } });
    for (const c of courses) {
      const v = c.schedules[0];
      if (!v || v.asNeeded || !v.endDate) continue;
      if (effectiveStatus('ACTIVE', [factsOf(v)], now) !== 'COMPLETED') continue;
      const endDate = dateToIso(v.endDate);
      await createItem(p, { patientProfileId: pid, type: 'course_ended', dedupeKey: `course_ended:${c.id}:${endDate}`, courseId: c.id, params: { endDate, timeZone: v.timeZone } });
    }

    // Record checking reminder due: the person set it, the time has come, and the record is not fully checked.
    const due = await p.healthRecord.findMany({
      where: { patientProfileId: pid, deletedAt: null, checkReminderAt: { lte: now }, verificationStatus: { not: 'verified' } },
      select: { id: true, checkReminderAt: true, documentType: true },
    });
    for (const r of due) {
      await createItem(p, {
        patientProfileId: pid,
        type: 'record_check_reminder',
        dedupeKey: `record_check_reminder:${r.id}:${r.checkReminderAt!.getTime()}`,
        recordId: r.id,
        params: { at: r.checkReminderAt!.toISOString(), ...(r.documentType ? { documentType: r.documentType } : {}) },
      });
    }

    await this.completeFinished(userId, pid, now);
  }

  /** Done automatically: an item whose task was done anywhere moves to Done (D11). */
  private async completeFinished(_userId: string, pid: string, now: Date): Promise<void> {
    const p = this.prisma;
    const open = await p.notification.findMany({ where: { patientProfileId: pid, doneAt: null, dismissedAt: null } });
    if (open.length === 0) return;
    // Phone and recovery-code items are about the profile's own login. A manager reading the feed must not complete them
    // from the manager's own phones or recovery code, so these checks use the profile's owner (a dependent has none).
    const ownerId = (await p.patientProfile.findUnique({ where: { id: pid }, select: { userId: true } }))?.userId ?? null;
    const byReason = new Map<DoneReason, string[]>();
    const mark = (id: string, reason: DoneReason) => byReason.set(reason, [...(byReason.get(reason) ?? []), id]);

    const recordIds = [...new Set(open.map((n) => n.recordId).filter((x): x is string => !!x))];
    const records = recordIds.length ? await p.healthRecord.findMany({ where: { id: { in: recordIds }, patientProfileId: pid }, select: { id: true, savedAt: true, verificationStatus: true, checkReminderAt: true } }) : [];
    const recMap = new Map(records.map((r) => [r.id, r]));
    const readingIds = open.map((n) => str((n.params as Prisma.JsonObject).readingId)).filter((x): x is string => !!x);
    const readings = readingIds.length ? await p.recordReading.findMany({ where: { id: { in: readingIds }, patientProfileId: pid }, select: { id: true, supersededAt: true } }) : [];
    const supersededReading = new Set(readings.filter((r) => r.supersededAt).map((r) => r.id));
    const courseIds = [...new Set(open.map((n) => n.courseId).filter((x): x is string => !!x))];
    const courses = courseIds.length ? await p.course.findMany({ where: { id: { in: courseIds }, patientProfileId: pid }, include: { schedules: { orderBy: { version: 'desc' }, take: 1 } } }) : [];
    const courseMap = new Map(courses.map((c) => [c.id, c]));
    const deviceIds = [...new Set(open.map((n) => n.deviceId).filter((x): x is string => !!x))];
    const devices = deviceIds.length && ownerId ? await p.device.findMany({ where: { id: { in: deviceIds }, userId: ownerId }, select: { id: true, revokedAt: true } }) : [];
    const deviceMap = new Map(devices.map((d) => [d.id, d]));
    const user = ownerId && open.some((n) => n.type === 'recovery_code_used') ? await p.user.findUnique({ where: { id: ownerId }, select: { recoveryCodeUsedAt: true } }) : null;

    for (const n of open) {
      const params = n.params as Prisma.JsonObject;
      const rec = n.recordId ? recMap.get(n.recordId) : undefined;
      const readingId = str(params.readingId);
      switch (n.type as ItemType) {
        case 'record_ready':
        case 'reading_failed':
          if (rec && (rec.savedAt || rec.verificationStatus === 'verified')) mark(n.id, 'record_checked');
          else if (readingId && supersededReading.has(readingId)) mark(n.id, 'read_again');
          break;
        case 'record_check_reminder':
          if (rec?.verificationStatus === 'verified') mark(n.id, 'record_checked');
          else if (rec && rec.checkReminderAt?.toISOString() !== str(params.at)) mark(n.id, 'reminder_removed');
          break;
        case 'course_ended': {
          const c = n.courseId ? courseMap.get(n.courseId) : undefined;
          const v = c?.schedules[0];
          if (!c || !v) break;
          if (c.status === 'COMPLETED') mark(n.id, 'course_finished');
          else if (c.status === 'DISCONTINUED') mark(n.id, 'course_stopped');
          else if (c.status === 'ACTIVE' && effectiveStatus('ACTIVE', [factsOf(v)], now) === 'ACTIVE') mark(n.id, 'course_extended');
          break;
        }
        case 'new_phone':
          if (n.deviceId && deviceMap.get(n.deviceId)?.revokedAt) mark(n.id, 'phone_reviewed');
          break;
        case 'recovery_code_used':
          if (user && user.recoveryCodeUsedAt === null) mark(n.id, 'code_renewed');
          break;
        case 'family_not_confirmed': {
          // T5-17: done once the person has recorded that dose (taken, skipped or missed): it is no longer "not confirmed".
          const date = str(params.scheduledDate);
          const time = str(params.scheduledTime);
          if (n.courseId && date && time) {
            const entry = await p.intakeEntry.findFirst({ where: { courseId: n.courseId, patientProfileId: pid, scheduledDate: new Date(`${date}T00:00:00.000Z`), scheduledTime: time }, select: { id: true } });
            if (entry) mark(n.id, 'dose_recorded');
          }
          break;
        }
        case 'family_request': {
          // Done once the request is no longer waiting (allowed, declined, removed or expired). A grant that can't be
          // read counts as gone.
          const grantId = str(params.grantId);
          const grant = grantId && isUuid(grantId) ? await p.profileGrant.findUnique({ where: { id: grantId }, select: { status: true } }) : null;
          if (!grant || grant.status !== 'PENDING') mark(n.id, 'answered');
          break;
        }
        case 'family_full_access_request': {
          const grantId = str(params.grantId);
          const grant = grantId && isUuid(grantId) ? await p.profileGrant.findUnique({ where: { id: grantId }, select: { status: true, accessLevel: true } }) : null;
          if (!grant || grant.status !== 'ACTIVE' || grant.accessLevel === 'FULL') mark(n.id, 'answered');
          break;
        }
        case 'family_turns_18': {
          const dep = await p.patientProfile.findUnique({ where: { id: pid }, select: { kind: true, claimedAt: true } });
          if (!dep || dep.kind !== 'DEPENDENT' || dep.claimedAt) mark(n.id, 'handed_over');
          break;
        }
        default:
          break;
      }
    }
    for (const [reason, ids] of byReason) {
      await p.notification.updateMany({ where: { id: { in: ids }, patientProfileId: pid, doneAt: null }, data: { doneAt: now, doneReason: reason } });
    }
  }

  /** The viewer's own marks on this profile's items. */
  private async marksFor(userId: string, pid: string): Promise<Map<string, ViewerMarks>> {
    const rows = await this.prisma.notificationUserState.findMany({ where: { userId, notification: { patientProfileId: pid } }, select: { notificationId: true, readAt: true, dismissedAt: true } });
    return new Map(rows.map((r) => [r.notificationId, { readAt: r.readAt, dismissedAt: r.dismissedAt }]));
  }

  private async views(pid: string, rows: Notification[], now: Date, marks?: Map<string, ViewerMarks>): Promise<NotificationView[]> {
    const p = this.prisma;
    const recordIds = [...new Set(rows.map((n) => n.recordId).filter((x): x is string => !!x))];
    const records = recordIds.length ? await p.healthRecord.findMany({ where: { id: { in: recordIds }, patientProfileId: pid }, select: { id: true, title: true, createdAt: true, documentDate: true, documentType: true, deletedAt: true, isRestricted: true, savedAt: true } }) : [];
    const recMap = new Map(records.map((r) => [r.id, r]));
    const deviceIds = [...new Set(rows.map((n) => n.deviceId).filter((x): x is string => !!x))];
    const devices = deviceIds.length ? await p.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, name: true, model: true } }) : [];
    const devMap = new Map(devices.map((d) => [d.id, d]));
    const today = localDate(now, 'Asia/Kolkata');
    const out: NotificationView[] = [];
    for (const n of rows) {
      const rec = n.recordId ? recMap.get(n.recordId) : undefined;
      // A deleted record's items are hidden; Undo or restore brings them back.
      if (n.recordId && (!rec || rec.deletedAt)) continue;
      const ctx: RenderCtx = { record: rec ?? null, device: n.deviceId ? (devMap.get(n.deviceId) ?? null) : null, today };
      const type = n.type as ItemType;
      const { title, detail } = renderItem(type, n.params as Prisma.JsonObject, ctx);
      const done = n.doneAt !== null;
      const mine = marks ? (marks.get(n.id) ?? { readAt: null, dismissedAt: null }) : { readAt: n.readAt, dismissedAt: n.dismissedAt };
      out.push({
        id: n.id,
        type,
        group: GROUP_OF[type] === 'attention' && !done ? 'attention' : 'updates',
        title,
        detail,
        createdAt: n.createdAt.toISOString(),
        read: mine.readAt !== null,
        readAt: mine.readAt ? mine.readAt.toISOString() : null,
        done,
        doneAt: n.doneAt ? n.doneAt.toISOString() : null,
        doneLabel: done ? doneLabel(n.doneReason) : null,
        dismissed: mine.dismissedAt !== null,
        opens: opensOf(type),
        actions: done ? [] : actionsOf(type),
        recordId: n.recordId,
        courseId: n.courseId,
        deviceId: n.deviceId,
      });
    }
    return out;
  }

  private async load(pid: string, id: string, viewer?: Viewer): Promise<Notification> {
    const row = await this.prisma.notification.findFirst({ where: { id, patientProfileId: pid } });
    if (!row || (viewer?.managed && isOwnerOnly(row.type))) throw notFound();
    return row;
  }
  private async view(pid: string, row: Notification, marks?: ViewerMarks): Promise<NotificationView> {
    const [v] = await this.views(pid, [row], this.clock(), marks ? new Map([[row.id, marks]]) : undefined);
    if (!v) throw notFound();
    return v;
  }

  // ---------------------------------------------------------------- actions on items

  async markRead(pid: string, id: string, viewer?: Viewer): Promise<NotificationView> {
    const row = await this.load(pid, id, viewer);
    if (viewer?.managed) {
      const now = this.clock();
      const prior = await this.prisma.notificationUserState.findUnique({ where: { notificationId_userId: { notificationId: id, userId: viewer.userId } } });
      const state = await this.prisma.notificationUserState.upsert({
        where: { notificationId_userId: { notificationId: id, userId: viewer.userId } },
        create: { notificationId: id, userId: viewer.userId, readAt: now },
        update: { readAt: prior?.readAt ?? now },
      });
      return this.view(pid, row, state);
    }
    const next = row.readAt ? row : await this.prisma.notification.update({ where: { id }, data: { readAt: this.clock() } });
    return this.view(pid, next);
  }

  /** Clears the unread dots only. It never completes or dismisses an Attention item, so the count stays. */
  async readAll(userId: string, pid: string, viewer?: Viewer): Promise<{ marked: number }> {
    const now = this.clock();
    const marked = await runTransaction(this.prisma, async (tx) => {
      let count: number;
      if (viewer?.managed) {
        // The viewer's own marks only: items without a mark get one, unread marks are set. The items themselves are untouched.
        const items = await tx.notification.findMany({ where: { patientProfileId: pid, type: { notIn: [...OWNER_ONLY_TYPES] } }, select: { id: true } });
        const have = await tx.notificationUserState.findMany({ where: { userId: viewer.userId, notificationId: { in: items.map((i) => i.id) } }, select: { notificationId: true } });
        const haveIds = new Set(have.map((h) => h.notificationId));
        const created = await tx.notificationUserState.createMany({ data: items.filter((i) => !haveIds.has(i.id)).map((i) => ({ notificationId: i.id, userId: viewer.userId, readAt: now })), skipDuplicates: true });
        const updated = await tx.notificationUserState.updateMany({ where: { userId: viewer.userId, notificationId: { in: items.map((i) => i.id) }, readAt: null, dismissedAt: null }, data: { readAt: now } });
        count = created.count + updated.count;
      } else {
        count = (await tx.notification.updateMany({ where: { patientProfileId: pid, readAt: null, dismissedAt: null }, data: { readAt: now } })).count;
      }
      await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATIONS_READ_ALL' });
      return count;
    });
    return { marked };
  }

  async dismiss(userId: string, pid: string, id: string, viewer?: Viewer): Promise<NotificationView> {
    const row = await this.load(pid, id, viewer);
    if (viewer?.managed) {
      const now = this.clock();
      const state = await runTransaction(this.prisma, async (tx) => {
        const prior = await tx.notificationUserState.findUnique({ where: { notificationId_userId: { notificationId: id, userId: viewer.userId } } });
        const u = await tx.notificationUserState.upsert({
          where: { notificationId_userId: { notificationId: id, userId: viewer.userId } },
          create: { notificationId: id, userId: viewer.userId, dismissedAt: now, readAt: now },
          update: { dismissedAt: prior?.dismissedAt ?? now, readAt: prior?.readAt ?? now },
        });
        await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_DISMISSED', resourceId: id });
        return u;
      });
      return this.view(pid, row, state);
    }
    const next = row.dismissedAt ? row : await runTransaction(this.prisma, async (tx) => {
      const u = await tx.notification.update({ where: { id }, data: { dismissedAt: this.clock(), readAt: row.readAt ?? this.clock() } });
      await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_DISMISSED', resourceId: id });
      return u;
    });
    return this.view(pid, next);
  }

  async undoDismiss(userId: string, pid: string, id: string, viewer?: Viewer): Promise<NotificationView> {
    const row = await this.load(pid, id, viewer);
    if (viewer?.managed) {
      const state = await runTransaction(this.prisma, async (tx) => {
        const prior = await tx.notificationUserState.findUnique({ where: { notificationId_userId: { notificationId: id, userId: viewer.userId } } });
        if (!prior?.dismissedAt) return prior;
        const u = await tx.notificationUserState.update({ where: { notificationId_userId: { notificationId: id, userId: viewer.userId } }, data: { dismissedAt: null } });
        await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_DISMISS_UNDONE', resourceId: id });
        return u;
      });
      return this.view(pid, row, state ?? { readAt: null, dismissedAt: null });
    }
    const next = !row.dismissedAt ? row : await runTransaction(this.prisma, async (tx) => {
      const u = await tx.notification.update({ where: { id }, data: { dismissedAt: null } });
      await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_DISMISS_UNDONE', resourceId: id });
      return u;
    });
    return this.view(pid, next);
  }

  /** "This Was Me" on a new-phone item: Done. Changes nothing else. */
  async thisWasMe(userId: string, pid: string, id: string, viewer?: Viewer): Promise<NotificationView> {
    const row = await this.load(pid, id, viewer);
    if (row.type !== 'new_phone') throw new NotificationError(409, 'ACTION_NOT_AVAILABLE', 'This item has no such answer');
    if (row.doneAt) return this.view(pid, row);
    const now = this.clock();
    const next = await runTransaction(this.prisma, async (tx) => {
      const u = await tx.notification.update({ where: { id }, data: { doneAt: now, doneReason: 'this_was_me', readAt: row.readAt ?? now } });
      await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_THIS_WAS_ME', resourceId: id });
      return u;
    });
    return this.view(pid, next);
  }

  /** "I've Finished" on a course-ended item: the course is confirmed finished by the existing complete rule, the item is Done. */
  async finishCourse(medicines: MedicineService, userId: string, pid: string, id: string): Promise<NotificationView> {
    let row = await this.load(pid, id);
    if (row.type !== 'course_ended' || !row.courseId) throw new NotificationError(409, 'ACTION_NOT_AVAILABLE', 'This item has no such answer');
    await this.completeFinished(userId, pid, this.clock());
    row = await this.load(pid, id);
    if (row.doneAt) return this.view(pid, row);
    await medicines.confirmFinished(userId, pid, row.courseId!);
    const now = this.clock();
    const next = await runTransaction(this.prisma, async (tx) => {
      const u = await tx.notification.update({ where: { id }, data: { doneAt: now, doneReason: 'course_finished', readAt: row.readAt ?? now } });
      await recordNotificationAudit(tx, { userId, kind: 'NOTIFICATION_COURSE_FINISHED', resourceId: id });
      return u;
    });
    return this.view(pid, next);
  }

  // ---------------------------------------------------------------- record checking reminder (D13)

  async setCheckReminder(userId: string, pid: string, recordId: string, at: Date) {
    const now = this.clock();
    if (at.getTime() < now.getTime() - SKEW_MS) throw new NotificationError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: 'at', message: 'The reminder time cannot be in the past' }]);
    if (at.getTime() > now.getTime() + MAX_REMINDER_AHEAD_MS) throw new NotificationError(400, 'VALIDATION_ERROR', 'Invalid request', [{ path: 'at', message: 'The reminder time is too far ahead' }]);
    const record = await this.prisma.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, select: { id: true, verificationStatus: true } });
    if (!record) throw notFound('Record');
    if (record.verificationStatus === 'verified') throw new NotificationError(409, 'RECORD_ALREADY_CHECKED', 'This record is already fully checked');
    await runTransaction(this.prisma, async (tx) => {
      await tx.healthRecord.update({ where: { id: recordId }, data: { checkReminderAt: at } });
      await recordNotificationAudit(tx, { userId, kind: 'RECORD_CHECK_REMINDER_SET', resourceId: recordId });
    });
    return { recordId, checkReminderAt: at.toISOString() };
  }

  async clearCheckReminder(userId: string, pid: string, recordId: string) {
    const record = await this.prisma.healthRecord.findFirst({ where: { id: recordId, patientProfileId: pid, deletedAt: null }, select: { id: true, checkReminderAt: true } });
    if (!record) throw notFound('Record');
    if (record.checkReminderAt) {
      await runTransaction(this.prisma, async (tx) => {
        await tx.healthRecord.update({ where: { id: recordId }, data: { checkReminderAt: null } });
        await recordNotificationAudit(tx, { userId, kind: 'RECORD_CHECK_REMINDER_CLEARED', resourceId: recordId });
      });
    }
    return { recordId, checkReminderAt: null };
  }

  // ---------------------------------------------------------------- this phone: push token, reminders (D7, D9)

  async registerPushToken(userId: string, deviceId: string, token: string, platform: string | null): Promise<void> {
    await runTransaction(this.prisma, async (tx) => {
      // A token belongs to one phone: if it was registered by an earlier sign-in, that registration goes.
      await tx.devicePushToken.deleteMany({ where: { token, deviceId: { not: deviceId } } });
      await tx.devicePushToken.upsert({ where: { deviceId }, create: { deviceId, userId, token, platform }, update: { userId, token, platform } });
      await recordNotificationAudit(tx, { userId, kind: 'PUSH_TOKEN_REGISTERED', resourceId: deviceId });
    });
  }

  async removePushToken(userId: string, deviceId: string): Promise<void> {
    await runTransaction(this.prisma, async (tx) => {
      const r = await tx.devicePushToken.deleteMany({ where: { deviceId, userId } });
      if (r.count > 0) await recordNotificationAudit(tx, { userId, kind: 'PUSH_TOKEN_REMOVED', resourceId: deviceId });
    });
  }

  async reminders(userId: string, deviceId: string): Promise<RemindersState> {
    const devices = await this.prisma.device.findMany({ where: { userId, revokedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, model: true, platform: true, remindersEnabled: true, lockScreenNames: true } });
    const me = devices.find((d) => d.id === deviceId);
    if (!me) throw notFound('Device');
    // A web sign-in from before this rule may still carry the flag: it never counts.
    const rings = (d: (typeof devices)[number]) => canRing(d.platform) && d.remindersEnabled;
    const ringing = rings(me) ? me : devices.find(rings);
    return {
      remindersEnabled: rings(me),
      lockScreenNames: me.lockScreenNames,
      phonesSignedIn: devices.length,
      ringsOn: ringing ? { id: ringing.id, name: ringing.name, model: ringing.model, current: ringing.id === deviceId } : null,
    };
  }

  /** Phase 12: this phone's lock screen names the person a notification is about (on) or stays generic (off, the default). */
  async setLockScreenNames(userId: string, deviceId: string, enabled: boolean): Promise<RemindersState> {
    const r = await this.prisma.device.updateMany({ where: { id: deviceId, userId, revokedAt: null }, data: { lockScreenNames: enabled } });
    if (r.count !== 1) throw notFound('Device');
    return this.reminders(userId, deviceId);
  }

  /**
   * `enabled` sets this phone. `useDefault` is the D7 rule, for the moment a reminder is first turned on here: this
   * phone gets reminders only if no other signed-in phone already has them. One at a time per account.
   */
  async setReminders(userId: string, deviceId: string, input: { enabled: boolean } | { useDefault: true }): Promise<RemindersState & { claimed?: boolean }> {
    let claimed: boolean | undefined;
    await runTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const devices = await tx.device.findMany({ where: { userId, revokedAt: null }, select: { id: true, platform: true, remindersEnabled: true } });
      const me = devices.find((d) => d.id === deviceId);
      if (!me) throw notFound('Device');
      let value: boolean;
      if ('enabled' in input) value = input.enabled && canRing(me.platform);
      else {
        value = canRing(me.platform) && (me.remindersEnabled || !devices.some((d) => d.id !== deviceId && canRing(d.platform) && d.remindersEnabled));
        claimed = value;
      }
      if (value !== me.remindersEnabled) {
        await tx.device.update({ where: { id: deviceId }, data: { remindersEnabled: value } });
        await recordNotificationAudit(tx, { userId, kind: 'DEVICE_REMINDERS_CHANGED', resourceId: deviceId });
      }
    });
    return { ...(await this.reminders(userId, deviceId)), ...(claimed !== undefined ? { claimed } : {}) };
  }

  // ---------------------------------------------------------------- account events (from sign-in and recovery)

  /** Never throws: an alert that cannot be made must not stop a sign-in. Logs a fixed line only. */
  async onAccountEvent(event: AccountEvent): Promise<void> {
    try {
      await this.handle(event);
    } catch {
      console.error(JSON.stringify({ level: 'warn', event: 'notification_event_failed', type: event.type }));
    }
  }

  private async handle(event: AccountEvent): Promise<void> {
    const p = this.prisma;
    if (event.type === 'device_revoked') {
      await p.devicePushToken.deleteMany({ where: { deviceId: event.deviceId, userId: event.userId } });
      return;
    }
    if (event.type === 'other_devices_revoked') {
      await p.devicePushToken.deleteMany({ where: { userId: event.userId, deviceId: { not: event.currentDeviceId } } });
      return;
    }
    const pid = event.patientProfileId;
    if (event.type === 'new_phone') {
      const dedupeKey = `new_phone:${event.deviceId}`;
      const itemId = await runAsPatient(pid, async () => {
        await createItem(p, { patientProfileId: pid, type: 'new_phone', dedupeKey, deviceId: event.deviceId });
        const row = await p.notification.findFirst({ where: { patientProfileId: pid, dedupeKey }, select: { id: true } });
        return row?.id ?? null;
      });
      await this.pushNewPhone(event.userId, event.deviceId, itemId);
      return;
    }
    await runAsPatient(pid, () => createItem(p, { patientProfileId: pid, type: event.type, dedupeKey: `${event.type}:${event.at.getTime()}`, ...(event.type === 'recovery_code_changed' && event.first ? { params: { first: true } } : {}) }));
    // H1: a recovery code was made or replaced: the account's other phones are told (ids and a fixed text, no health data).
    if (event.type === 'recovery_code_changed') await this.pushRecoveryCodeChanged(event.userId, event.currentDeviceId, event.first === true);
  }

  private async pushRecoveryCodeChanged(userId: string, currentDeviceId: string, first: boolean): Promise<void> {
    if (!this.push.enabled) return;
    const tokens = await this.prisma.devicePushToken.findMany({ where: { userId, deviceId: { not: currentDeviceId }, device: { revokedAt: null } }, select: { token: true } });
    if (tokens.length === 0) return;
    const outcome = await this.push.send(
      tokens.map((t) => ({ to: t.token, title: first ? 'Recovery code made' : 'Recovery code replaced', body: "If this wasn't you, open Ayoreni to sign out other phones.", data: { type: 'recovery_code_changed' }, channelId: 'account_security' })),
    );
    if (outcome.invalidTokens.length > 0) await this.prisma.devicePushToken.deleteMany({ where: { token: { in: outcome.invalidTokens } } });
  }

  /** The generic alert to the account's other phones. Never any health data, never the new phone's name. The data holds the type and the bell item's uuid (the same account's own item), so a tap can mark it read. */
  private async pushNewPhone(userId: string, newDeviceId: string, itemId: string | null): Promise<void> {
    if (!this.push.enabled) return;
    const tokens = await this.prisma.devicePushToken.findMany({ where: { userId, deviceId: { not: newDeviceId }, device: { revokedAt: null } }, select: { token: true } });
    if (tokens.length === 0) return;
    const data: Record<string, string> = itemId ? { type: 'new_phone', notificationId: itemId } : { type: 'new_phone' };
    const outcome = await this.push.send(
      tokens.map((t) => ({ to: t.token, title: 'Signed in on a new phone', body: "If this wasn't you, open Ayoreni to sign it out.", data: { ...data }, channelId: 'account_security' })),
    );
    if (outcome.invalidTokens.length > 0) await this.prisma.devicePushToken.deleteMany({ where: { token: { in: outcome.invalidTokens } } });
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function factsOf(v: { id: string; version: number; timesOfDay: string[]; daysOfWeek: number[]; startDate: Date; endDate: Date | null; asNeeded: boolean; timeZone: string; effectiveFrom: Date | null; effectiveUntil: Date | null }): VersionFacts {
  return {
    id: v.id, version: v.version, timesOfDay: v.timesOfDay, daysOfWeek: v.daysOfWeek, startDate: dateToIso(v.startDate),
    endDate: v.endDate ? dateToIso(v.endDate) : null, asNeeded: v.asNeeded, timeZone: v.timeZone, effectiveFrom: v.effectiveFrom, effectiveUntil: v.effectiveUntil,
  };
}
