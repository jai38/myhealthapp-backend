import { isDocumentType } from '../ai-extraction/document-types.js';

/**
 * Phase 8 D10, D11 (NB-01 section 3): the item types behind the bell, and the plain text each one shows.
 * The text is written here from the type, the ids and a few plain parameters, so no item can name a medicine, a
 * result, a diagnosis or a value: there is nothing here to take them from. A record's own title (which the person
 * or Records chose) may appear, as in Records.
 */
export const ITEM_TYPES = [
  'record_ready',
  'record_check_reminder',
  'reading_failed',
  'reading_nothing_to_check',
  'course_ended',
  'new_phone',
  'recovery_code_used',
  'schedule_back',
  'account_restored',
  'phone_changed',
  'download_ready',
  'family_request',
  'family_access_removed',
  'family_turns_18',
  'family_claimed',
  'family_not_confirmed',
  'family_schedule_changed',
  'family_full_access_request',
  'family_emergency_shared',
  'recovery_code_changed',
] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
/**
 * Items about the profile's own login or about who may manage it. Only the owner sees and answers them: a manager's
 * feed leaves them out and any action on one is a 404 for a manager.
 */
export const OWNER_ONLY_TYPES: readonly ItemType[] = ['new_phone', 'recovery_code_used', 'phone_changed', 'account_restored', 'download_ready', 'family_request', 'family_access_removed', 'family_claimed', 'family_schedule_changed', 'family_full_access_request', 'family_emergency_shared', 'recovery_code_changed'];
export const isOwnerOnly = (type: string): boolean => (OWNER_ONLY_TYPES as readonly string[]).includes(type);

export type GroupKind = 'attention' | 'updates';

export const GROUP_OF: Record<ItemType, GroupKind> = {
  record_ready: 'attention',
  record_check_reminder: 'attention',
  reading_failed: 'attention',
  reading_nothing_to_check: 'updates',
  course_ended: 'attention',
  new_phone: 'attention',
  recovery_code_used: 'attention',
  schedule_back: 'attention',
  account_restored: 'updates',
  phone_changed: 'updates',
  download_ready: 'attention',
  family_request: 'attention',
  family_access_removed: 'updates',
  family_turns_18: 'attention',
  family_claimed: 'updates',
  family_not_confirmed: 'updates',
  family_schedule_changed: 'updates',
  family_full_access_request: 'attention',
  family_emergency_shared: 'updates',
  recovery_code_changed: 'attention',
};

export type DoneReason =
  | 'record_checked'
  | 'read_again'
  | 'reminder_removed'
  | 'course_extended'
  | 'course_finished'
  | 'course_stopped'
  | 'this_was_me'
  | 'phone_reviewed'
  | 'code_renewed'
  | 'downloaded'
  | 'expired'
  | 'answered'
  | 'dose_recorded'
  | 'handed_over';

const DONE_LABEL: Record<DoneReason, string> = {
  record_checked: 'Record checked',
  read_again: 'Read again',
  reminder_removed: 'Reminder removed',
  course_extended: 'Course extended',
  course_finished: 'Course finished',
  course_stopped: 'Course stopped',
  this_was_me: 'Phone confirmed',
  phone_reviewed: 'Phones reviewed',
  code_renewed: 'New recovery code made',
  downloaded: 'Downloaded',
  expired: 'Expired',
  answered: 'Answered',
  dose_recorded: 'Dose recorded',
  handed_over: 'Handed over',
};
export const doneLabel = (reason: string | null): string | null => (reason && reason in DONE_LABEL ? DONE_LABEL[reason as DoneReason] : reason ? 'Done' : null);

/** Where the app opens the item (NB-01 section 3, "Opens"). */
export type Opens = 'record_review' | 'record_check' | 'upload_retry' | 'course' | 'signed_in_phones' | 'recovery_code' | 'medications_scheduled' | 'profile' | 'download_data' | 'family_request' | 'family_access' | 'family_handover' | 'today' | 'emergency_card';
const OPENS: Record<ItemType, Opens> = {
  record_ready: 'record_review',
  record_check_reminder: 'record_check',
  reading_failed: 'upload_retry',
  reading_nothing_to_check: 'record_check',
  course_ended: 'course',
  new_phone: 'signed_in_phones',
  recovery_code_used: 'recovery_code',
  recovery_code_changed: 'signed_in_phones',
  schedule_back: 'medications_scheduled',
  account_restored: 'profile',
  phone_changed: 'profile',
  download_ready: 'download_data',
  family_request: 'family_request',
  family_access_removed: 'family_access',
  family_turns_18: 'family_handover',
  family_claimed: 'family_access',
  family_not_confirmed: 'today',
  family_schedule_changed: 'course',
  family_full_access_request: 'family_access',
  family_emergency_shared: 'emergency_card',
};
export const opensOf = (type: ItemType): Opens => OPENS[type];

/** The quick answers an item offers. "not_me" opens that phone's sign-out sheet in the app; the server does nothing for it. */
export const actionsOf = (type: ItemType): string[] =>
  type === 'new_phone' ? ['this_was_me', 'not_me'] : type === 'course_ended' ? ['extend', 'finished'] : type === 'family_request' || type === 'family_full_access_request' ? ['allow', 'decline'] : [];

const NOUN: Record<string, string> = {
  prescription: 'prescription',
  laboratory_report: 'lab report',
  imaging_report: 'scan report',
  consultation: 'consultation note',
  hospitalization: 'hospital record',
  vaccination: 'vaccination record',
  medical_bill: 'bill',
  genetic_report: 'genetic report',
  other_document: 'document',
};
export const nounOf = (type: unknown): string => (isDocumentType(type) ? NOUN[type]! : 'document');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "7 Dec", the day in India time (the app is India-first), from an instant. */
export function dayLabel(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  return `${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]}`;
}
/** "7 Dec" from a YYYY-MM-DD date. */
export function isoDayLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]}`;
}

export interface RecordCtx {
  title: string | null;
  createdAt: Date;
  documentDate: Date | null;
  documentType: string | null;
  isRestricted: boolean;
  savedAt: Date | null;
}
export interface DeviceCtx {
  name: string;
  model: string | null;
}
export interface RenderCtx {
  record?: RecordCtx | null;
  device?: DeviceCtx | null;
  /** The current day in India time, YYYY-MM-DD, for "today" and "yesterday". */
  today: string;
}

type Params = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function renderItem(type: ItemType, params: Params, ctx: RenderCtx): { title: string; detail: string | null } {
  const rec = ctx.record ?? null;
  // The record's own title, only when the person or Records chose one (the default title is just the date).
  // T05-07: a restricted (genetic) record is never named, by its title or its kind, exactly as Records shows it.
  const restricted = rec?.isRestricted === true || (rec?.documentType ?? params.documentType) === 'genetic_report';
  const recTitle = restricted ? 'Restricted record' : (rec?.title ?? null);
  const kindNoun = (type: unknown): string => (restricted ? 'record' : nounOf(type));
  switch (type) {
    case 'record_ready': {
      const n = num(params.count);
      const noun = kindNoun(rec?.documentType ?? params.documentType);
      const parts = [recTitle, rec ? dayLabel(rec.createdAt) : null, n !== null ? `${n} ${n === 1 ? 'item' : 'items'} to check` : null].filter(Boolean);
      return { title: `Your ${noun} is ready to check`, detail: parts.join(' · ') || null };
    }
    case 'record_check_reminder': {
      const noun = kindNoun(rec?.documentType ?? params.documentType);
      // Records shows no document date for a restricted record.
      const date = rec ? dayLabel((restricted ? null : rec.documentDate) ?? rec.createdAt) : null;
      return { title: `Finish checking your ${noun}`, detail: [recTitle, date].filter(Boolean).join(' · ') || null };
    }
    case 'reading_failed': {
      const files = str(params.fileType) === 'PDF' ? 'File' : 'Photo';
      const pages = num(params.pageCount);
      const added = str(params.uploadedAt) ? dayLabel(new Date(String(params.uploadedAt))) : null;
      const detail = [added ? `${files} added ${added}` : files, pages !== null ? `${pages} ${pages === 1 ? 'page' : 'pages'}` : null].filter(Boolean).join(' · ');
      return { title: "We couldn't read your document", detail };
    }
    case 'reading_nothing_to_check': {
      // T05-06: "saved" only once the person has saved it.
      const type = rec?.documentType ?? params.documentType;
      if (rec?.savedAt) return { title: `Your ${kindNoun(type)} is saved`, detail: null };
      if (!restricted && !isDocumentType(type)) return { title: "We couldn't tell what this document is", detail: 'Open it to check' };
      return { title: `Your ${kindNoun(type)} is not saved yet`, detail: 'Open it to check' };
    }
    case 'course_ended': {
      const end = str(params.endDate);
      const yesterday = end ? new Date(Date.parse(`${ctx.today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : null;
      const when = !end ? '' : end === ctx.today ? ' today' : end === yesterday ? ' yesterday' : ` on ${isoDayLabel(end)}`;
      return { title: `A course ended${when}`, detail: 'Still taking it?' };
    }
    case 'new_phone': {
      const label = ctx.device?.model ?? ctx.device?.name ?? str(params.deviceLabel);
      return { title: label ? `Signed in on a new phone · ${label}` : 'Signed in on a new phone', detail: "If this wasn't you, sign it out" };
    }
    case 'recovery_code_used':
      return { title: 'Your recovery code was used', detail: 'Make a new one' };
    case 'recovery_code_changed':
      return { title: params.first === true ? 'A recovery code was made' : 'Your recovery code was replaced', detail: "If this wasn't you, sign out the other phones" };
    case 'schedule_back':
      return { title: 'Your schedule is back', detail: 'Check your times' };
    case 'account_restored':
      return { title: 'Your account was restored', detail: null };
    case 'phone_changed':
      return { title: 'Phone number changed', detail: null };
    // Phase 10 D8: no counts, names or sizes. There is no push for it (Phase 8 D9).
    case 'download_ready':
      return { title: 'Your Ayoreni file is ready', detail: null };
    // Phase 12: names are plain names the person already sees in the app (never a medicine or a value); ids stay in params.
    case 'family_request': {
      const who = str(params.requesterName) ?? 'Someone';
      const detail = params.accessLevel === 'VIEW' ? 'View only' : params.role === 'GUARDIAN' ? 'As a guardian' : 'Full access';
      return { title: params.role === 'GUARDIAN' ? `${who} asks you to be a guardian` : `${who} wants to manage your profile`, detail };
    }
    case 'family_access_removed': {
      const who = str(params.name) ?? 'Someone';
      if (params.direction === 'you_were_removed') return { title: `Your access to ${who}'s profile was removed`, detail: null };
      if (params.direction === 'guardian_stopped') return { title: `${who} is no longer a guardian of ${str(params.childName) ?? 'your child'}`, detail: null };
      if (params.direction === 'declined') return { title: `${who} declined your request`, detail: null };
      return { title: `${who} stopped managing your profile`, detail: null };
    }
    case 'family_turns_18': {
      const who = str(params.name) ?? 'Your child';
      const on = str(params.on);
      return { title: on && on > ctx.today ? `${who} turns 18 on ${isoDayLabel(on)}` : `${who} turns 18`, detail: 'Hand over their profile' };
    }
    case 'family_claimed': {
      const who = str(params.name) ?? 'Your child';
      if (params.outcome === 'cancelled') return { title: `${who}'s handover was cancelled`, detail: 'Too many wrong tries' };
      if (params.outcome === 'wrong_tries') return { title: 'The handover code was entered wrongly 3 times', detail: 'Start the handover again' };
      if (params.outcome === 'account_exists') return { title: `${who} couldn't take over yet`, detail: 'That number already has an account' };
      if (params.outcome === 'ended_at_18') return { title: `${who} turned 18, so your access has ended`, detail: 'Send the invite so they can take over their profile' };
      const by = params.byYou === true ? 'You' : (str(params.byName) ?? 'A guardian');
      if (params.outcome === 'started' && params.objectionUsed === true) {
        return { title: `${by} started handing over ${who}'s profile`, detail: 'You have used your objection. It can be claimed after 24 hours' };
      }
      if (params.outcome === 'started') {
        return { title: `${by} ${params.replaced === true ? 'started again handing over' : 'started handing over'} ${who}'s profile`, detail: params.coolingOff === true ? (params.byYou === true ? 'The other guardian is told and can object for 24 hours' : 'You can object within 24 hours') : null };
      }
      if (params.outcome === 'withdrawn') return { title: `${by} cancelled ${who}'s handover`, detail: null };
      if (params.outcome === 'objected') return { title: `${by} objected to ${who}'s handover`, detail: 'The handover was cancelled' };
      return { title: `${who}'s profile was claimed`, detail: 'They can allow your access again' };
    }
    // The owner's items: a plain name and nothing about what was changed (never a medicine).
    case 'family_schedule_changed':
      return { title: `${str(params.name) ?? 'Someone'} changed a medicine schedule`, detail: null };
    case 'family_full_access_request':
      return { title: `${str(params.requesterName) ?? 'Someone'} asks for Full access`, detail: 'Allow with a code' };
    case 'family_emergency_shared':
      return { title: `${str(params.name) ?? 'Someone'} shared your Emergency card`, detail: null };
    case 'family_not_confirmed': {
      const who = str(params.name) ?? 'A dose';
      const at = str(params.timeLabel);
      return { title: at ? `${who}'s ${at} dose is not confirmed yet` : `${who}: a dose is not confirmed yet`, detail: null };
    }
  }
}
