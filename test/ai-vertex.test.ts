import { describe, it, expect, vi } from 'vitest';
import { VertexReadingProvider } from '../src/modules/ai-extraction/vertex-provider.js';
import { DEFAULT_GEMINI_MODEL, classificationPrompt } from '../src/modules/ai-extraction/gemini-provider.js';

const input = { pages: [{ mimeType: 'image/png', data: Buffer.from('synthetic') }], pageCount: 1 };
const ok = (text: string) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) }) as any;
const make = (fetchFn: any, extra: object = {}) =>
  new VertexReadingProvider({ projectId: 'synthetic-project', serviceAccountJson: '{}', getAccessToken: async () => 'tok', fetchFn, ...extra });

describe('VertexReadingProvider', () => {
  it('calls the Mumbai endpoint with a bearer token, same model and prompt, no sampling params', async () => {
    const f = vi.fn().mockResolvedValue(ok('```json\n{"type":"prescription"}\n```'));
    const out = await make(f).classify(input);
    expect(out).toEqual({ type: 'prescription' });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(`https://asia-south1-aiplatform.googleapis.com/v1/projects/synthetic-project/locations/asia-south1/publishers/google/models/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect(init.headers.Authorization).toBe('Bearer tok');
    const body = JSON.parse(init.body);
    expect(body.generationConfig).toEqual({ responseMimeType: 'application/json' });
    expect(JSON.stringify(body)).not.toMatch(/temperature|topP|topK/i);
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts.at(-1).text).toBe(classificationPrompt(input));
    expect(make(f).providerName).toBe(`vertex-${DEFAULT_GEMINI_MODEL}`);
  });
  it('errors carry only the status, never bodies or credentials', async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 403, text: async () => 'Asha Test', json: async () => ({}) });
    await expect(make(f).classify(input)).rejects.toThrow('Vertex request failed (HTTP 403)');
    const bad = new VertexReadingProvider({ projectId: 'p', serviceAccountJson: '{}', getAccessToken: async () => { throw new Error('private_key SECRETVALUE'); }, fetchFn: f });
    await bad.classify(input).catch((e) => { expect(String(e.message)).toBe('Vertex authentication failed'); });
  });
  it('rejects unreadable credentials without echoing them', () => {
    expect(() => new VertexReadingProvider({ projectId: 'p', serviceAccountJson: 'SECRETVALUE{' })).toThrow('Vertex credentials are not valid JSON');
  });
  it('fails on empty or invalid output', async () => {
    await expect(make(vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ candidates: [] }) })).classify(input)).rejects.toThrow('no text');
    await expect(make(vi.fn().mockResolvedValue(ok('nope'))).classify(input)).rejects.toThrow('invalid JSON');
  });
});
