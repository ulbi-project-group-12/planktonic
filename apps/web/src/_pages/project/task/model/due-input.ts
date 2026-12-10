const pad = (value: number) => String(value).padStart(2, '0');

/**
 * The value of an `<input type="datetime-local">` for a stored deadline: the instant in the
 * browser's time zone, to the minute (UL-279).
 */
export function dueAtToLocalInput(dueAt: string | null): string {
  if (dueAt === null) return '';
  const date = new Date(dueAt);
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/**
 * The deadline to send for a `datetime-local` value: the wall-clock time the reader picked, in
 * the browser's time zone, as an instant in UTC. `undefined` for an empty or incomplete value.
 */
export function localInputToDueAt(value: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return undefined;
  // A date-time string without an offset is local time by the ECMAScript spec.
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
