// Where `ai eval` and its seed may write (UL-400). The server stacks all run NODE_ENV=production, so
// that alone tells nothing: the public addresses of the configuration do (docs/server-setup.md: a
// staging stack answers on `staging.` and `files-staging.`, production on `app.` and `files.`).

import { existsSync } from 'node:fs';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../../core/config/env-file.js';

type Settings = Readonly<Record<string, string | undefined>>;

/** The repo-root .env under the api's rule, before the settings are judged; it overwrites nothing. */
export function loadAiEvalEnv(): void {
  if (mayReadEnvFile() && existsSync(ROOT_ENV_FILE)) process.loadEnvFile(ROOT_ENV_FILE);
}

const isLocal = (host: string): boolean =>
  ['localhost', '127.0.0.1', '[::1]'].includes(host) || host.endsWith('.localhost');

const isStaging = (host: string): boolean =>
  (host.split('.')[0] ?? '').split('-').includes('staging');

/** The host, or the value itself when it is no address: that is neither local nor staging. */
const hostOf = (address: string): string =>
  URL.canParse(address) ? new URL(address).hostname : address;

/**
 * The host a connection string leads to; its last `host` parameter wins, as in the driver. Null when
 * the address does not parse cleanly: an unencoded `#`, `/` or `?` in a password ends the address
 * early, and what reads as the host is then the user name or a piece of the password.
 */
function databaseHost(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const { hostname, pathname, search, searchParams, hash } = new URL(url);
  if (hash !== '' || `${pathname}${search}`.includes('@')) return null;
  const given = searchParams.getAll('host').at(-1) ?? '';
  const host = given === '' ? hostname : given;
  return host === '' ? null : host.toLowerCase();
}

/** This machine (a socket path too) or the database service of compose.yaml. */
const isLocalDatabase = (host: string): boolean =>
  isLocal(host) || host === '::1' || host === 'postgres' || host.startsWith('/');

/**
 * Why nothing may be written with these settings, or null. Without `--target` only a local setup
 * passes, its database too (only the database's host is ever told). With it, the named host must be
 * one of the configured public addresses and every one of them a staging one, so no spelling of the
 * command passes on production.
 */
export function aiEvalRefusal(env: Settings, target: string | null): string | null {
  const hosts = [env.APP_PUBLIC_URL, env.S3_PUBLIC_ENDPOINT]
    .map((address) => address?.trim() ?? '')
    .filter((address) => address !== '')
    .map(hostOf);
  if (env.SENTRY_ENVIRONMENT?.trim() === 'production') {
    return 'these settings are of production (SENTRY_ENVIRONMENT)';
  }
  if (target === null) {
    if (env.NODE_ENV === 'production' || !hosts.every(isLocal)) {
      return 'this is not a local setup: name the staging stack with --target <its web host>';
    }
    const url = env.DATABASE_URL?.trim() ?? '';
    if (url === '') return null;
    const host = databaseHost(url);
    if (host !== null && isLocalDatabase(host)) return null;
    return `the database is not a local one (DATABASE_URL host: ${host ?? 'unreadable address'})`;
  }
  if (!hosts.includes(target.toLowerCase())) {
    return `--target ${target} is no public address of this configuration (APP_PUBLIC_URL, S3_PUBLIC_ENDPOINT)`;
  }
  return hosts.every(isStaging)
    ? null
    : 'the public addresses are not those of a staging stack; production is refused';
}

/**
 * The guard of the seed, of `--remove` and of `ai eval`: the settings are judged after loading, so a
 * value that only the env file holds cannot slip past.
 */
export function loadAndJudge(
  target: string | null,
  load: () => void = loadAiEvalEnv,
  env: Settings = process.env,
): string | null {
  load();
  return aiEvalRefusal(env, target);
}

/** `[--remove] [--target <host>]` of the seed. */
export function parseSeedArgs(args: readonly string[]): { remove: boolean; target: string | null } {
  const rest = [...args];
  let remove = false;
  let target: string | null = null;
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === '--remove' && !remove) remove = true;
    else if (arg === '--target' && target === null && rest[0] && !rest[0].startsWith('-')) {
      target = rest.shift() ?? null;
    } else throw new Error('The options are --remove and --target <host>');
  }
  return { remove, target };
}
