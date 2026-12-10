import type { DocumentType } from './document-types.js';
import type { ReadingInput, ReadingProvider } from './provider.js';

/**
 * Deterministic provider for local development without a key, and for tests. No network, no real patient
 * data: everything it returns is synthetic ("Asha Test", "Testmed A 500 mg"). Its output is raw model-style
 * JSON, so the real normaliser runs over it exactly as it does over Gemini's.
 */
export interface MockReadingConfig {
  /** What classify() returns. Default: a prescription. */
  classification?: unknown;
  /** What extract() returns per type. Types left out use the built-in synthetic readings. */
  extractions?: Partial<Record<DocumentType, unknown>>;
  /** Throw from classify() / extract() with this message (to test failure paths). */
  failWith?: string;
  delayMs?: number;
}

const f = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra });

export const SYNTHETIC_PRESCRIPTION = {
  sections: { medicines: 'found', tests_followups: 'found', diagnoses_notes: 'found' },
  items: [
    {
      group: 'details', kind: 'details', page: 1, box: [20, 30, 200, 970], line: 'Dr. A. Test, Testmed Clinic — Asha Test — 12 Oct 2026',
      fields: {
        nameOnDocument: f('Asha Test'), documentDate: f('12 Oct 2026', { value: '2026-10-12' }),
        doctorName: f('Dr. A. Test'), clinicName: f('Testmed Clinic'),
      },
    },
    {
      group: 'medicines', kind: 'medicine', page: 1, box: [250, 40, 330, 960], line: 'Tab Testmed A 500 mg 1-0-1 x 5 days after food',
      fields: {
        medicineName: f('Testmed A'), strength: f('500 mg'), form: f('Tab'), frequency: f('1-0-1'), duration: f('5 days'), timing: f('after food'),
      },
    },
    {
      group: 'medicines', kind: 'medicine', page: 1, box: [340, 40, 420, 960], line: 'Syp Testmed B ? dose unclear',
      fields: { medicineName: f('Testmed B'), form: f('Syp'), amount: f('5 ?', { unclear: true }) },
    },
    { group: 'tests_followups', kind: 'followup', page: 1, box: null, line: 'Review after 1 week', fields: { text: f('Review after 1 week') } },
  ],
};

export const SYNTHETIC_LAB = {
  sections: { results: 'found' },
  items: [
    {
      group: 'details', kind: 'details', page: 1, box: null, line: 'Testlab — Asha Test',
      fields: { labName: f('Testlab'), nameOnDocument: f('Asha Test'), collectedDate: f('12/10/2026', { value: '2026-10-12' }) },
    },
    {
      group: 'results', kind: 'result', section: 'Haematology', page: 1, box: [300, 40, 340, 960], line: 'Haemoglobin 11.2 g/dL 12.0 - 15.5 L',
      fields: { testName: f('Haemoglobin'), result: f('11.2'), unit: f('g/dL'), referenceRange: f('12.0 - 15.5'), flag: f('L') },
    },
    {
      group: 'results', kind: 'result', section: 'Haematology', page: 1, box: [350, 40, 390, 960], line: 'Platelets 1,50,000 /uL',
      fields: { testName: f('Platelets'), result: f('1,50,000'), unit: f('/uL') },
    },
  ],
};

export class MockReadingProvider implements ReadingProvider {
  readonly providerName = 'mock-reading-v1';
  readonly calls: Array<{ op: 'classify' | 'extract'; type?: DocumentType; pageCount: number }> = [];
  constructor(public config: MockReadingConfig = {}) {}

  private async gate(): Promise<void> {
    if (this.config.delayMs) await new Promise((r) => setTimeout(r, this.config.delayMs));
    if (this.config.failWith) throw new Error(this.config.failWith);
  }

  async classify(input: ReadingInput): Promise<unknown> {
    this.calls.push({ op: 'classify', pageCount: input.pageCount });
    await this.gate();
    return this.config.classification ?? { type: 'prescription' };
  }

  async extract(input: ReadingInput, type: DocumentType): Promise<unknown> {
    this.calls.push({ op: 'extract', type, pageCount: input.pageCount });
    await this.gate();
    const custom = this.config.extractions?.[type];
    if (custom !== undefined) return custom;
    if (type === 'prescription') return SYNTHETIC_PRESCRIPTION;
    if (type === 'laboratory_report') return SYNTHETIC_LAB;
    return { sections: {}, items: [{ group: 'details', kind: 'details', fields: { nameOnDocument: f('Asha Test') } }] };
  }
}
