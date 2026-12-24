import { DOCUMENT_TYPES, TYPE_DEFS, DATE_FIELD_KEYS, type DocumentType } from './document-types.js';
import type { ReadingInput, ReadingProvider } from './provider.js';

/** Default Gemini model id; override with the GEMINI_MODEL environment variable. No sampling parameters are sent. */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

const READING_RULES = `Rules, without exception:
- Copy wording exactly as written on the document. Do not correct, expand, translate or normalise it.
- Never expand an abbreviation or a dose pattern such as "1-0-1", "BD" or "TDS". Never convert units. Never round numbers.
- Never guess a value. If a value is missing, leave the field out. If it is hard to read, give your best literal reading and set "unclear" to true.
- Never invent a date. Dates are YYYY-MM-DD only when the document prints the full date; otherwise YYYY-MM or YYYY for a partial date; otherwise leave "value" out and keep the printed wording in "text".
- Never add a diagnosis, an interpretation, a warning or advice. Never mark anything normal, abnormal or active.
- Never write a placeholder such as "Unidentified medicine". If an item cannot be read at all, leave it out and mark its section "unreadable".
- Do not report any confidence figure.`;

function describeType(type: DocumentType): string {
  const def = TYPE_DEFS[type];
  return def.groups
    .map((g) => {
      const kinds = g.kinds
        .map((k) => `kind "${k.kind}" with fields ${k.fields.map((f) => `"${f}"${DATE_FIELD_KEYS.has(f) ? ' (date)' : ''}`).join(', ')}`)
        .join('; ');
      return `- group "${g.group}": ${kinds}`;
    })
    .join('\n');
}

/** What differs by type. The reading is checked again in code, so these only help the model get it right. */
const TYPE_RULES: Partial<Record<DocumentType, string>> = {
  prescription: stopLineRule('diagnoses_notes', 'note'),
  consultation: stopLineRule('notes', 'advice'),
  hospitalization: stopLineRule('medicine_changes', 'medicine_change'),
  medical_bill: `For "lines" and "amounts", never say "none" because you see no rows: say "unreadable". Only when the page itself prints that there are no items (for example "No items"), add one item of group "lines", kind "line" whose "description" is those printed words.`,
};

function stopLineRule(group: string, kind: string): string {
  return `A line that says to stop or hold a medicine (for example "Stop Testmed C" or "Hold: Testmed C"), even inside the list of medicines, is not a medicine: give it as group "${group}", kind "${kind}" with the whole line as "text", and make no medicine item for it.`;
}

export function classificationPrompt(input: ReadingInput): string {
  return `You sort health documents. Decide what kind of document the attached pages are.
Allowed types: ${DOCUMENT_TYPES.join(', ')}.
- prescription: a doctor's order of medicines. A visit note that mainly records the visit is consultation. A discharge summary is hospitalization. A report of a lab test is laboratory_report; scans, ECG, echo are imaging_report. A bill or receipt is medical_bill.
- genetic_report: any DNA, genetic or pharmacogenomic report. Do not read it; only name its type.
If you cannot tell, answer "unknown". Do not guess.
If the pages are blank, or are a broken or blurred picture with no legible words at all, answer "unreadable".
If the file holds different documents on different pages (for example pages 1-2 a prescription and page 3 a bill), list "segments" covering pages 1..${input.pageCount} once each, in order. Otherwise leave "segments" out.
Return ONLY a JSON object: {"type":"<type or unknown>","segments":[{"fromPage":1,"toPage":2,"type":"<type>"}]}`;
}

export function extractionPrompt(input: ReadingInput, type: DocumentType): string {
  const range = input.pageRange ? `Read only pages ${input.pageRange.from} to ${input.pageRange.to}. ` : '';
  return `You transcribe a health document of type "${type}" into a draft that the patient will check. ${range}The document has ${input.pageCount} page(s); page numbers are 1-based.
${READING_RULES}

Return ONLY a JSON object:
{
  "sections": { "<group>": "found" | "none" | "unreadable" },
  "items": [
    {
      "group": "<group>", "kind": "<kind>", "section": "<heading printed above this line, if any>" | null,
      "page": <page number>, "box": [ymin, xmin, ymax, xmax] | null,
      "line": "<the whole line as printed>",
      "fields": { "<field>": { "text": "<literal wording>", "value": "<ISO date, date fields only>", "unclear": false } }
    }
  ]
}
"box" is a rectangle around the item on its page, as integers from 0 to 1000 (relative to the page's height and width). Use null if unsure.
Give every group listed below a value in "sections". Say "none" for a group only when the document clearly has no such items.
When the page itself says there is nothing ("Nil", "None", "No medicines prescribed"), say "none" for that group and make no item for those words. Say "unreadable" when the part of the document for that group cannot be read.
Include one item of group "details", kind "details" for the document's own details.
${TYPE_RULES[type] ? `${TYPE_RULES[type]}\n` : ''}If the pages are blank or nothing on them is legible, return no fields at all and say "unreadable" for every group.
Groups, kinds and fields (use only these):
${describeType(type)}`;
}

/**
 * Gemini multimodal provider. Only turns pages into the model's raw JSON; the caller checks every value.
 * No temperature, top-p or other sampling parameter is sent.
 */
export class GeminiReadingProvider implements ReadingProvider {
  readonly providerName: string;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model: string = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL) {
    this.apiKey = apiKey.trim();
    this.model = model;
    this.providerName = model.startsWith('gemini-') ? model : `gemini-${model}`;
  }

  async classify(input: ReadingInput): Promise<unknown> {
    return this.generate(input, classificationPrompt(input));
  }

  async extract(input: ReadingInput, type: DocumentType): Promise<unknown> {
    return this.generate(input, extractionPrompt(input, type));
  }

  private async generate(input: ReadingInput, promptText: string): Promise<unknown> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`;
    const parts: Array<Record<string, unknown>> = [];
    input.pages.forEach((page, i) => {
      if (input.pages.length > 1) parts.push({ text: `Page ${i + 1}:` });
      parts.push({ inlineData: { mimeType: page.mimeType, data: page.data.toString('base64') } });
    });
    parts.push({ text: promptText });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } }),
    });

    if (!res.ok) {
      // Only the status leaves this function: response bodies can quote document text.
      throw new Error(`Gemini request failed (HTTP ${res.status})`);
    }
    const body = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const textOutput = body?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!textOutput) throw new Error('Gemini returned no text');
    const cleaned = textOutput
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/, '')
      .replace(/```\s*$/, '')
      .trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      throw new Error('Gemini returned invalid JSON');
    }
  }
}
