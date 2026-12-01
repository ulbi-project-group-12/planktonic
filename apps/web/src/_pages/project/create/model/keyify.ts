import { PROJECT_KEY_PATTERN } from '@app/contracts';
import { transliterate } from '@/shared/lib/transliterate';

const MAX_LENGTH = 10; // ProjectKey: [A-Z][A-Z0-9]{1,9}

/**
 * Suggests a project key from the name (contract `^[A-Z][A-Z0-9]{1,9}$`, e.g. `WEB`):
 * Cyrillic is transliterated first, so a two-word Russian name gives its initials ("VP"),
 * a one-word name its first letters up to the limit ("MONOLIT"). Words not starting with a
 * letter are skipped ("1C Accounting" → "ACCOUNTING"). A suggestion the contract would reject
 * — no letter-starting word, or a single letter ("A") — is not offered: the result is ''
 * and the user types the key by hand.
 */
export function keyify(name: string): string {
  // transliterate's table is lowercase-keyed — the same lower→map→upper order slugify uses.
  const words = transliterate(name.toLowerCase())
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => /^[A-Z]/.test(word));
  if (words.length === 0) return '';

  const suggestion =
    words.length === 1
      ? (words[0] ?? '').slice(0, MAX_LENGTH)
      : words
          .map((word) => word[0])
          .join('')
          .slice(0, MAX_LENGTH);

  // Never suggest a key the form's own validation would refuse.
  return PROJECT_KEY_PATTERN.test(suggestion) ? suggestion : '';
}
