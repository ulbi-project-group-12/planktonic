// Small helpers of the load run (UL-426), kept apart from run.ts so they are unit-tested.

/** The value of cookie `name` from `Set-Cookie` headers, or null when none sets it. */
export function cookieValue(setCookies: readonly string[], name: string): string | null {
  for (const header of setCookies) {
    const [pair] = header.split(';');
    const separator = pair?.indexOf('=') ?? -1;
    if (pair !== undefined && separator > 0 && pair.slice(0, separator).trim() === name) {
      const value = pair.slice(separator + 1).trim();
      return value === '' ? null : value;
    }
  }
  return null;
}

/** The email of load user `n` (1-based), as the load seed of UL-425 names it. */
export function loadUserEmail(n: number): string {
  return `load-${String(n).padStart(2, '0')}@users.invalid`;
}
