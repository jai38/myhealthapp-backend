/**
 * T5-09: summary.pdf picks ONE font for a whole line. A line with any Devanagari letter is drawn in the bundled
 * Noto Sans Devanagari subset, which has no Latin letters, no ASCII digits, no bullet and no "·". So for
 * "मेटफॉर्मिन 500 mg · 1 tablet · Taking" only the Hindi word is printed: the strength, the amount and the status are
 * blank. FAILS on main at 9b671c8.
 */
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const drawn: Array<{ font: string; text: string }> = [];
vi.mock('pdfkit', () => {
  class FakeDoc {
    private current = '';
    registerFont() { return this; }
    font(name: string) { this.current = name; return this; }
    fontSize() { return this; }
    fillColor() { return this; }
    moveDown() { return this; }
    text(t: string) { drawn.push({ font: this.current, text: t }); return this; }
    end() { return this; }
  }
  return { default: FakeDoc };
});

import { buildSummaryPdf } from '../../src/modules/account/export/summary-pdf.js';
import type { ExportData } from '../../src/modules/account/export/collect.js';

const require = createRequire(import.meta.url);
const fontkit = require('fontkit') as { openSync(path: string): { hasGlyphForCodePoint(cp: number): boolean } };
const FILES: Record<string, string> = {
  latin: '@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff',
  latinBold: '@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff',
  deva: '@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-400-normal.woff',
  devaBold: '@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-700-normal.woff',
};

describe('T5-09 summary.pdf: a line that mixes Hindi and Latin text', () => {
  it('every character of every line has a glyph in the font the line is drawn with', () => {
    drawn.length = 0;
    buildSummaryPdf({
      generatedAt: new Date('2026-12-22T06:00:00Z'), includeGenetic: false, excludedRestrictedCount: 0, timeZone: 'Asia/Kolkata',
      account: { fullName: 'आशा Test' }, healthProfile: null, implants: [], emergencyContact: null, records: [], conditions: [],
      allergies: [{ id: 'a', allergenAsTyped: 'पेनिसिलिन (Penicillin)', reaction: 'rash', severity: 'SEVERE', deletedAt: null }],
      courses: [{ id: 'c', nameAsWritten: 'मेटफॉर्मिन', strength: '500 mg', amountPerDose: '1 tablet', status: 'ACTIVE' }],
    } as unknown as ExportData);
    const missing: string[] = [];
    for (const d of drawn) {
      const font = fontkit.openSync(require.resolve(FILES[d.font]!));
      const lost = [...d.text].filter((ch) => ch.trim() !== '' && !font.hasGlyphForCodePoint(ch.codePointAt(0)!));
      if (lost.length > 0) missing.push(`${d.font}: "${d.text}" loses "${[...new Set(lost)].join('')}"`);
    }
    expect(missing).toEqual([]);
  });
});
