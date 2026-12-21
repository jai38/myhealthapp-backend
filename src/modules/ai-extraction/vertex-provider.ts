import { GoogleAuth } from 'google-auth-library';
import type { DocumentType } from './document-types.js';
import { DEFAULT_GEMINI_MODEL, classificationPrompt, extractionPrompt } from './gemini-provider.js';
import type { ReadingInput, ReadingProvider } from './provider.js';

export const DEFAULT_VERTEX_LOCATION = 'asia-south1';

export interface VertexOptions {
  projectId: string;
  /** Region. Only asia-south1 (Mumbai) is accepted in production. */
  location?: string;
  /** Service-account key JSON (a secret; never logged). */
  serviceAccountJson: string;
  model?: string;
  /** Test seams: no network. */
  getAccessToken?: () => Promise<string>;
  fetchFn?: typeof fetch;
}

/**
 * Vertex AI provider: same model, prompts and output as the Gemini provider, but the request goes to the
 * regional Vertex endpoint (Mumbai) with a service-account token. No sampling parameters are sent.
 */
export class VertexReadingProvider implements ReadingProvider {
  readonly providerName: string;
  private readonly projectId: string;
  private readonly location: string;
  private readonly model: string;
  private readonly getToken: () => Promise<string>;
  private readonly fetchFn: typeof fetch;

  constructor(opts: VertexOptions) {
    this.projectId = opts.projectId.trim();
    this.location = (opts.location ?? DEFAULT_VERTEX_LOCATION).trim() || DEFAULT_VERTEX_LOCATION;
    this.model = opts.model ?? (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL);
    this.providerName = `vertex-${this.model}`;
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    if (opts.getAccessToken) {
      this.getToken = opts.getAccessToken;
    } else {
      let credentials: Record<string, unknown>;
      try {
        credentials = JSON.parse(opts.serviceAccountJson) as Record<string, unknown>;
      } catch {
        throw new Error('Vertex credentials are not valid JSON');
      }
      const auth = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
      this.getToken = async () => {
        const token = await auth.getAccessToken();
        if (!token) throw new Error('Vertex authentication failed');
        return token;
      };
    }
  }

  async classify(input: ReadingInput): Promise<unknown> {
    return this.generate(input, classificationPrompt(input));
  }

  async extract(input: ReadingInput, type: DocumentType): Promise<unknown> {
    return this.generate(input, extractionPrompt(input, type));
  }

  private async generate(input: ReadingInput, promptText: string): Promise<unknown> {
    const host = `${this.location}-aiplatform.googleapis.com`;
    const url = `https://${host}/v1/projects/${encodeURIComponent(this.projectId)}/locations/${this.location}/publishers/google/models/${this.model}:generateContent`;
    const parts: Array<Record<string, unknown>> = [];
    input.pages.forEach((page, i) => {
      if (input.pages.length > 1) parts.push({ text: `Page ${i + 1}:` });
      parts.push({ inlineData: { mimeType: page.mimeType, data: page.data.toString('base64') } });
    });
    parts.push({ text: promptText });

    let token: string;
    try {
      token = await this.getToken();
    } catch {
      // Never surface the library's message: it can quote credential fields.
      throw new Error('Vertex authentication failed');
    }
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } }),
    });
    if (!res.ok) {
      // Only the status leaves this function: response bodies can quote document text.
      throw new Error(`Vertex request failed (HTTP ${res.status})`);
    }
    const body = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const textOutput = body?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!textOutput) throw new Error('Vertex returned no text');
    const cleaned = textOutput.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      throw new Error('Vertex returned invalid JSON');
    }
  }
}
