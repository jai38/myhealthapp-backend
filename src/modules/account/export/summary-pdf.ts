import PDFDocument from 'pdfkit';
import type { ExportData } from './collect.js';

/**
 * Plan v2 Phase 10 D8: `summary.pdf`, a readable summary of what the person checked or typed in. Phase 9 D1 rules apply:
 * no judgements, no bands, no trend words, and nothing from `notChecked` (rule 10). Its medicine wording is on the same
 * clinical sign-off item as the emergency card (P9 O1, lead answer 11).
 *
 * Names may be in Hindi, so Noto Sans and Noto Sans Devanagari (SIL Open Font License) are bundled through
 * @fontsource and picked per line.
 */
const FONT = {
  latin: require.resolve('@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff'),
  latinBold: require.resolve('@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff'),
  deva: require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-400-normal.woff'),
  devaBold: require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-700-normal.woff'),
};
const DEVANAGARI = /[ऀ-ॿ]/;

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

export function courseLine(c: Record<string, unknown>): string {
  const status: Record<string, string> = { ACTIVE: 'Taking', PAUSED: 'Paused', STOPPED: 'Stopped', COMPLETED: 'Finished' };
  return join(
    [s(c.nameAsWritten), s(c.strength), s(c.form)].filter(Boolean).join(' '),
    s(c.amountPerDose),
    status[String(c.status)] ?? s(c.status),
  );
}

export function buildSummaryPdf(data: ExportData): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: 'Ayoreni summary', Producer: 'Ayoreni' } });
  doc.registerFont('latin', FONT.latin);
  doc.registerFont('latinBold', FONT.latinBold);
  doc.registerFont('deva', FONT.deva);
  doc.registerFont('devaBold', FONT.devaBold);
  const font = (text: string, bold = false) => doc.font(DEVANAGARI.test(text) ? (bold ? 'devaBold' : 'deva') : bold ? 'latinBold' : 'latin');

  const line = (text: string, size = 11, bold = false) => {
    font(text, bold).fontSize(size).fillColor('#0F172A').text(text, { width: 495 });
  };
  const mute = (text: string) => {
    font(text).fontSize(9.5).fillColor('#475569').text(text, { width: 495 });
  };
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
      hp?.heightCm ? `Height: ${Number(hp.heightCm).toFixed(1)} cm` : null,
      hp?.weightKg ? `Weight: ${Number(hp.weightKg).toFixed(1)} kg` : null,
    ].filter((x): x is string => Boolean(x)),
    'Not recorded.',
  );

  heading('Allergies');
  const allergies = data.allergies.filter((x) => !x.deletedAt);
  if (!allergies.length && hp?.allergyStatus === 'NONE_KNOWN') mute('No known allergies');
  else list(allergies.map((x) => join(s(x.allergenAsTyped), s(x.reaction), s(x.severity)?.toLowerCase())), 'Allergies not recorded');

  heading('Current medicines');
  list(data.courses.filter((c) => c.status === 'ACTIVE' || c.status === 'PAUSED').map(courseLine), 'No current medicines recorded.');
  heading('Past medicines');
  list(data.courses.filter((c) => c.status === 'STOPPED' || c.status === 'COMPLETED').map(courseLine), 'None recorded.');

  heading('Conditions');
  list(
    data.conditions
      .filter((c) => !c.deletedAt && !c.mergedIntoId)
      .map((c) => join(s(c.nameAsTyped), s(c.status)?.toLowerCase(), monthYear(c.sinceYear, c.sinceMonth) && `since ${monthYear(c.sinceYear, c.sinceMonth)}`, c.isPrivate === true && 'Private')),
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
      .filter((r) => !r.deletedAt)
      .map((r) => join(dateLabel(r.documentDate ?? r.createdAt), RECORD_NOUN[r.documentType ?? ''] ?? 'Document', r.title, `${r.files.length} ${r.files.length === 1 ? 'file' : 'files'}`)),
    'No records saved.',
  );
  if (data.excludedRestrictedCount > 0) {
    doc.moveDown(0.4);
    mute('Genetic reports are not in this file. You can include them when you ask for a new file.');
  }

  return doc;
}
