// Latin for the Russian lowercase alphabet U+0430…U+044F, in its order (hard and soft signs
// drop out). The letter yo (U+0451) sits outside that range and is added separately. Built
// from code points, so this source stays free of Cyrillic (UL-457, docs/i18n.md).
const LATIN = [
  'a',
  'b',
  'v',
  'g',
  'd',
  'e',
  'zh',
  'z',
  'i',
  'y',
  'k',
  'l',
  'm',
  'n',
  'o',
  'p',
  'r',
  's',
  't',
  'u',
  'f',
  'kh',
  'ts',
  'ch',
  'sh',
  'shch',
  '',
  'y',
  '',
  'e',
  'yu',
  'ya',
] as const;

const CYRILLIC_TO_LATIN: Readonly<Record<string, string>> = Object.fromEntries([
  ...LATIN.map((latin, index) => [String.fromCodePoint(0x0430 + index), latin] as const),
  [String.fromCodePoint(0x0451), 'yo'],
]);

/**
 * Cyrillic → latin per character: the Russian for "fir tree" becomes "yolka". Case and every other character pass
 * through unchanged — the caller decides lower/upper-casing and allowed alphabets
 * (slugify keeps lowercase, keyify wants uppercase).
 */
export function transliterate(name: string): string {
  return name
    .split('')
    .map((char) => CYRILLIC_TO_LATIN[char] ?? char)
    .join('');
}
