/**
 * Object keys a `TaskEvent` value may carry its display text under, in order of preference.
 * Writers of new kinds store either a plain string or a snapshot like
 * `{ id, name }` / `{ columnId, name, category }`: the history shows the saved name, never a fresh
 * lookup by id, because the assignee or the column could be renamed or deleted since (UL-282).
 */
const DISPLAY_KEYS = ['display', 'name', 'label', 'title', 'text', 'value'] as const;

/**
 * The text a `before` / `after` JSON value shows in the history, or `null` for "no value".
 * Never throws: an unexpected shape becomes its compact JSON, so one odd row cannot break the
 * whole history page.
 */
export function taskEventDisplayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    // The changelog payload of priority and deadline (UL-279): `{ from, fromString }` before,
    // `{ to, toString }` after. Own keys only: every object inherits a `toString`.
    for (const [raw, shown] of [
      ['from', 'fromString'],
      ['to', 'toString'],
    ] as const) {
      if (!Object.hasOwn(record, raw) || !Object.hasOwn(record, shown)) continue;
      const text: unknown = Reflect.get(record, shown);
      if (text === null || typeof text === 'string') return text;
    }
    for (const key of DISPLAY_KEYS) {
      const candidate = record[key];
      if (typeof candidate === 'string') return candidate;
    }
  }
  return JSON.stringify(value);
}
