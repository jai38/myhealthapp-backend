/**
 * Plan v2 Phase 5 T1: the nine document types and what a reading of each looks like (D4).
 *
 * Pure data and helpers, no database and no network, so the API, the worker and the tests all read the same
 * definition. A reading is a list of items; each item belongs to a group, has a kind and has fields. The
 * DOC-02..09 specs say which groups, kinds and fields each type has. Anything not listed here is dropped.
 *
 * Rules carried by this file (D5): there is no "active medication" field, no generic-name field, no
 * confidence field and no total/derived field; a field holds what the document says.
 */

export const DOCUMENT_TYPES = [
  'prescription',
  'laboratory_report',
  'imaging_report',
  'consultation',
  'hospitalization',
  'vaccination',
  'medical_bill',
  'genetic_report',
  'other_document',
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(value);
}

export interface KindDef {
  kind: string;
  fields: readonly string[];
  /** The field that must be non-empty for an item of this kind to exist (so no placeholder row can be made). */
  primary?: string;
  /**
   * Fields only the person types (never read, never in the model prompt, never counted as unclear or as part
   * of what was checked): the optional Notes on the details card.
   */
  personFields?: readonly string[];
  /** A blocking item must be checked for the record to be Verified (S-RX-03 §12). */
  blocking: boolean;
}

export interface GroupDef {
  group: string;
  kinds: readonly KindDef[];
  /** An empty required section stays unresolved until the person decides it (RX-MAT-17). */
  requiredSection?: boolean;
  /** The kinds the group's "confirm" route may confirm in one go (clear ones only). Others have no confirm-all. */
  bulkKinds?: readonly string[];
  /** One item only (the details card). */
  single?: boolean;
  /**
   * Kinds that must be there for the record to be Verified: when none is on the record, the person decides that
   * it is not on the document ("That's Right") or adds it, and until then it counts as one unresolved check.
   */
  requiredKinds?: readonly string[];
}

export interface TypeDef {
  type: DocumentType;
  groups: readonly GroupDef[];
  /** `details` fields that give the record's document date, in order of preference (confirmed values only). */
  dateKeys: readonly string[];
  /** `details` fields naming the doctor or provider, for the look-alike check (D8). */
  providerKeys: readonly string[];
  /** false = no content reading at all (genetic, CLR-08). */
  contentRead: boolean;
}

/** Optional free text the person may add to the basic details of any type (S-RX-03 §7). */
export const PERSON_NOTES = ['notes'] as const;
export const NOTES_MAX_LENGTH = 2000;

/** Every field key an item of this kind may hold: what is read, then what only the person types. */
export function allFieldKeys(kd: KindDef): readonly string[] {
  return kd.personFields ? [...kd.fields, ...kd.personFields] : kd.fields;
}

export function isPersonField(kd: KindDef | undefined, key: string): boolean {
  return Boolean(kd?.personFields?.includes(key));
}

const detailsGroup = (fields: readonly string[]): GroupDef => ({
  group: 'details',
  single: true,
  bulkKinds: ['details'],
  kinds: [{ kind: 'details', fields, personFields: PERSON_NOTES, blocking: true }],
});

const text = (kind: string, blocking: boolean, extra: readonly string[] = []): KindDef => ({
  kind,
  fields: ['text', ...extra],
  primary: 'text',
  blocking,
});

/** The same medicine card for prescriptions, consultations and discharge summaries (S-RX-03 §6, MF-D01..08). */
const MEDICINE_FIELDS = [
  'medicineName',
  'strength',
  'form',
  'amount',
  'frequency',
  'timing',
  'duration',
  'route',
  'instructions',
  'dates',
  'asNeeded',
] as const;

const medicinesGroup: GroupDef = {
  group: 'medicines',
  requiredSection: true,
  kinds: [{ kind: 'medicine', fields: MEDICINE_FIELDS, primary: 'medicineName', blocking: true }],
};

const testsFollowups = (kinds: readonly string[]): GroupDef => ({
  group: 'tests_followups',
  kinds: kinds.map((k) => text(k, true, ['timing'])),
});

export const TYPE_DEFS: Record<DocumentType, TypeDef> = {
  prescription: {
    type: 'prescription',
    contentRead: true,
    dateKeys: ['documentDate'],
    providerKeys: ['doctorName', 'clinicName'],
    groups: [
      detailsGroup(['nameOnDocument', 'documentDate', 'doctorName', 'clinicName']),
      medicinesGroup,
      testsFollowups(['test', 'followup']),
      { group: 'diagnoses_notes', kinds: [text('diagnosis', true), text('note', false)] },
    ],
  },
  laboratory_report: {
    type: 'laboratory_report',
    contentRead: true,
    dateKeys: ['collectedDate', 'reportedDate'],
    providerKeys: ['labName'],
    groups: [
      detailsGroup(['labName', 'nameOnDocument', 'collectedDate', 'reportedDate', 'referredBy', 'reportId']),
      {
        group: 'results',
        requiredSection: true,
        bulkKinds: ['result'],
        kinds: [
          {
            kind: 'result',
            fields: ['testName', 'result', 'unit', 'referenceRange', 'flag', 'testDate', 'previousValue', 'criticalNote', 'method'],
            primary: 'testName',
            blocking: true,
          },
          { kind: 'narrative', fields: ['title', 'text'], primary: 'text', blocking: true },
          { kind: 'table', fields: ['title', 'text'], primary: 'text', blocking: true },
        ],
      },
    ],
  },
  imaging_report: {
    type: 'imaging_report',
    contentRead: true,
    dateKeys: ['studyDate', 'reportDate'],
    providerKeys: ['centreName', 'reportedBy'],
    groups: [
      detailsGroup([
        'testType', 'bodyPart', 'side', 'contrast', 'studyDate', 'reportDate', 'centreName',
        'nameOnDocument', 'referredBy', 'reportedBy', 'reportId',
      ]),
      {
        group: 'content',
        // IMG-C04: the Impression is review-required. A report with none printed (a plain ECG printout) is
        // settled by the person ("No impression on this report: That's Right") or by adding one.
        requiredKinds: ['impression'],
        kinds: [
          text('clinicalHistory', false),
          text('technique', false),
          text('findings', false),
          text('comparison', false),
          text('impression', true),
          text('recommendation', true),
        ],
      },
    ],
  },
  consultation: {
    type: 'consultation',
    contentRead: true,
    dateKeys: ['visitDate'],
    providerKeys: ['doctorName', 'clinicName'],
    groups: [
      detailsGroup(['doctorName', 'specialty', 'visitDate', 'clinicName', 'nameOnDocument', 'visitType', 'referral']),
      { group: 'diagnosis', kinds: [text('diagnosis', true)] },
      medicinesGroup,
      testsFollowups(['test', 'followup', 'referral']),
      { group: 'vitals', kinds: [{ kind: 'vital', fields: ['name', 'value', 'unit'], primary: 'name', blocking: false }] },
      { group: 'notes', kinds: ['complaints', 'history', 'examination', 'advice'].map((k) => text(k, false)) },
    ],
  },
  hospitalization: {
    type: 'hospitalization',
    contentRead: true,
    dateKeys: ['dischargeDate', 'admissionDate'],
    providerKeys: ['hospitalName'],
    groups: [
      detailsGroup([
        'hospitalName', 'department', 'admissionDate', 'dischargeDate', 'treatingDoctor',
        'nameOnDocument', 'summaryType', 'admissionNumber',
      ]),
      { group: 'diagnoses', kinds: [text('diagnosis', true, ['label'])] },
      { group: 'procedures', kinds: [{ kind: 'procedure', fields: ['name', 'date', 'surgeon'], primary: 'name', blocking: true }] },
      medicinesGroup,
      { group: 'medicine_changes', kinds: [text('medicine_change', true)] },
      { group: 'allergies', kinds: [text('allergy', true)] },
      { group: 'followups', kinds: [text('followup', true, ['timing'])] },
      {
        group: 'notes',
        kinds: ['course', 'investigations', 'advice', 'warning_signs', 'implant', 'operation_note'].map((k) => text(k, false)),
      },
    ],
  },
  vaccination: {
    type: 'vaccination',
    contentRead: true,
    dateKeys: ['documentDate'],
    providerKeys: ['issuer'],
    groups: [
      detailsGroup(['nameOnDocument', 'dateOfBirth', 'issuer', 'certificateType', 'referenceId', 'documentDate']),
      {
        group: 'doses',
        requiredSection: true,
        kinds: [
          {
            kind: 'dose',
            fields: ['vaccineName', 'dateGiven', 'doseLabel', 'brand', 'batch', 'givenBy', 'route'],
            primary: 'vaccineName',
            blocking: true,
          },
        ],
      },
      { group: 'next_due', kinds: [text('next_due', true)] },
      { group: 'reactions', kinds: [text('reaction', true)] },
      { group: 'notes', kinds: [text('note', false)] },
    ],
  },
  medical_bill: {
    type: 'medical_bill',
    contentRead: true,
    dateKeys: ['billDate'],
    providerKeys: ['providerName'],
    groups: [
      detailsGroup([
        'providerName', 'billDate', 'serviceDates', 'nameOnDocument', 'billedTo', 'billNumber',
        'billType', 'registrationNumber', 'admissionNumber',
      ]),
      {
        group: 'amounts',
        kinds: [
          { kind: 'total', fields: ['label', 'amount'], primary: 'amount', blocking: true },
          { kind: 'amount', fields: ['label', 'amount'], primary: 'amount', blocking: false },
          text('payment_mode', false),
        ],
      },
      {
        group: 'lines',
        bulkKinds: ['line'],
        kinds: [
          {
            kind: 'line',
            fields: ['description', 'quantity', 'rate', 'amount', 'batch', 'expiry', 'mrp'],
            primary: 'description',
            blocking: false,
          },
        ],
      },
      { group: 'notes', kinds: [text('note', false)] },
    ],
  },
  genetic_report: {
    type: 'genetic_report',
    // Classified only (CLR-08, D5): the details are typed by the person; nothing is read from the pages.
    contentRead: false,
    dateKeys: ['reportDate'],
    providerKeys: ['laboratory'],
    groups: [detailsGroup(['nameOnDocument', 'reportDate', 'laboratory', 'testName', 'orderingDoctor', 'reportId', 'reportType'])],
  },
  other_document: {
    type: 'other_document',
    contentRead: true,
    dateKeys: ['documentDate'],
    providerKeys: ['issuer'],
    groups: [
      detailsGroup(['title', 'nameOnDocument', 'documentDate', 'issuer', 'subtype', 'referenceNumber']),
      { group: 'content', kinds: [text('content', false)] },
      {
        group: 'extras',
        kinds: [{ kind: 'extra', fields: ['label', 'value'], primary: 'value', blocking: false }],
      },
    ],
  },
};

/** DOC-09 subtypes (APPROVED DOC09-OD-02): a small tag on an Other document, suggested and changeable by the person. */
export const OTHER_SUBTYPES = [
  { key: 'medical_certificate', label: 'Medical certificate' },
  { key: 'insurance_document', label: 'Insurance document' },
  { key: 'disability_certificate', label: 'Disability certificate' },
  { key: 'id_or_blood_group_card', label: 'ID or blood group card' },
  { key: 'care_instructions', label: 'Care instructions' },
  { key: 'consent_or_referral', label: 'Consent or referral' },
  { key: 'unclassified', label: 'Unclassified' },
] as const;

export type OtherSubtypeKey = (typeof OTHER_SUBTYPES)[number]['key'];

/** The subtype key for a key or label (any case, spaces or underscores); null when it is neither. Nothing is guessed. */
export function canonicalSubtype(value: string | null | undefined): OtherSubtypeKey | null {
  const v = (value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (!v) return null;
  const hit = OTHER_SUBTYPES.find((s) => s.key.replace(/_/g, ' ') === v || s.label.toLowerCase() === v);
  return hit ? hit.key : null;
}

/** Field keys that hold a date. Values are kept as YYYY-MM-DD (or YYYY-MM / YYYY for a partial printed date). */
export const DATE_FIELD_KEYS: ReadonlySet<string> = new Set([
  'documentDate', 'collectedDate', 'reportedDate', 'studyDate', 'reportDate', 'visitDate',
  'admissionDate', 'dischargeDate', 'billDate', 'dateOfBirth', 'dateGiven', 'testDate', 'date',
]);

export function typeDef(type: DocumentType): TypeDef {
  return TYPE_DEFS[type];
}

export function groupDef(type: DocumentType, group: string): GroupDef | undefined {
  return TYPE_DEFS[type].groups.find((g) => g.group === group);
}

export function kindDef(type: DocumentType, group: string, kind: string): KindDef | undefined {
  return groupDef(type, group)?.kinds.find((k) => k.kind === kind);
}

/** Position of a group in the type's own order (items are shown in this order). */
export function groupOrder(type: DocumentType, group: string): number {
  const i = TYPE_DEFS[type].groups.findIndex((g) => g.group === group);
  return i < 0 ? 999 : i;
}

const ISO_FULL = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH = /^(\d{4})-(\d{2})$/;
const ISO_YEAR = /^(\d{4})$/;

/** A real calendar date. Returns the date unchanged when valid, else null. Partial dates (month, year) are kept partial. */
export function validIsoDate(value: string, allowPartial = true): string | null {
  const v = value.trim();
  let m = ISO_FULL.exec(v);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && y >= 1900 && y <= 2100 ? v : null;
  }
  if (!allowPartial) return null;
  m = ISO_MONTH.exec(v);
  if (m) {
    const [y, mo] = [Number(m[1]), Number(m[2])];
    return mo >= 1 && mo <= 12 && y >= 1900 && y <= 2100 ? v : null;
  }
  m = ISO_YEAR.exec(v);
  if (m) {
    const y = Number(m[1]);
    return y >= 1900 && y <= 2100 ? v : null;
  }
  return null;
}
