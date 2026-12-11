import { validIsoDate } from '../ai-extraction/document-types.js';

/**
 * Dates on the medical timeline (R-TL-01, D4). A date is as precise as it was written: a day, a month or a year.
 * A partial date is never turned into a day (rule 13); it only SORTS at the start of its period.
 */
export interface DateInfo {
  /** YYYY-MM-DD, YYYY-MM or YYYY. */
  from: string;
  /** The end of a span (a hospital stay, a few days), in the same precision as `from`; null for one day, month or year. */
  to: string | null;
  precision: 'day' | 'month' | 'year';
  /** A recorded medicine the person dated roughly ("about 2 weeks ago"). Words like "About" belong to the app. */
  approximate: boolean;
  /** Which date it is: 'COLLECTION', 'REPORT', 'STUDY', 'VISIT', 'ADMISSION', 'DISCHARGE', 'PROCEDURE', 'DOSE', 'DOCUMENT', 'COURSE', 'SINCE', 'UNTIL', 'WHEN'. Never an upload date. */
  basis: string;
}

export const precisionOf = (v: string): DateInfo['precision'] => (v.length === 4 ? 'year' : v.length === 7 ? 'month' : 'day');

/** A checked, real date as written: a full day, or a month or a year on its own. Anything else is null. */
export function writtenDate(value: string | null | undefined): string | null {
  if (!value) return null;
  return validIsoDate(value.trim(), true);
}

export function dateInfo(from: string, basis: string, opts: { to?: string | null; approximate?: boolean } = {}): DateInfo {
  const precision = precisionOf(from);
  const to = opts.to && opts.to !== from && precisionOf(opts.to) === precision && opts.to > from ? opts.to : null;
  return { from, to, precision, approximate: opts.approximate === true, basis };
}

/** The first day of the period, for sorting only. */
export function sortDay(d: DateInfo): string {
  return d.precision === 'year' ? `${d.from}-01-01` : d.precision === 'month' ? `${d.from}-01` : d.from;
}

export const yearOf = (d: DateInfo): number => Number(d.from.slice(0, 4));
