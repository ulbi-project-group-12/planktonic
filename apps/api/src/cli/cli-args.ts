// Argument parsing of the server CLI (cli.ts, UL-543). Pure: no Nest, no database, so a usage error
// is reported before anything connects and the parser is unit-tested on its own.

/** A command the CLI can run. `reason` is free text written to the audit record. */
export type CliCommand =
  | { kind: 'help' }
  | { kind: 'platform-admin.grant'; email: string; reason: string | null }
  | { kind: 'platform-admin.revoke'; email: string; reason: string | null }
  | { kind: 'platform-admin.reset-2fa'; email: string; reason: string | null }
  | { kind: 'platform-admin.list' };

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export const USAGE = `Usage: node dist/cli.js <command>

Commands:
  platform-admin grant <email> [--reason <text>]
      Make the user a platform admin. Refused unless the email is confirmed, two-factor
      authentication is enabled, the account is active and it has no workspace, project or
      channel membership: use a separate account for administration.
  platform-admin revoke <email> [--reason <text>]
      Take the platform admin role away.
  platform-admin reset-2fa <email> [--reason <text>]
      Turn off two-factor authentication of a platform admin who lost the authenticator. They
      keep the role and set up 2FA again before they can open the admin area.
  platform-admin list
      Print every platform admin.
  help
      Print this text.

Every command except help is written to the audit journal with actor "cli", the host name and
the OS user. Exit codes: 0 done, 1 refused or failed, 2 wrong usage.`;

const MAX_EMAIL = 320;
const MAX_REASON = 2000;

/** `[--reason <text>]` around one positional email; anything else is a usage error. */
function emailAndReason(
  sub: string,
  rest: readonly string[],
): { email: string; reason: string | null } {
  const positional: string[] = [];
  let reason: string | null = null;
  const args = [...rest];
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    if (arg === '--reason') {
      const value = args.shift();
      if (value === undefined || value.trim() === '') {
        throw new CliUsageError('--reason needs a text');
      }
      reason = value.trim();
    } else if (arg.startsWith('--reason=')) {
      reason = arg.slice('--reason='.length).trim();
      if (reason === '') throw new CliUsageError('--reason needs a text');
    } else if (arg.startsWith('-')) {
      throw new CliUsageError(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [given] = positional;
  if (given === undefined || positional.length !== 1) {
    throw new CliUsageError(`platform-admin ${sub} takes exactly one email`);
  }
  const email = given.trim();
  if (email.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new CliUsageError(`not an email address: ${given}`);
  }
  if (reason !== null && reason.length > MAX_REASON) {
    throw new CliUsageError(`--reason is longer than ${String(MAX_REASON)} characters`);
  }
  return { email, reason };
}

/** Parses `process.argv.slice(2)`. Throws CliUsageError on anything it does not know. */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [group, sub, ...rest] = argv;
  if (group === undefined || group === 'help' || group === '--help' || group === '-h') {
    return { kind: 'help' };
  }
  if (group !== 'platform-admin') throw new CliUsageError(`unknown command ${group}`);

  switch (sub) {
    case 'grant':
    case 'revoke':
    case 'reset-2fa':
      return { kind: `platform-admin.${sub}`, ...emailAndReason(sub, rest) };
    case 'list':
      if (rest.length > 0) throw new CliUsageError('platform-admin list takes no arguments');
      return { kind: 'platform-admin.list' };
    case undefined:
      throw new CliUsageError(
        'platform-admin needs a subcommand: grant, revoke, reset-2fa or list',
      );
    default:
      throw new CliUsageError(`unknown platform-admin subcommand ${sub}`);
  }
}
