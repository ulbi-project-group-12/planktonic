import { transliterate } from '@/shared/lib/transliterate';

/**
 * Suggests a workspace slug from the name: Cyrillic is transliterated, then everything but
 * letters and digits becomes a hyphen: "Marketing team!" → "marketing-team".
 * Matches the contract pattern: latin letters, digits and inner hyphens, ≤ 40 chars.
 */
export function slugify(name: string): string {
  return transliterate(name.toLowerCase())
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}
