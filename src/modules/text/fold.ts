/**
 * T5-05/14: one text fold for every name match (allergies, reconcile). It keeps letters, digits and marks of any script
 * (Devanagari, Tamil and so on), not only a-z. Latin accents are removed ("café" is "cafe"); the combining marks of other
 * scripts (vowel signs, nukta) are kept because they are part of the letters. Zero-width joiners are dropped so a word is
 * not split in two.
 */
export function foldText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    // Invisible format characters (zero-width space and joiners, soft hyphen, direction marks) never split or change a name.
    .replace(/\p{Cf}/gu, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/** True when the folded text has at least one letter. A number alone is never a name. */
export function hasLetter(folded: string): boolean {
  return /\p{L}/u.test(folded);
}
