/**
 * Pure rules of S-RX-04 (Plan v2 Phase 7): how a prescription line is matched to the person's courses, which labels it
 * carries (D2, safety first), what the person may decide for it and what Sheet U must ask. No database and no clock,
 * so the rules are easy to test and nothing here can write.
 *
 * Nothing here decides treatment. Matching is by the name as written (D1): there is no drug database, so a brand or
 * an ingredient is never guessed. A value that is missing or unverified stays that way: it is never filled in, expanded
 * or converted (rules 12, 13), and a comparison that cannot be made says "unknown", never "same".
 */

import { foldText, hasLetter } from '../text/fold.js';

export type Decision =
  | 'link'
  | 'keep_existing'
  | 'track'
  | 'change'
  | 'restart'
  | 'new_course'
  | 'record_only'
  | 'decide_later'
  | 'stop'
  | 'pause'
  | 'add_to_plan';

/** Decisions that change something the person tracks (they need the line's basis, and are rechecked). */
export const EFFECT_DECISIONS: ReadonlySet<Decision> = new Set(['link', 'track', 'change', 'restart', 'new_course', 'stop', 'pause']);
/** Decisions that leave the line undecided or untouched (they can be changed again). */
export const OPEN_DECISIONS: ReadonlySet<Decision> = new Set(['decide_later', 'keep_existing']);

export type LabelCode =
  | 'reaction_on_record'
  | 'instructions_disagree'
  | 'different_instructions_other_doctor'
  | 'needs_careful_review'
  | 'dose_different'
  | 'timing_different'
  | 'changing_dose'
  | 'paused_earlier'
  | 'stopped_or_completed_earlier'
  | 'older_prescription'
  | 'several_instructions'
  | 'as_needed'
  | 'prescribed_not_given_yet'
  | 'already_tracked'
  | 'new'
  | 'matching_unavailable'
  | 'summary_says_stop'
  | 'summary_says_hold';

/** Safety labels come first, then the ordinary ones (S-RX-04 section 5). */
const LABEL_ORDER: readonly LabelCode[] = [
  'reaction_on_record',
  'instructions_disagree',
  'different_instructions_other_doctor',
  'matching_unavailable',
  'needs_careful_review',
  'dose_different',
  'timing_different',
  'changing_dose',
  'summary_says_stop',
  'summary_says_hold',
  'paused_earlier',
  'stopped_or_completed_earlier',
  'older_prescription',
  'several_instructions',
  'as_needed',
  'prescribed_not_given_yet',
  'already_tracked',
  'new',
];
const SAFETY: ReadonlySet<LabelCode> = new Set(['reaction_on_record', 'instructions_disagree', 'different_instructions_other_doctor', 'matching_unavailable']);

export interface Label {
  code: LabelCode;
  kind: 'safety' | 'status';
  [extra: string]: unknown;
}

export function sortLabels(labels: Label[]): Label[] {
  return [...labels].sort((a, b) => LABEL_ORDER.indexOf(a.code) - LABEL_ORDER.indexOf(b.code));
}
export const isSafety = (code: LabelCode): boolean => SAFETY.has(code);

// ------------------------------------------------------------------------------------------------ folding

/** Case, accents, spacing and punctuation folded away (D1). "Testmed-A  500" and "testmed a 500" are the same name. */
export function foldName(text: string): string {
  return foldText(text);
}

const compact = (text: string): string => foldName(text).replace(/ /g, '');

const EXTENDED = /\b(sr|xr|er|cr|mr|xl|retard|extended|sustained|modified|controlled|slow|prolonged)\b/;
const IMMEDIATE = /\b(ir|immediate)\b/;
const RELEASE_WORDS = /\b(sr|xr|er|cr|mr|xl|ir|retard|extended|sustained|modified|controlled|slow|prolonged|immediate|release)\b/g;

/** Immediate or extended release, from the words on the document; null when it does not say (never guessed). */
export function releaseOf(...texts: Array<string | null | undefined>): 'extended' | 'immediate' | null {
  const t = foldName(texts.filter(Boolean).join(' '));
  if (EXTENDED.test(t)) return 'extended';
  if (IMMEDIATE.test(t)) return 'immediate';
  return null;
}

/** The name used to match: folded, with release words set aside so they are compared on their own (never "linked by name"). */
export function matchKey(name: string): string {
  const key = foldName(name).replace(RELEASE_WORDS, ' ').replace(/\s+/g, ' ').trim();
  // T5-14: a key with no letter (only a strength) is no key, so two different medicines never share "500".
  return hasLetter(key) ? key : '';
}

// ------------------------------------------------------------------------------------------------ reading a line

/** How often, as a count of doses a day, only for wording that says it plainly. Anything else is null: it is never guessed. */
export function dosesPerDay(frequency: string | null | undefined): number | null {
  if (!frequency) return null;
  const t = foldName(frequency);
  if (!t) return null;
  const dash = frequency.trim().match(/^([0-9½¼]+)\s*-\s*([0-9½¼]+)(?:\s*-\s*([0-9½¼]+))?(?:\s*-\s*([0-9½¼]+))?$/);
  if (dash) return dash.slice(1).filter((x) => x !== undefined && x !== '0').length;
  if (/\b(once|od|qd|one time|1 time|1x)\b/.test(t) && !/\b(week|weekly|month|monthly|alternate|every other)\b/.test(t)) return 1;
  if (/\b(twice|bd|bid|two times|2 times|2x)\b/.test(t) && !/\b(week|weekly|month)\b/.test(t)) return 2;
  if (/\b(thrice|tds|tid|three times|3 times|3x)\b/.test(t) && !/\b(week|weekly|month)\b/.test(t)) return 3;
  if (/\b(qid|qds|four times|4 times|4x)\b/.test(t) && !/\b(week|weekly|month)\b/.test(t)) return 4;
  return null;
}

const AS_NEEDED_TEXT = /\b(prn|sos|as needed|when needed|if needed|if required|when required|as required)\b/;
const NO = /^(no|false|0|n)$/i;
export function isAsNeeded(asNeededField: string | null | undefined, frequency: string | null | undefined): boolean {
  if (asNeededField && asNeededField.trim() && !NO.test(asNeededField.trim())) return true;
  return frequency ? AS_NEEDED_TEXT.test(foldName(frequency)) : false;
}

const TAPER = /\b(taper\w*|step down|step up|stepdown|stepup|then|followed by|gradually|reduce|reducing|increase|increasing|stage|stages)\b/;
/** Taper or stages, from the words on the document (OPEN-2: not supported here). Wording that might be one counts as one. */
export function looksLikeTaper(...texts: Array<string | null | undefined>): boolean {
  return TAPER.test(foldName(texts.filter(Boolean).join(' ')));
}

const INJECTION = /\b(inj|injection|injectable|vaccine|vaccination|subcutaneous|intramuscular|intravenous|syringe|iv|im|sc)\b/;
/** An injection or a vaccine is "Prescribed, not given yet": a separate item type, not a course (RX-MAT-19). */
export function looksLikeInjection(...texts: Array<string | null | undefined>): boolean {
  return INJECTION.test(foldName(texts.filter(Boolean).join(' ')));
}

// ------------------------------------------------------------------------------------------------ stop and hold lines

export interface ChangeInstruction {
  action: 'stop' | 'hold';
  /** The medicine words after the verb, as written. */
  medicine: string;
}

/** Bullets, dashes, tick boxes and list numbers or letters printed before a line ("- ", "• ", "1. ", "(a) "). */
const LIST_MARKER = /^(?:\s*(?:[-–—−•●▪■◦‣⁃·*>→➤✓✔☐□]+|\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})\)|(?:\d{1,2}|[a-z]|[ivx]{1,4})[.)](?=\s)))+\s*/i;
const CHANGE = /^\s*(?:please\s+)?(stop|discontinue|withhold|hold|do not (?:take|continue|give))(?:\s*:\s*|\s+[-–—]\s*|\s+)(?:taking\s+)?(.+?)\s*$/i;
/** "Testmed C - Stop", "Testmed C: hold": the verb printed after the medicine, set apart by a dash or colon. */
const TRAILING_CHANGE = /^\s*(.+?)(?:\s*:|\s+[-–—])\s*(stop|discontinue|withhold|hold)\s*[.!]?\s*$/i;
const CUT = /\s+(?:until|till|if|when|for|and|but|after|before|while|during)\b|[,;.(]|\s[-–—]\s/i;

/** "Stop Aspirin" or "Hold Metformin until review": explicit instructions only. The wording stays as written. */
export function parseChange(text: string | null | undefined): ChangeInstruction | null {
  if (!text) return null;
  const line = text.replace(LIST_MARKER, '');
  const leading = line.match(CHANGE);
  const trailing = leading ? null : line.match(TRAILING_CHANGE);
  if (!leading && !trailing) return null;
  const rest = leading ? leading[2]! : trailing![1]!;
  const cut = rest.search(CUT);
  const medicine = (cut > 0 ? rest.slice(0, cut) : rest).replace(/^(tab|tablet|cap|capsule|inj|syrup)\.?\s+/i, '').trim();
  if (!medicine || foldName(medicine).length < 3) return null;
  const verb = (leading ? leading[1]! : trailing![2]!).toLowerCase();
  return { action: verb === 'hold' || verb === 'withhold' ? 'hold' : 'stop', medicine };
}

/**
 * Whether a stop or hold line means this medicine line. Its words may carry the strength ("Testmed T 5 mg"), which is
 * set aside. Only used to block tracking and to say the document disagrees with itself, never to link or stop anything.
 */
export function sameMedicine(changeMedicine: string, lineName: string): boolean {
  const bare = (t: string) => matchKey(t.replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|µg|g|ml|iu|units?|%)(?![a-z])/gi, ' ').replace(/\b(?:tab|tablets?|cap|capsules?|syrup|inj)\b\.?/gi, ' '));
  const key = matchKey(lineName);
  return key !== '' && (matchKey(changeMedicine) === key || bare(changeMedicine) === bare(lineName));
}

/** An instructions field that is only the verb ("Stop", "Hold this"). "Stop if rash" or "Stop after 5 days" are not. */
const BARE_VERB = /^\s*(stop|stopped|discontinue|discontinued|withhold|hold)(?:\s+(?:this|it|now|immediately))?\s*[.!]*\s*$/i;
/** The same printed line also says to take something: it is not only a stop line. */
const ALSO_TAKE = /\b(start|restart|resume|continue|change to|switch to|replace with|increase|reduce|then take)\b/i;

export interface StopLine extends ChangeInstruction {
  /** The line also says to start or continue something, so it stays a medicine line and is marked as disagreeing. */
  mixed: boolean;
}

/**
 * Whether a line of a medicines list is really a stop or hold instruction (R2-N1): from the name as read, the printed
 * line, or an instructions field that is only the verb. The verb has to be about this medicine.
 */
export function medicineStopLine(name: string | null, instructions: string | null, line: string | null): StopLine | null {
  const own = parseChange(name);
  if (own) return { ...own, mixed: ALSO_TAKE.test(line ?? '') };
  if (!name) return null;
  const printed = [parseChange(line), parseChange(instructions)].find((c) => c && sameMedicine(c.medicine, name));
  if (printed) return { action: printed.action, medicine: name, mixed: ALSO_TAKE.test(`${line ?? ''} ${instructions ?? ''}`) };
  const bare = instructions?.match(BARE_VERB);
  if (!bare) return null;
  const verb = bare[1]!.toLowerCase();
  return { action: verb === 'hold' || verb === 'withhold' ? 'hold' : 'stop', medicine: name, mixed: ALSO_TAKE.test(line ?? '') };
}

// ------------------------------------------------------------------------------------------------ comparison

export type FieldState = 'same' | 'different' | 'unknown';

export interface LineRegimen {
  name: string;
  strength: string | null;
  form: string | null;
  amount: string | null;
  frequency: string | null;
  route: string | null;
  asNeeded: boolean;
  release: 'extended' | 'immediate' | null;
}

export interface CourseRegimen {
  name: string;
  strength: string | null;
  form: string | null;
  amount: string | null;
  route: string | null;
  asNeeded: boolean | null;
  /** Doses a day when the schedule is a plain daily one; null for weekdays, every few days or hours. */
  dosesPerDay: number | null;
  /** True when the schedule repeats daily (so doses a day is comparable). */
  plainDaily: boolean;
}

const textState = (line: string | null, course: string | null): FieldState => {
  if (!line || !course) return 'unknown';
  return compact(line) === compact(course) ? 'same' : 'different';
};

export interface ComparisonRow {
  key: 'strength' | 'form' | 'amount' | 'route' | 'release' | 'frequency';
  state: FieldState;
}

/** Row by row: same, different, or unknown when either side does not say. Different never means "wrong". */
export function compareRegimen(line: LineRegimen, course: CourseRegimen): ComparisonRow[] {
  const rows: ComparisonRow[] = [
    { key: 'strength', state: textState(line.strength, course.strength) },
    { key: 'form', state: textState(line.form, course.form) },
    { key: 'amount', state: textState(line.amount, course.amount) },
    { key: 'route', state: textState(line.route, course.route) },
  ];
  const courseRelease = releaseOf(course.name, course.form);
  rows.push({ key: 'release', state: line.release === null && courseRelease === null ? 'unknown' : line.release === courseRelease ? 'same' : 'different' });
  let frequency: FieldState = 'unknown';
  if (course.asNeeded !== null && line.asNeeded !== course.asNeeded) frequency = 'different';
  else if (line.asNeeded && course.asNeeded) frequency = 'same';
  else {
    const n = dosesPerDay(line.frequency);
    if (n !== null && course.plainDaily && course.dosesPerDay !== null) frequency = n === course.dosesPerDay ? 'same' : 'different';
  }
  rows.push({ key: 'frequency', state: frequency });
  return rows;
}

/** Labels that follow from a comparison with the course the line matches. */
export function comparisonLabels(rows: readonly ComparisonRow[]): LabelCode[] {
  const st = (k: ComparisonRow['key']) => rows.find((r) => r.key === k)!.state;
  const out: LabelCode[] = [];
  if (st('strength') === 'different' || st('amount') === 'different') out.push('dose_different');
  if (st('frequency') === 'different') out.push('timing_different');
  if (st('form') === 'different' || st('route') === 'different' || st('release') === 'different') out.push('needs_careful_review');
  if (out.length === 0) {
    // Nothing differs. "Already tracked" only when what matters is verified the same; otherwise it needs a careful look.
    const sure = st('strength') === 'same' && st('amount') === 'same' && st('frequency') === 'same' && st('form') !== 'different';
    out.push(sure ? 'already_tracked' : 'needs_careful_review');
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ what may be decided

export interface DecisionFacts {
  /** The line is a medicine line (not a stop/hold instruction or a test). */
  kind: 'medicine' | 'change' | 'test';
  labels: readonly LabelCode[];
  /** The person's live (active or paused) courses that match by name exist. */
  hasLiveMatch: boolean;
  /** An active or paused matching course exists, in that order of preference. */
  primary: 'none' | 'active' | 'paused' | 'finished';
  /** Matching worked. */
  matchingOk: boolean;
  /** The person tracks (active or paused) some medicine they could say this line is, whatever its name. */
  hasTracked?: boolean;
}

/**
 * The decisions the person may choose for a line, from its labels (nothing is preselected; this is only the menu).
 * Safety labels cut the menu down to Record Only and Decide Later, as the spec says: a reaction on record or a
 * changing-dose schedule can never be tracked from here (OPEN-1, OPEN-2), and with matching unavailable nothing may
 * be linked, changed or tracked on a guess.
 */
export function allowedDecisions(f: DecisionFacts): Decision[] {
  if (f.kind === 'test') return ['add_to_plan', 'record_only', 'decide_later'];
  if (f.kind === 'change') {
    if (f.labels.includes('matching_unavailable')) return ['keep_existing', 'decide_later'];
    const stopOrPause: Decision = f.labels.includes('summary_says_hold') ? 'pause' : 'stop';
    return [stopOrPause, 'keep_existing', 'record_only', 'decide_later'];
  }
  const limited: Decision[] = ['record_only', 'decide_later'];
  if (!f.matchingOk || f.labels.includes('matching_unavailable')) return limited;
  // The same document says to take it and to stop or hold it: nothing is tracked until the person resolves that.
  if (f.labels.includes('instructions_disagree')) return limited;
  if (f.labels.includes('reaction_on_record') || f.labels.includes('changing_dose')) return limited;
  if (f.labels.includes('prescribed_not_given_yet')) return ['add_to_plan', 'record_only', 'decide_later'];

  let menu: Decision[];
  switch (f.primary) {
    case 'active':
      menu = f.labels.includes('already_tracked')
        ? ['link', 'keep_existing', 'record_only', 'decide_later']
        : ['keep_existing', 'change', 'record_only', 'decide_later'];
      break;
    case 'paused':
      menu = ['restart', 'keep_existing', 'record_only', 'decide_later'];
      break;
    case 'finished':
      menu = ['new_course', 'record_only', 'decide_later'];
      break;
    default:
      menu = ['track', 'record_only', 'decide_later'];
  }
  // An older prescription can be kept in the record or tracked only when nothing is tracked under that name.
  if (f.labels.includes('older_prescription')) {
    menu = menu.filter((d) => d !== 'change' && d !== 'restart' && d !== 'new_course' && d !== 'link');
    if (f.primary === 'none' && !menu.includes('track')) menu.unshift('track');
  }
  // Nothing matched by name: the person may still say it is one they track ("This is the same as..."). Linking changes
  // nothing on that medicine; which one is theirs to choose.
  if (f.primary === 'none' && f.hasTracked) menu.splice(1, 0, 'link');
  // The person's other doctor disagrees with what they track: no change until they say they checked (enforced on confirm).
  if (f.labels.includes('different_instructions_other_doctor') && !menu.includes('keep_existing')) menu.splice(1, 0, 'keep_existing');
  return menu;
}

/** A track, new course or restart is only ever offered when the person says they are taking it now (Sheet U, D4). */
export function needsCurrentUse(f: { labels: readonly LabelCode[]; primary: DecisionFacts['primary'] }): boolean {
  if (f.labels.includes('older_prescription')) return true;
  return f.primary === 'none' || f.primary === 'finished';
}
