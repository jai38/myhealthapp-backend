/**
 * T5 hardening (22 Dec 2026): allergy matching and prescription-line matching.
 * Each test states the behaviour a patient would expect and FAILS on main at 9b671c8.
 * Copy to myhealthapp-backend/test/ to run (imports are relative to test/t5/).
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { nameMatchesAllergen } from '../../src/modules/health-profile/allergy-matcher.js';
import { matchKey } from '../../src/modules/reconcile/rules.js';

describe('T5-05 allergy matcher: text that is not Latin never matches, even itself', () => {
  it('the same Hindi text as allergen and as medicine name matches', () => {
    expect(nameMatchesAllergen('पेनिसिलिन', 'पेनिसिलिन')).toBe(true);
  });
  it('a Hindi allergen matches the Hindi medicine name with a strength', () => {
    expect(nameMatchesAllergen('पेनिसिलिन 250 mg', 'पेनिसिलिन')).toBe(true);
  });
  it('a Hindi allergen with a number does not match every medicine with that number', () => {
    // foldWords("पेनिसिलिन 500") is "500", which then matches "Testmed A 500".
    expect(nameMatchesAllergen('Testmed A 500', 'पेनिसिलिन 500')).toBe(false);
  });
});

describe('T5-13 allergy matcher: common spellings and plurals are missed', () => {
  it.each([
    ['Amoxycillin 500', 'Amoxicillin'],
    ['Penicillins', 'Penicillin'],
    ['Penicillin V', 'Penicillins'],
    ['Sulfamethoxazole', 'Sulfa drugs'],
  ])('%s is flagged for an allergy typed as %s', (medicine, allergen) => {
    expect(nameMatchesAllergen(medicine, allergen)).toBe(true);
  });
});

describe('T5-14 reconcile: two different Hindi medicine names with the same strength share a match key', () => {
  it('keys differ for different medicines', () => {
    // Both fold to "500": S-RX-04 then treats the line as the medicine already tracked.
    expect(matchKey('मेटफॉर्मिन 500')).not.toBe(matchKey('पैरासिटामोल 500'));
  });
  it('a Hindi name has a usable key', () => {
    expect(matchKey('पैरासिटामोल')).not.toBe('');
  });
});
