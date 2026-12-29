/** Trimmed, at most `max` characters, and storable: Postgres takes no NUL and no half of a pair. */
export function cutText(text: string, max: number): string {
  const clean = text.replaceAll('\0', '').toWellFormed().trim();
  if (clean.length <= max) return clean;
  const end = /[\uD800-\uDBFF]/.test(clean.charAt(max - 1)) ? max - 1 : max;
  return clean.slice(0, end).trimEnd();
}
