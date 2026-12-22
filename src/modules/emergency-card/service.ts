import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { isUuid } from '../../middleware/ids.js';
import { loadCardProfileFacts } from '../health-profile/card-facts.js';
import { mostSevere } from '../health-profile/allergy-matcher.js';
import { PrismaEmergencyContactStore } from '../health-profile/emergency-contact.js';
import { PrismaImplantStore } from '../health-profile/implants.js';
import type { IdentityFacts } from '../health-profile/service.js';
import { effectiveStatus, latestVersion, type CourseStatus } from '../medicines/engine.js';
import { scheduleView, toFacts } from '../medicines/service.js';
import { localDate } from '../medicines/time.js';
import { recordEmergencyCardAudit } from './audit.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';

/**
 * The emergency card (Plan v2 Phase 9 T4, EM-01 v1.3, D14), assembled on the server from confirmed data only (D1):
 * what the person typed, or checked, and nothing read from a document they have not checked. It applies the person's
 * choices (the gender switch, Not sure conditions, hidden medicines, conditions and implants). Nothing is invented: an
 * empty section is empty, an unanswered "how sure" is left out, and a Not sure answer about allergies reads as "not
 * recorded" so the card never implies there are none (rule 13). Nothing here writes health data, and no card text reaches
 * a log or an audit row (rule 8): the audit rows hold the account, an action code and the patient id.
 */

export class EmergencyCardError extends Error {
  constructor(
    readonly status: 400 | 404,
    readonly code: string,
    message: string,
    readonly fields?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}
const notFound = () => new EmergencyCardError(404, 'NOT_FOUND', 'Not found');

export const REVIEW_AFTER_MONTHS = 6;

export type ReviewReason = 'NEVER_REVIEWED' | 'OVER_6_MONTHS' | 'CHANGED';
export interface CardSettings {
  showGender: boolean;
  includeNotSureConditions: boolean;
  hiddenCourseIds: string[];
  hiddenConditionIds: string[];
  hiddenImplantIds: string[];
}
export interface SettingsPatch {
  showGender?: boolean;
  includeNotSureConditions?: boolean;
  hiddenCourseIds?: string[];
  hiddenConditionIds?: string[];
  hiddenImplantIds?: string[];
}

const DEFAULTS: CardSettings = { showGender: true, includeNotSureConditions: false, hiddenCourseIds: [], hiddenConditionIds: [], hiddenImplantIds: [] };
const BLOOD_LABEL: Record<string, string> = { A_POS: 'A+', A_NEG: 'A-', B_POS: 'B+', B_NEG: 'B-', AB_POS: 'AB+', AB_NEG: 'AB-', O_POS: 'O+', O_NEG: 'O-' };

/** The wording the card uses when a section is empty (EM-01 section 2; on the clinical sign-off list, O1). */
export const EMPTY_TEXT = {
  allergiesNoneKnown: 'No known allergies',
  allergiesNotRecorded: 'Allergies not recorded',
  medicines: 'No current medicines recorded.',
  conditions: 'No current conditions recorded.',
} as const;

interface SettingsRow {
  showGender: boolean;
  includeNotSureConditions: boolean;
  hiddenCourseIds: string[];
  hiddenConditionIds: string[];
  hiddenImplantIds: string[];
  reviewedAt: Date | null;
  reviewedFingerprint: string | null;
  updatedAt: Date;
}

export type IdentityPort = (userId: string, patientProfileId: string) => Promise<IdentityFacts>;

export class EmergencyCardService {
  private readonly contacts: PrismaEmergencyContactStore;
  private readonly implants: PrismaImplantStore;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly identity: IdentityPort,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.contacts = new PrismaEmergencyContactStore(prisma);
    this.implants = new PrismaImplantStore(prisma);
  }

  async get(userId: string, pid: string) {
    return this.assemble(userId, pid);
  }

  /** The keys sent replace what was stored; keys left out stay as they are. An id that is not the patient's is a 404. */
  async updateSettings(userId: string, pid: string, patch: SettingsPatch, ifMatch?: IfMatch) {
    const ids = {
      hiddenCourseIds: this.cleanIds(patch.hiddenCourseIds),
      hiddenConditionIds: this.cleanIds(patch.hiddenConditionIds),
      hiddenImplantIds: this.cleanIds(patch.hiddenImplantIds),
    };
    // Ownership is checked on the rows themselves (a removed or paused one is still the patient's own), so a stale id the app
    // sends back is not refused, and another patient's id is no different from a missing one (rule 4).
    const [courses, conditions, implants] = await Promise.all([
      ids.hiddenCourseIds && ids.hiddenCourseIds.length > 0 ? this.prisma.course.count({ where: { id: { in: ids.hiddenCourseIds }, patientProfileId: pid } }) : 0,
      ids.hiddenConditionIds && ids.hiddenConditionIds.length > 0 ? this.prisma.condition.count({ where: { id: { in: ids.hiddenConditionIds }, patientProfileId: pid } }) : 0,
      ids.hiddenImplantIds && ids.hiddenImplantIds.length > 0 ? this.prisma.implant.count({ where: { id: { in: ids.hiddenImplantIds }, patientProfileId: pid } }) : 0,
    ]);
    if (courses !== (ids.hiddenCourseIds?.length ?? 0) || conditions !== (ids.hiddenConditionIds?.length ?? 0) || implants !== (ids.hiddenImplantIds?.length ?? 0)) throw notFound();

    const data = {
      ...(patch.showGender !== undefined ? { showGender: patch.showGender } : {}),
      ...(patch.includeNotSureConditions !== undefined ? { includeNotSureConditions: patch.includeNotSureConditions } : {}),
      ...(ids.hiddenCourseIds ? { hiddenCourseIds: ids.hiddenCourseIds } : {}),
      ...(ids.hiddenConditionIds ? { hiddenConditionIds: ids.hiddenConditionIds } : {}),
      ...(ids.hiddenImplantIds ? { hiddenImplantIds: ids.hiddenImplantIds } : {}),
    };
    await runTransaction(this.prisma, async (tx) => {
      // Phase 10 D15: a stale If-Match writes nothing. `settingsUpdatedAt` on the card is the value to send.
      await assertFresh(tx, 'emergency_card_settings', pid, ifMatch);
      await tx.emergencyCardSettings.upsert({ where: { patientProfileId: pid }, create: { patientProfileId: pid, ...data }, update: { ...data, updatedAt: new Date() } });
      await recordEmergencyCardAudit(tx, { userId, kind: 'SETTINGS_UPDATED', resourceId: pid });
    });
    return this.assemble(userId, pid);
  }

  /** "It's Correct": stores the time and a fingerprint of the facts the card shows now, so a later change can be told. */
  async markReviewed(userId: string, pid: string) {
    const current = await this.assemble(userId, pid);
    const reviewedAt = this.now();
    const reviewedFingerprint = fingerprintOf(current);
    await runTransaction(this.prisma, async (tx) => {
      // T1-21: `updatedAt` is the settings' time (If-Match). A review is not a settings change, so it is kept as it was.
      const row = await tx.emergencyCardSettings.findUnique({ where: { patientProfileId: pid }, select: { updatedAt: true } });
      await tx.emergencyCardSettings.upsert({
        where: { patientProfileId: pid },
        create: { patientProfileId: pid, reviewedAt, reviewedFingerprint },
        update: { reviewedAt, reviewedFingerprint, updatedAt: row?.updatedAt },
      });
      await recordEmergencyCardAudit(tx, { userId, kind: 'REVIEWED', resourceId: pid });
    });
    return this.assemble(userId, pid);
  }

  /** Undefined stays undefined (the key was not sent); a list is de-duplicated and lower-cased. A malformed id is a 404 (rule 4). */
  private cleanIds(raw: string[] | undefined): string[] | undefined {
    if (raw === undefined) return undefined;
    const out = new Set<string>();
    for (const id of raw) {
      if (!isUuid(id)) throw notFound();
      out.add(id.toLowerCase());
    }
    return [...out];
  }

  private async assemble(userId: string, pid: string) {
    const now = this.now();
    const pr = this.prisma;
    const [row, who, profile, courseRows, conditionRows, implantRows, contact] = await Promise.all([
      pr.emergencyCardSettings.findUnique({ where: { patientProfileId: pid } }) as Promise<SettingsRow | null>,
      this.identity(userId, pid),
      loadCardProfileFacts(pr, pid),
      // ACTIVE only. Paused, stopped, completed and prescribed-not-started (INACTIVE) are left out here, and a RECORDED course
      // (a medicine the person says they took, no schedule) is never a current medicine whatever its status.
      pr.course.findMany({ where: { patientProfileId: pid, status: 'ACTIVE', source: { not: 'RECORDED' } }, include: { schedules: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      pr.condition.findMany({ where: { patientProfileId: pid, deletedAt: null, mergedIntoId: null, isPrivate: false, status: { in: ['CURRENT', 'NOT_SURE'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      this.implants.listActive(pid),
      this.contacts.get(pid),
    ]);
    const settings: CardSettings = row
      ? { showGender: row.showGender, includeNotSureConditions: row.includeNotSureConditions, hiddenCourseIds: row.hiddenCourseIds, hiddenConditionIds: row.hiddenConditionIds, hiddenImplantIds: row.hiddenImplantIds }
      : DEFAULTS;
    const hidden = (list: string[], id: string) => list.includes(id);

    // Allergies are always shown (EM-OD-3): there is no switch and no hidden id for them.
    const allergyItems = profile.allergies
      .map((a, order) => ({ a, order }))
      .sort((x, y) => Number(y.a.category === 'MEDICINE') - Number(x.a.category === 'MEDICINE') || x.order - y.order)
      .map(({ a }) => {
        const severity = mostSevere(a);
        const seen = new Set<string>();
        for (const text of [...a.reactions.map((r) => r.whatHappened), a.reaction]) {
          const t = text?.trim();
          if (t) seen.add(t);
        }
        return {
          id: a.id,
          name: a.allergenAsTyped,
          kind: a.kind,
          // Left out until the person says how sure: never assumed (PR-02, D14).
          howSure: a.certaintySet ? a.certainty : null,
          // "Not sure" is not a severity: left out, never guessed.
          severity: severity === 'NOT_SURE' ? null : severity,
          reactions: [...seen],
        };
      });
    // "No known allergies" only when the person said so. Anything else, Not sure included, is "not recorded".
    const allergyStatus = allergyItems.length > 0 ? ('HAS_ALLERGIES' as const) : profile.allergyStatus === 'NONE_KNOWN' ? ('NONE_KNOWN' as const) : ('NOT_RECORDED' as const);

    const today = localDate(now, 'Asia/Kolkata');
    // ACTIVE once the end date is applied, and already started: a course that starts after today is not a current medicine.
    const current = courseRows.filter((c) => {
      const versions = c.schedules.map(toFacts);
      return (effectiveStatus(c.status as CourseStatus, versions, now) as string) === 'ACTIVE' && !((latestVersion(versions)?.startDate ?? '') > today);
    });
    const medicineItems = current
      .filter((c) => !hidden(settings.hiddenCourseIds, c.id))
      .map((c) => {
        const latest = latestVersion(c.schedules.map(toFacts));
        const s = latest ? scheduleView(latest) : null;
        return {
          id: c.id,
          kind: c.kind as 'medicine' | 'supplement',
          nameAsWritten: c.nameAsWritten,
          strength: c.strength,
          form: c.form,
          amountPerDose: c.amountPerDose,
          whenNeeded: s?.asNeeded ?? false,
          schedule: s ? { asNeeded: s.asNeeded, times: s.times, days: s.days, intervalDays: s.intervalDays, everyHours: s.everyHours, endDate: s.endDate } : null,
        };
      });

    const conditionItems = conditionRows
      .filter((c) => !hidden(settings.hiddenConditionIds, c.id) && (c.status === 'CURRENT' || settings.includeNotSureConditions))
      .map((c) => ({ id: c.id, name: c.nameAsTyped, status: c.status as 'CURRENT' | 'NOT_SURE', certainty: c.certainty as 'CONFIRMED' | 'SUSPECTED', notConfirmed: c.certainty !== 'CONFIRMED' }));

    // The serial number, hospital and notes never leave Health Details.
    const implantItems = implantRows
      .filter((i) => !hidden(settings.hiddenImplantIds, i.id))
      .map((i) => ({ id: i.id, name: i.name, kind: i.kind, bodyLocation: i.bodyLocation, placedYear: i.placedYear, placedMonth: i.placedMonth, brandModel: i.brandModel }));

    const bloodGroup = profile.bloodGroup && profile.bloodGroup !== 'UNKNOWN' && BLOOD_LABEL[profile.bloodGroup] ? { code: profile.bloodGroup, label: BLOOD_LABEL[profile.bloodGroup]! } : null;
    const card = {
      generatedAt: now.toISOString(),
      person: {
        name: who.fullName,
        dateOfBirth: who.dateOfBirth,
        age: ageOn(who.dateOfBirth, today),
        gender: settings.showGender ? who.gender : null,
      },
      bloodGroup,
      allergies: {
        status: allergyStatus,
        emptyText: allergyItems.length > 0 ? null : allergyStatus === 'NONE_KNOWN' ? EMPTY_TEXT.allergiesNoneKnown : EMPTY_TEXT.allergiesNotRecorded,
        items: allergyItems,
      },
      medicines: { emptyText: medicineItems.length > 0 ? null : EMPTY_TEXT.medicines, items: medicineItems },
      conditions: { emptyText: conditionItems.length > 0 ? null : EMPTY_TEXT.conditions, items: conditionItems },
      implants: { items: implantItems },
      emergencyContact: contact ? { name: contact.name, relationship: contact.relationship, phone: contact.phoneE164 } : null,
      // EM-01 section 4: a tick means the card holds a real fact for it. Medicines count the person's current ones even
      // when they chose to hide them, so hiding never turns the checklist back on.
      checklist: (() => {
        const items = [
          { key: 'BLOOD_GROUP' as const, done: bloodGroup !== null },
          { key: 'ALLERGIES' as const, done: allergyStatus !== 'NOT_RECORDED' },
          { key: 'MEDICINES' as const, done: current.length > 0 },
          { key: 'EMERGENCY_CONTACT' as const, done: contact !== null },
        ];
        return { needed: items.some((i) => !i.done), items };
      })(),
      settings,
      /** Phase 10 D15: when the person's Edit Card choices last changed (null before the first save), to send as If-Match. Not part of the review fingerprint. */
      settingsUpdatedAt: row ? row.updatedAt.toISOString() : null,
    };
    return { ...card, review: reviewOf(row, card, now) };
  }
}

function ageOn(dob: string | null, today: string): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > today) return null;
  let years = Number(today.slice(0, 4)) - Number(dob.slice(0, 4));
  if (today.slice(5) < dob.slice(5)) years -= 1;
  return years;
}

/** The facts the card shows, without the time, the age, the review and the choices themselves (the choices show through what is left). */
function fingerprintOf(card: { person: { name: string | null; dateOfBirth: string | null; gender: string | null }; bloodGroup: unknown; allergies: unknown; medicines: unknown; conditions: unknown; implants: unknown; emergencyContact: unknown }): string {
  const facts = { person: { name: card.person.name, dateOfBirth: card.person.dateOfBirth, gender: card.person.gender }, bloodGroup: card.bloodGroup, allergies: card.allergies, medicines: card.medicines, conditions: card.conditions, implants: card.implants, emergencyContact: card.emergencyContact };
  return crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

/** EM-01 section 3 and D14: needs a review when never reviewed, after 6 months, or when anything on the card changed since. */
function reviewOf(row: SettingsRow | null, card: Parameters<typeof fingerprintOf>[0], now: Date): { reviewedAt: string | null; needsReview: boolean; reason: ReviewReason | null } {
  if (!row?.reviewedAt) return { reviewedAt: null, needsReview: true, reason: 'NEVER_REVIEWED' };
  const reviewedAt = row.reviewedAt.toISOString();
  if (row.reviewedFingerprint !== fingerprintOf(card)) return { reviewedAt, needsReview: true, reason: 'CHANGED' };
  const due = new Date(row.reviewedAt);
  due.setUTCMonth(due.getUTCMonth() + REVIEW_AFTER_MONTHS);
  if (now.getTime() >= due.getTime()) return { reviewedAt, needsReview: true, reason: 'OVER_6_MONTHS' };
  return { reviewedAt, needsReview: false, reason: null };
}
