import { Readable } from 'node:stream';
import archiver from 'archiver';
import { mostSevere } from '../../health-profile/allergy-matcher.js';
import type { ExportData, ExportFile } from './collect.js';
import { buildSummaryPdf, courseLine, courseStatusOf, dateLabel } from './summary-pdf.js';
import { toLocalIso, withLocalTimes } from './local-time.js';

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

/** G12: a year and month with the month zero-padded ("2024-03"), or just the year. */
const partialDate = (year: unknown, month: unknown): string => {
  if (!year) return '';
  return month ? `${year}-${String(month).padStart(2, '0')}` : String(year);
};
const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v.slice(0, 10) : null);

export function csvFiles(d: ExportData): Record<string, string> {
  const live = <T extends Record<string, unknown>>(rows: T[]) => rows.filter((r) => !r.deletedAt);
  const local = (v: unknown): string => {
    const date = v instanceof Date ? v : typeof v === 'string' && /T.*Z$/.test(v) ? new Date(v) : null;
    return date && !isNaN(date.getTime()) ? toLocalIso(date, d.timeZone) : '';
  };
  const courseName = new Map(d.courses.map((c) => [String(c.id), String(c.nameAsWritten)]));
  return {
    'medicines.csv': csv(
      ['id', 'name_as_written', 'normalized_name', 'strength', 'form', 'amount_per_dose', 'status', 'kind', 'summary', 'created_at_utc', 'created_at_local', 'stored_status'],
      // T5-07: `status` is what the app shows (a course past its end date is COMPLETED); `stored_status` is the row as stored.
      d.courses.map((c) => {
        const status = courseStatusOf(d, c);
        return [c.id, c.nameAsWritten, c.normalizedMedicineName, c.strength, c.form, c.amountPerDose, status, c.kind, courseLine(c, status), c.createdAt, local(c.createdAt), c.status];
      }),
    ),
    // Rule 15: only entries the person recorded. Rule 13: a time is given only when the person gave one (T5-16): an approximate
    // or day-only dose has its range and precision instead, and a skipped or missed dose has no taken time.
    'doses.csv': csv(
      ['id', 'medicine_id', 'medicine', 'status', 'scheduled_date', 'scheduled_time', 'taken_or_recorded_at_utc', 'taken_or_recorded_at_local', 'skip_reason', 'precision', 'approximate', 'range_from', 'range_to', 'time_known', 'saved_at_utc', 'saved_at_local'],
      d.doses.map((x) => {
        const exact = x.status === 'taken' && x.actualAt !== null && x.actualAt !== undefined && (x.precision === undefined || x.precision === 'exact');
        return [x.id, x.courseId, courseName.get(String(x.courseId)) ?? '', x.status, day(x.scheduledDate), x.scheduledTime, exact ? x.actualAt : '', exact ? local(x.actualAt) : '', x.skipReason, x.precision ?? 'exact', x.approximate === true ? 'yes' : 'no', day(x.rangeFrom), day(x.rangeTo), exact ? 'yes' : 'no', x.createdAt, local(x.createdAt)];
      }),
    ),
    'measurements.csv': csv(
      ['id', 'type', 'other_name', 'value', 'unit', 'pulse', 'taken_at_utc', 'taken_at_local', 'context', 'notes', 'time_known', 'taken_on'],
      live(d.measurements).map((m) => {
        const known = m.timeKnown !== false;
        return [m.id, m.type, m.otherName, m.valueText, m.unit, m.pulseText, known ? m.takenAt : '', known ? local(m.takenAt) : '', m.context, m.notes, known ? 'yes' : 'no', day(m.takenAt)];
      }),
    ),
    'allergies.csv': csv(
      ['id', 'allergen_as_typed', 'matched_name', 'category', 'reaction', 'severity', 'certainty', 'notes', 'created_at_utc', 'created_at_local', 'most_severe'],
      live(d.allergies).map((a) => [a.id, a.allergenAsTyped, a.matchedName, a.category, a.reaction, a.severity, a.certainty, a.notes, a.createdAt, local(a.createdAt), mostSevere(a as unknown as Parameters<typeof mostSevere>[0])]),
    ),
    'conditions.csv': csv(
      ['id', 'name_as_typed', 'matched_name', 'status', 'certainty', 'since', 'until', 'private', 'notes'],
      live(d.conditions)
        .filter((c) => !c.mergedIntoId)
        .map((c) => [c.id, c.nameAsTyped, c.matchedName, c.status, c.certainty, partialDate(c.sinceYear, c.sinceMonth), partialDate(c.untilYear, c.untilMonth), c.isPrivate ? 'yes' : 'no', c.notes]),
    ),
    'implants.csv': csv(
      ['id', 'name', 'kind', 'body_location', 'placed', 'hospital', 'brand_model', 'serial_number', 'removed', 'notes'],
      live(d.implants).map((i) => [i.id, i.name, i.kind, i.bodyLocation, partialDate(i.placedYear, i.placedMonth), i.hospital, i.brandModel, i.serialNumber, partialDate(i.removedYear, i.removedMonth), i.notes]),
    ),
    'records.csv': csv(
      ['id', 'document_type', 'title', 'document_date', 'saved_at_utc', 'saved_at_local', 'created_at_utc', 'created_at_local', 'deleted_at_utc', 'files'],
      d.records.map((r) => [r.id, r.documentType, r.title, r.documentDate, r.savedAt, local(r.savedAt), r.createdAt, local(r.createdAt), r.deletedAt, r.files.join(' ')]),
    ),
  };
}

export function readme(d: ExportData): string {
  const lines = [
    'Your Ayoreni data',
    `Made on ${dateLabel(d.generatedAt)}.`,
    ...(d.isDependentProfile ? ['', 'This file is about the person whose profile it is. It does not include the account of the person who manages the profile.'] : []),
    '',
    'What is in this file',
    '- summary.pdf: a readable summary of what you checked or typed in yourself.',
    '- data/: what you added or confirmed, and what Ayoreni keeps about your use of the app, as JSON files a computer can read.',
    '  data/README-fields.txt explains every file and field. data/processing.json lists who Ayoreni shared data with.',
    '- csv/: medicines, doses, measurements, allergies, conditions, implants and records as tables for a spreadsheet.',
    '- files/: your original photos and PDFs, one folder per record, named by date and type. A record made by splitting a PDF',
    '  names the file it was cut from and the page range, in data/records.json ("pages").',
    '',
    'Not in this file: the log of security events (sign-ins and similar), which phone read which notification, the list of',
    'earlier download files, and the secrets that protect your account.',
    '',
    'What "checked by you" means',
    'When Ayoreni reads a document, what it reads is only a draft until you check it. Records keep what you checked',
    'under "checked". Anything you have not checked yet is under "notChecked", labelled "Read from your document. Not',
    'checked by you". It is included because it is data we store about you. It never appears in summary.pdf or the',
    'csv tables. For each field, "detail" shows what the AI read, what you typed, and the earlier values.',
    '',
    'Times',
    `Times in JSON files end in Z, which is UTC. Next to each one is the same moment in your time zone (${d.timeZone}), in a field ending "Local".`,
    'CSV files have a _utc and a _local column. Calendar dates (such as a document date) have no time of day.',
    'Values are exactly as you typed them. Ayoreni does not convert units.',
    '',
    'Deleted items',
    'JSON files include items you deleted that Ayoreni still holds, with "deletedAt". Deleted items are removed for good after',
    'the waiting period shown in the app. CSV files leave deleted items out.',
    '',
    'Doses',
    'Only the doses you recorded (taken, skipped and so on) are included. Ayoreni does not make up a status for a dose',
    'you did not record.',
    '',
    d.includeGenetic
      ? 'Genetic reports are included, as you asked.'
      : d.excludedRestrictedCount > 0
        ? `${d.excludedRestrictedCount} genetic ${d.excludedRestrictedCount === 1 ? 'report was' : 'reports were'} not included. A PDF that one of them was cut from is left out whole. Ask for a new file with them switched on.`
        : 'Genetic reports are not included. You can include them when you ask for a new file. You have none saved now.',
    '',
    'Keep this file safe. It holds your health information. Once it is saved or shared, Ayoreni cannot protect it.',
  ];
  return lines.join('\r\n') + '\r\n';
}

/** G13: what every data file and field means. Plain text, kept next to the data. */
export function fieldDictionary(): string {
  return [
    'Ayoreni data files: what they hold',
    '',
    'General',
    '- Every row has an id (a random identifier). Ids link files together, for example doses.json "courseId" points to an id in medicines.json.',
    '- Times: "xxxAt" is UTC. "xxxAtLocal" is the same moment in your time zone (see export-info.json). Dates are YYYY-MM-DD.',
    '- Partial dates: "Year" and "Month" fields are what you typed. A missing month means you did not give one.',
    '- deletedAt: you deleted this item. It is still held until the waiting period ends.',
    '',
    'export-info.json: when the file was made, your time zone, whether genetic reports are included and how many were left out.',
    'account.json: your name, date of birth, gender, contact, phone, and the account state (ACTIVE, DEACTIVATED, PENDING_DELETION),',
    '  with deletionRequestedAt and purgeAfter when you asked for deletion.',
    'consents.json: each consent given or withdrawn: kind, version of the text, action (GRANTED or WITHDRAWN), time, and the SHA-256 and language of the text agreed to.',
    'devices.json: phones signed in to your account. Not included: install identifiers and push tokens.',
    'health-profile.json: current values (height in cm, weight in kg, blood group such as A_POS) and the history of changes.',
    'allergies.json: certainty is one of SUSPECTED or CONFIRMED; severity and category as you chose.',
    'implants.json, emergency-contact.json, emergency-card-settings.json: as you entered them.',
    'records.json: your saved documents.',
    '  checked: values you checked. notChecked: what was read but not checked by you.',
    '  detail per field: asWritten (the text on the page), readByAi (the value the AI read), yourValue (what you typed),',
    '  source (read, edited, unable, not_on_document), unclear, history (earlier values).',
    '  reading: which AI provider read the record and when. earlierReadings: older readings replaced when the type changed.',
    '  pages: each page, its file, the name the file had when you added it (originalFileName), and for a split record the',
    '  page range (pdfPageFrom to pdfPageTo) of the larger file.',
    '  checkReminderAt: the reminder to finish checking. previousVersionId: the record this is an updated copy of.',
    'medicines.json: courses (nameAsWritten is what the document or you wrote; normalizedMedicineName is a matched name),',
    '  scheduleVersions (timesOfDay are clock times in timeZone), courseEvents and detailHistory.',
    'prescriptions.json: prescriptions and their lines. isActiveMedication is false for a past prescription.',
    'plan-tasks.json: tests and follow-ups you added to your plan. status is planned or cancelled. Nothing here is booked or done.',
    'reconcile.json: what you decided for each line of a saved record (decision, current use, whether checked with a doctor).',
    'doses.json: only the doses you recorded. status is what you chose. Doses you did not record are not listed.',
    'measurements.json: values and units exactly as you entered them. labTestLinks connect lab tests to records.',
    'conditions.json: certainty is how sure you said you were; isPrivate marks conditions hidden from managers. wordings are',
    '  the words your documents used; dismissedSuggestions are suggestions from documents you dismissed.',
    'timeline-events.json: entries of the first version of the timeline, when any are still stored.',
    'notifications.json: the notices Ayoreni made for you (type, times, record or medicine ids). Not their text.',
    'access.json: managers (who can manage this profile), events (dated consent receipts; "by" is you, the manager or someone else),',
    '  managing (profiles you manage: name, role, level, status), invitesSent, blockedNumbers and handovers (numbers are masked).',
    'account-pauses.json: the periods your account was paused.',
    'processing.json: the services Ayoreni uses to hold or process your data, and the dates of AI readings.',
    'Roles: MANAGER or GUARDIAN. Access levels: FULL or VIEW. Alert levels: ALL, CRITICAL_ONLY or NONE.',
    '',
  ].join('\r\n');
}

/** Data files, one per kind (D8). */
export function jsonFiles(rawData: ExportData): Record<string, unknown> {
  const d = withLocalTimes(rawData, rawData.timeZone);
  const files: Record<string, unknown> = {
    'export-info.json': {
      generatedAt: rawData.generatedAt.toISOString(),
      generatedAtLocal: toLocalIso(rawData.generatedAt, rawData.timeZone),
      timeZone: rawData.timeZone,
      includeGenetic: rawData.includeGenetic,
      geneticRecordsLeftOut: rawData.excludedRestrictedCount,
    },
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
    'conditions.json': { conditions: d.conditions, links: d.conditionLinks, history: d.conditionHistory, merges: d.conditionMerges, wordings: d.conditionWordings, dismissedSuggestions: d.dismissedSuggestions },
    'timeline-events.json': d.timelineEvents,
    'notifications.json': d.notifications,
    'access.json': d.access,
    'account-pauses.json': d.accountPauses,
    'prescriptions.json': d.prescriptions,
    'plan-tasks.json': d.planTasks,
    'reconcile.json': d.reconcile,
    'processing.json': d.processing,
  };
  return files;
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
  archive.append(fieldDictionary(), { name: 'data/README-fields.txt' });
  for (const [name, text] of Object.entries(csvFiles(data))) archive.append(text, { name: `csv/${name}` });
  for (const f of data.files) {
    const file = lazyFile(() => fetchFile(f));
    // The archive does not pick up an appended stream's error: unhandled, it would stop the whole process.
    file.on('error', (err) => archive.destroy(err));
    archive.append(file, { name: `files/${f.folder}/${f.name}`, store: true });
  }
  void archive.finalize().catch((err) => archive.destroy(err instanceof Error ? err : new Error('zip failed')));
  return archive;
}
