import PDFDocument from 'pdfkit';
import { Prisma } from '@prisma/client';
import type { ExportData } from './collect.js';
import { effectiveStatus, type CourseStatus, type VersionFacts } from '../../medicines/engine.js';
import { localDate } from '../../medicines/time.js';
import { fromCentimetres, type HeightUnit } from '../../health-profile/units.js';

/**
 * Plan v2 Phase 10 D8: `summary.pdf`, a readable summary of what the person checked or typed in. Phase 9 D1 rules apply:
 * no judgements, no bands, no trend words, and nothing from `notChecked` (rule 10). Its medicine wording is on the same
 * clinical sign-off item as the emergency card (P9 O1, lead answer 11).
 *
 * Names may be in Hindi, so Noto Sans and Noto Sans Devanagari (SIL Open Font License) are bundled through
 * @fontsource and picked per run of text (T5-09): Devanagari letters in the Devanagari font, everything else (Latin, digits,
 * bullets, spaces) in the Latin font. Other scripts are not covered by the bundled fonts.
 */
const FONT = {
  latin: require.resolve('@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff'),
  latinBold: require.resolve('@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff'),
  deva: require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-400-normal.woff'),
  devaBold: require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-700-normal.woff'),
};
const DEVANAGARI = /[\u0900-\u097F\u1CD0-\u1CFF\uA8E0-\uA8FF\u200C\u200D]/;

/** Splits text into runs that each have one font: Devanagari, or Latin (with spaces following the run before them). */
export function fontRuns(text: string): Array<{ deva: boolean; text: string }> {
  const runs: Array<{ deva: boolean; text: string }> = [];
  for (const ch of text) {
    const deva = DEVANAGARI.test(ch) || (/\s/.test(ch) && (runs[runs.length - 1]?.deva ?? false));
    const last = runs[runs.length - 1];
    if (last && last.deva === deva) last.text += ch;
    else runs.push({ deva, text: ch });
  }
  return runs;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BLOOD: Record<string, string> = { A_POS: 'A+', A_NEG: 'A-', B_POS: 'B+', B_NEG: 'B-', AB_POS: 'AB+', AB_NEG: 'AB-', O_POS: 'O+', O_NEG: 'O-', UNKNOWN: 'Not known' };
const RECORD_NOUN: Record<string, string> = {
  prescription: 'Prescription',
  laboratory_report: 'Lab report',
  imaging_report: 'Scan report',
  consultation: 'Consultation note',
  hospitalization: 'Hospital record',
  vaccination: 'Vaccination record',
  medical_bill: 'Bill',
  genetic_report: 'Genetic report',
  other_document: 'Document',
};

/** "4 Jan 2027" from a date or YYYY-MM-DD, as a calendar date. */
export function dateLabel(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const s = typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10);
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return null;
  return `${d} ${MONTHS[m - 1]} ${y}`;
}
const monthYear = (y: unknown, m: unknown): string | null =>
  typeof y === 'number' ? (typeof m === 'number' && m >= 1 && m <= 12 ? `${MONTHS[m - 1]} ${y}` : String(y)) : null;
const s = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : v === null || v === undefined ? null : String(v));
const join = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(' · ');

const COURSE_WORD: Record<string, string> = { ACTIVE: 'Taking', PAUSED: 'Paused', DISCONTINUED: 'Stopped', COMPLETED: 'Finished', INACTIVE: 'Recorded, not taking' };

const isoDay = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v.slice(0, 10) : null);

/** The schedule versions of one course as the medicine engine reads them (only what the status needs is filled in). */
function versionsOf(data: Pick<ExportData, 'scheduleVersions'>, courseId: unknown): VersionFacts[] {
  return ((data.scheduleVersions ?? []) as Array<Record<string, unknown>>)
    .filter((v) => v.courseId === courseId)
    .map((v) => ({
      id: String(v.id ?? `${courseId}-${v.version}`),
      version: Number(v.version ?? 0),
      timesOfDay: Array.isArray(v.timesOfDay) ? (v.timesOfDay as string[]) : [],
      daysOfWeek: Array.isArray(v.daysOfWeek) ? (v.daysOfWeek as number[]) : [],
      startDate: isoDay(v.startDate) ?? '1970-01-01',
      endDate: isoDay(v.endDate),
      asNeeded: v.asNeeded === true,
      timeZone: typeof v.timeZone === 'string' ? v.timeZone : 'Asia/Kolkata',
      effectiveFrom: v.effectiveFrom instanceof Date ? v.effectiveFrom : null,
      effectiveUntil: v.effectiveUntil instanceof Date ? v.effectiveUntil : null,
    }));
}

/** T5-06/07: the status every screen of the app shows: a course past its end date is Completed, not Active (effectiveStatus). */
export function courseStatusOf(data: Pick<ExportData, 'scheduleVersions' | 'generatedAt'>, course: Record<string, unknown>): string {
  const stored = String(course.status ?? '');
  return effectiveStatus(stored as CourseStatus, versionsOf(data, course.id), data.generatedAt);
}

export function courseLine(c: Record<string, unknown>, status: string = String(c.status)): string {
  return join(
    [s(c.nameAsWritten), s(c.strength), s(c.form)].filter(Boolean).join(' '),
    s(c.amountPerDose),
    COURSE_WORD[status] ?? s(status),
  );
}

const KIND_WORD: Record<string, string> = { ALLERGY: 'allergy', SIDE_EFFECT: 'side effect', NOT_SURE: 'not sure if allergy or side effect' };
const SEVERITY_WORD: Record<string, string> = { MILD: 'mild', MODERATE: 'moderate', SEVERE: 'severe', NOT_SURE: 'severity not sure' };

/** Allergy line: kind and how sure kept apart as on the emergency card, with every reaction typed under the entry (rule 13). */
function allergyLine(a: Record<string, unknown>): string {
  const reactions = Array.isArray(a.reactions) ? (a.reactions as Array<Record<string, unknown>>) : [];
  const reactionTexts = reactions
    .map((r) => join(s(r.whatHappened), s(r.severity) ? (SEVERITY_WORD[String(r.severity)] ?? String(r.severity).toLowerCase()) : null))
    .filter(Boolean);
  return join(
    s(a.allergenAsTyped),
    KIND_WORD[String(a.kind)] ?? 'not sure if allergy or side effect',
    a.certaintySet === true ? String(a.certainty ?? '').toLowerCase() : 'how sure: not said',
    s(a.reaction),
    ...reactionTexts,
    // The entry's own severity, when no reaction carries one.
    !reactions.some((r) => s(r.severity)) && s(a.severity) ? (SEVERITY_WORD[String(a.severity)] ?? String(a.severity).toLowerCase()) : null,
  );
}

function heightText(hp: Record<string, unknown> | null): string | null {
  if (!hp?.heightCm) return null;
  const unit = (hp.heightUnit === 'in' ? 'in' : 'cm') as HeightUnit;
  return `Height: ${fromCentimetres(new Prisma.Decimal(String(hp.heightCm)), unit)} ${unit}`;
}

/** The latest weight reading as typed, in its own unit. Older accounts fall back to the stored kilograms. Never converted. */
function weightText(data: ExportData): string | null {
  const readings = (data.measurements ?? []).filter((m) => !m.deletedAt && m.type === 'WEIGHT');
  const latest = readings.sort((x, y) => +new Date(String(y.takenAt)) - +new Date(String(x.takenAt)))[0];
  if (latest) return `Weight: ${latest.valueText} ${latest.unit}`.trim();
  const kg = data.healthProfile?.weightKg;
  return kg ? `Weight: ${Number(kg).toFixed(1)} kg` : null;
}

export function buildSummaryPdf(data: ExportData): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: 'Ayoreni summary', Producer: 'Ayoreni' } });
  doc.registerFont('latin', FONT.latin);
  doc.registerFont('latinBold', FONT.latinBold);
  doc.registerFont('deva', FONT.deva);
  doc.registerFont('devaBold', FONT.devaBold);
  /** Draws one paragraph. Each run of Devanagari or Latin text gets its own font so no letter is left without a glyph (T5-09). */
  const para = (text: string, size: number, color: string, bold = false) => {
    const runs = fontRuns(text);
    if (runs.length === 0) runs.push({ deva: false, text: '' });
    runs.forEach((run, i) => {
      doc.font(run.deva ? (bold ? 'devaBold' : 'deva') : bold ? 'latinBold' : 'latin').fontSize(size).fillColor(color);
      doc.text(run.text, { width: 495, continued: i < runs.length - 1 });
    });
  };
  const line = (text: string, size = 11, bold = false) => para(text, size, '#0F172A', bold);
  const mute = (text: string) => para(text, 9.5, '#475569');
  const heading = (text: string) => {
    doc.moveDown(0.8);
    line(text, 14, true);
    doc.moveDown(0.2);
  };
  const list = (rows: string[], empty: string) => {
    if (!rows.length) return mute(empty);
    for (const r of rows) line(`• ${r}`);
  };

  const a = data.account;
  line('Ayoreni summary', 20, true);
  mute(`Made on ${dateLabel(data.generatedAt)}. Only what you checked or typed in yourself. Your full data is in the data and csv folders of this file.`);

  heading('About you');
  list(
    [
      s(a.fullName) && `Name: ${a.fullName}`,
      dateLabel(s(a.dateOfBirth)) && `Date of birth: ${dateLabel(s(a.dateOfBirth))}`,
      s(a.phone) && `Phone: ${a.phone}`,
      s(a.email) && `Email: ${a.email}`,
    ].filter((x): x is string => Boolean(x)),
    'Not recorded.',
  );

  const hp = data.healthProfile;
  heading('Health details');
  list(
    [
      hp?.bloodGroup ? `Blood group: ${BLOOD[String(hp.bloodGroup)] ?? hp.bloodGroup}` : null,
      heightText(hp),
      weightText(data),
    ].filter((x): x is string => Boolean(x)),
    'Not recorded.',
  );

  heading('Allergies');
  const allergies = data.allergies.filter((x) => !x.deletedAt);
  if (!allergies.length && hp?.allergyStatus === 'NONE_KNOWN') mute('No known allergies');
  else list(allergies.map(allergyLine), 'Allergies not recorded');

  // T5-06/07: every course is in exactly one list, by the status the app shows (a stopped or finished course is Past; a
  // prescribed-only or recorded-only one is listed there as "Recorded, not taking", never as a current medicine: rule 11).
  const withStatus = data.courses.map((c) => ({ c, status: courseStatusOf(data, c) }));
  const current = withStatus.filter((x) => x.status === 'ACTIVE' || x.status === 'PAUSED');
  heading('Current medicines');
  // T1-24: "Taking" alone is wrong for a medicine that starts later or is taken only when needed.
  const currentLine = (x: (typeof current)[number]) => {
    const v = versionsOf(data, x.c.id).reduce<ReturnType<typeof versionsOf>[number] | undefined>((best, y) => (!best || y.version > best.version ? y : best), undefined);
    if (x.status !== 'ACTIVE' || !v) return courseLine(x.c, x.status);
    if (v.asNeeded) return `${courseLine(x.c, x.status)} when needed`;
    if (v.startDate > localDate(data.generatedAt, v.timeZone)) return courseLine(x.c, `Starts ${dateLabel(v.startDate)}`);
    return courseLine(x.c, x.status);
  };
  list(current.map(currentLine), 'No current medicines recorded.');
  heading('Past medicines');
  list(withStatus.filter((x) => !current.includes(x)).map((x) => courseLine(x.c, x.status)), 'None recorded.');

  heading('Conditions');
  list(
    data.conditions
      .filter((c) => !c.deletedAt && !c.mergedIntoId)
      .map((c) => join(s(c.nameAsTyped), s(c.certainty) ? String(c.certainty).toLowerCase() : null, s(c.status)?.replace(/_/g, ' ').toLowerCase(), monthYear(c.sinceYear, c.sinceMonth) && `since ${monthYear(c.sinceYear, c.sinceMonth)}`, c.isPrivate === true && 'Private')),
    'No conditions recorded.',
  );

  heading('Implants');
  list(
    data.implants
      .filter((i) => !i.deletedAt)
      .map((i) => join(s(i.name), s(i.bodyLocation), monthYear(i.placedYear, i.placedMonth) && `placed ${monthYear(i.placedYear, i.placedMonth)}`, i.removalReason ? 'removed' : null)),
    'No implants recorded.',
  );

  heading('Emergency contact');
  const ec = data.emergencyContact;
  if (ec && (ec.name || ec.phoneE164)) line(join(s(ec.name), s(ec.relationship), s(ec.phoneE164)));
  else mute('Not recorded.');

  heading('Records');
  list(
    data.records
      // Rule 10: only records the person saved. An unsaved upload has nothing checked (it is still in data/).
      .filter((r) => !r.deletedAt && r.savedAt)
      // Rule 13: only the document's own date. When it is not known the line says so; the upload date is not shown as a document date.
      .map((r) => join(dateLabel(r.documentDate) ?? 'Date not known', RECORD_NOUN[r.documentType ?? ''] ?? 'Document', r.title, `${r.files.length} ${r.files.length === 1 ? 'file' : 'files'}`)),
    'No records saved.',
  );
  if (data.excludedRestrictedCount > 0) {
    doc.moveDown(0.4);
    mute('Genetic reports are not in this file. You can include them when you ask for a new file.');
  }

  return doc;
}
