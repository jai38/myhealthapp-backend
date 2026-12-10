import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiReadingProvider, DEFAULT_GEMINI_MODEL, classificationPrompt, extractionPrompt } from '../src/modules/ai-extraction/gemini-provider.js';
import { DOCUMENT_TYPES } from '../src/modules/ai-extraction/document-types.js';

const input = { pages: [{ mimeType: 'image/png', data: Buffer.from('synthetic') }], pageCount: 1 };
const okBody = (text: string) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });

describe('GeminiReadingProvider', () => {
  const savedModel = process.env.GEMINI_MODEL;
  beforeEach(() => { delete process.env.GEMINI_MODEL; });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedModel === undefined) delete process.env.GEMINI_MODEL; else process.env.GEMINI_MODEL = savedModel;
  });

  it('classifies: sends the pages and the prompt, returns parsed JSON, no sampling params', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okBody('```json\n{"type":"prescription"}\n```'));
    vi.stubGlobal('fetch', fetchMock);
    const out = await new GeminiReadingProvider('key').classify(input);
    expect(out).toEqual({ type: 'prescription' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.5-flash-lite');
    const body = JSON.parse(init.body);
    expect(body.generationConfig).toEqual({ responseMimeType: 'application/json' });
    expect(JSON.stringify(body)).not.toMatch(/temperature|topP|topK/i);
    expect(body.contents[0].parts[0].inlineData.mimeType).toBe('image/png');
    expect(init.headers['x-goog-api-key']).toBe('key');
    expect(url).not.toContain('key=');
  });

  it('uses GEMINI_MODEL when set', async () => {
    process.env.GEMINI_MODEL = 'gemini-custom-test';
    const fetchMock = vi.fn().mockResolvedValue(okBody('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await new GeminiReadingProvider('key').extract(input, 'laboratory_report');
    expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-custom-test:generateContent');
  });

  it('labels each page when there are several', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okBody('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await new GeminiReadingProvider('key').classify({ pages: [input.pages[0], input.pages[0]], pageCount: 2 });
    const parts = JSON.parse(fetchMock.mock.calls[0][1].body).contents[0].parts;
    expect(parts.filter((p: any) => /^Page \d:$/.test(p.text ?? ''))).toHaveLength(2);
  });

  it('errors carry only the HTTP status, never the response body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, text: async () => 'quota for Asha Test', json: async () => ({ error: { message: 'Asha Test' } }) }));
    await expect(new GeminiReadingProvider('key').classify(input)).rejects.toThrow('Gemini request failed (HTTP 429)');
    await new GeminiReadingProvider('key').classify(input).catch((e) => expect(String(e.message)).not.toContain('Asha'));
  });

  it('fails on empty or invalid output without echoing it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ candidates: [] }) }));
    await expect(new GeminiReadingProvider('key').classify(input)).rejects.toThrow('no text');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okBody('not json Asha Test')));
    await expect(new GeminiReadingProvider('key').classify(input)).rejects.toThrow('invalid JSON');
  });

  it('prompts forbid guessing, expansion, conversion and confidence, and list every document type', () => {
    const p = extractionPrompt(input, 'prescription');
    expect(p).toMatch(/Never guess/);
    expect(p).toMatch(/Never expand/);
    expect(p).toMatch(/Never convert units/);
    expect(p).toMatch(/Do not report any confidence/);
    expect(p).toMatch(/Never write a placeholder/);
    const c = classificationPrompt(input);
    for (const t of DOCUMENT_TYPES) expect(c).toContain(t);
    expect(c).toMatch(/Do not read it/);
  });

  it('limits a split record to its own page range in the prompt', () => {
    expect(extractionPrompt({ ...input, pageCount: 5, pageRange: { from: 3, to: 4 } }, 'medical_bill')).toContain('Read only pages 3 to 4');
  });
});
