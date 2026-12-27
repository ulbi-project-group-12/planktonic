// The guard of api scripts that only the browser tests may run.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * `databaseUrl`, when it is a database of the e2e stand (`scripts/e2e.mjs`): its name ends in
 * `_e2e`, and the host is this machine unless `E2E_ALLOW_NONLOCAL` says the stand is remote.
 * The error names no part of the address, which holds a password.
 */
export function requireE2eDatabase(env: NodeJS.ProcessEnv): string {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL must be set');
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // No `cause`: Node's error holds the address as it was given.
    throw new Error('DATABASE_URL is not a valid URL');
  }
  const { hostname, pathname, searchParams } = url;
  const isLocal = LOOPBACK.has(hostname) && !searchParams.has('host');
  if (!pathname.endsWith('_e2e') || (!isLocal && env.E2E_ALLOW_NONLOCAL !== 'true')) {
    throw new Error('Refused: this script runs only against the e2e database');
  }
  return databaseUrl;
}
