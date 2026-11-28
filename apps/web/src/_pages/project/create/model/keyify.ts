import { transliterate } from '@/shared/lib/transliterate';

const MAX_LENGTH = 10; // ProjectKey: [A-Z][A-Z0-9]{1,9}

/**
 * Suggests a project key from the name (contract `^[A-Z][A-Z0-9]{1,9}$`, e.g. `WEB`):
 * "Веб приложение" → "VP" (initials of each word), "Монолит" → "MONOLIT" (one word,
 * first letters up to the limit). Words not starting with a letter are skipped
 * ("1С Бухгалтерия" → "B"); with no letter-starting word the suggestion is '' —
 * the user then types the key by hand.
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

  return suggestion;
}
