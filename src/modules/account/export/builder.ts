import { Readable } from 'node:stream';
import archiver from 'archiver';
import type { ExportData, ExportFile } from './collect.js';
import { buildSummaryPdf, courseLine, dateLabel } from './summary-pdf.js';

/**
 * Plan v2 Phase 10 D8: the ZIP, built as a stream. Entries are added in order and each original file is fetched only
 * when the archiver reaches it, so at most one file is held in memory at a time.
 *
 *   README.txt · summary.pdf · data/*.json · csv/*.csv · files/<date>_<type>_<shortId>/page-NN.<ext>
 */

export type FetchFile = (file: ExportFile) => Promise<Buffer>;

/** JSON that keeps BigInt and Prisma Decimal values as plain strings or numbers. */
export function toJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) => {
      if (typeof v === 'bigint') return Number(v);
      if (v && typeof v === 'object' && typeof (v as { toFixed?: unknown }).toFixed === 'function' && (v as { constructor?: { name?: string } }).constructor?.name === 'Decimal') return String(v);
      return v;
    },
    2,
  );
}

/** One CSV cell. Formula-looking text is prefixed so a spreadsheet never runs it. */
function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? String(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function csv(headers: string[], rows: unknown[][]): string {
  return [headers, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v.slice(0, 10) : null);

export function csvFiles(d: ExportData): Record<string, string> {
  const live = <T extends Record<string, unknown>>(rows: T[]) => rows.filter((r) => !r.deletedAt);
  const courseName = new Map(d.courses.map((c) => [String(c.id), String(c.nameAsWritten)]));
  return {
    'medicines.csv': csv(
      ['id', 'name_as_written', 'normalized_name', 'strength', 'form', 'amount_per_dose', 'status', 'kind', 'summary', 'created_at'],
      d.courses.map((c) => [c.id, c.nameAsWritten, c.normalizedMedicineName, c.strength, c.form, c.amountPerDose, c.status, c.kind, courseLine(c), c.createdAt]),
    ),
    // Rule 15: only entries the person recorded.
    'doses.csv': csv(
      ['id', 'medicine_id', 'medicine', 'status', 'scheduled_date', 'scheduled_time', 'taken_or_recorded_at', 'skip_reason'],
      d.doses.map((x) => [x.id, x.courseId, courseName.get(String(x.courseId)) ?? '', x.status, day(x.scheduledDate), x.scheduledTime, x.actualAt ?? x.occurredAt, x.skipReason]),
    ),
    'measurements.csv': csv(
      ['id', 'type', 'other_name', 'value', 'unit', 'pulse', 'taken_at', 'context', 'notes'],
      live(d.measurements).map((m) => [m.id, m.type, m.otherName, m.valueText, m.unit, m.pulseText, m.takenAt, m.context, m.notes]),
    ),
    'allergies.csv': csv(
      ['id', 'allergen_as_typed', 'matched_name', 'category', 'reaction', 'severity', 'certainty', 'notes', 'created_at'],
      live(d.allergies).map((a) => [a.id, a.allergenAsTyped, a.matchedName, a.category, a.reaction, a.severity, a.certainty, a.notes, a.createdAt]),
    ),
    'conditions.csv': csv(
      ['id', 'name_as_typed', 'matched_name', 'status', 'certainty', 'since', 'until', 'private', 'notes'],
      live(d.conditions)
        .filter((c) => !c.mergedIntoId)
        .map((c) => [c.id, c.nameAsTyped, c.matchedName, c.status, c.certainty, [c.sinceYear, c.sinceMonth].filter(Boolean).join('-'), [c.untilYear, c.untilMonth].filter(Boolean).join('-'), c.isPrivate ? 'yes' : 'no', c.notes]),
    ),
    'implants.csv': csv(
      ['id', 'name', 'kind', 'body_location', 'placed', 'hospital', 'brand_model', 'serial_number', 'removed', 'notes'],
      live(d.implants).map((i) => [i.id, i.name, i.kind, i.bodyLocation, [i.placedYear, i.placedMonth].filter(Boolean).join('-'), i.hospital, i.brandModel, i.serialNumber, [i.removedYear, i.removedMonth].filter(Boolean).join('-'), i.notes]),
    ),
    'records.csv': csv(
      ['id', 'document_type', 'title', 'document_date', 'saved_at', 'created_at', 'deleted_at', 'files'],
      d.records.map((r) => [r.id, r.documentType, r.title, r.documentDate, r.savedAt, r.createdAt, r.deletedAt, r.files.join(' ')]),
    ),
  };
}

export function readme(d: ExportData): string {
  const lines = [
    'Your Ayoreni data',
    `Made on ${dateLabel(d.generatedAt)}.`,
    '',
    'What is in this file',
    '- summary.pdf: a readable summary of what you checked or typed in yourself.',
    '- data/: everything Ayoreni stores about you, as JSON files a computer can read.',
    '- csv/: medicines, doses, measurements, allergies, conditions, implants and records as tables for a spreadsheet.',
    '- files/: your original photos and PDFs, one folder per record, named by date and type.',
    '',
    'What "checked by you" means',
    'When Ayoreni reads a document, what it reads is only a draft until you check it. Records keep what you checked',
    'under "checked". Anything you have not checked yet is under "notChecked", labelled "Read from your document. Not',
    'checked by you". It is included because it is data we store about you. It never appears in summary.pdf or the',
    'csv tables.',
    '',
    'Doses',
    'Only the doses you recorded (taken, skipped and so on) are included. Ayoreni does not make up a status for a dose',
    'you did not record.',
    '',
    d.includeGenetic ? 'Genetic reports are included, as you asked.' : 'Genetic reports are not included. You can include them when you ask for a new file.',
    '',
    'Keep this file safe. It holds your health information.',
  ];
  return lines.join('\r\n') + '\r\n';
}

/** Data files, one per kind (D8). */
export function jsonFiles(d: ExportData): Record<string, unknown> {
  return {
    'account.json': d.account,
    'consents.json': d.consents,
    'devices.json': d.devices,
    'health-profile.json': { current: d.healthProfile, changes: d.healthProfileChanges },
    'allergies.json': d.allergies,
    'implants.json': d.implants,
    'emergency-contact.json': d.emergencyContact,
    'emergency-card-settings.json': d.emergencyCardSettings,
    'records.json': d.records,
    'medicines.json': { courses: d.courses, scheduleVersions: d.scheduleVersions, courseEvents: d.courseEvents, detailHistory: d.courseDetailHistory },
    'doses.json': d.doses,
    'measurements.json': { measurements: d.measurements, labTestLinks: d.labTestLinks },
    'conditions.json': { conditions: d.conditions, links: d.conditionLinks, history: d.conditionHistory, merges: d.conditionMerges },
    'notifications.json': d.notifications,
    'access.json': d.access,
    'account-pauses.json': d.accountPauses,
  };
}

/** A stream that fetches the file only when the archiver asks for its bytes. */
function lazyFile(fetch: () => Promise<Buffer>): Readable {
  let started = false;
  return new Readable({
    read() {
      if (started) return;
      started = true;
      fetch().then(
        (buf) => {
          this.push(buf);
          this.push(null);
        },
        (err) => this.destroy(err instanceof Error ? err : new Error('file read failed')),
      );
    },
  });
}

/** The whole ZIP as one readable stream. Errors (a file missing in storage) surface on the stream. */
export function buildExportZip(data: ExportData, fetchFile: FetchFile): Readable {
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.append(readme(data), { name: 'README.txt' });
  const pdf = buildSummaryPdf(data);
  archive.append(pdf as unknown as Readable, { name: 'summary.pdf' });
  pdf.end();
  for (const [name, value] of Object.entries(jsonFiles(data))) archive.append(toJson(value), { name: `data/${name}` });
  for (const [name, text] of Object.entries(csvFiles(data))) archive.append(text, { name: `csv/${name}` });
  for (const f of data.files) archive.append(lazyFile(() => fetchFile(f)), { name: `files/${f.folder}/${f.name}`, store: true });
  void archive.finalize().catch((err) => archive.destroy(err instanceof Error ? err : new Error('zip failed')));
  return archive;
}
