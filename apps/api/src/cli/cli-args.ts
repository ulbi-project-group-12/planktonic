// Argument parsing of the server CLI (cli.ts, UL-543). Pure: no Nest, no database, so a usage error
// is reported before anything connects and the parser is unit-tested on its own.

/** A command the CLI can run. `reason` is free text written to the audit record. */
export type CliCommand =
  | { kind: 'help' }
  | { kind: 'platform-admin.grant'; email: string; reason: string | null }
  | { kind: 'platform-admin.revoke'; email: string; reason: string | null }
  | { kind: 'platform-admin.reset-2fa'; email: string; reason: string | null }
  | { kind: 'platform-admin.list' }
  | { kind: 'ai.reindex-channel'; channelId: string; reason: string | null }
  | { kind: 'ai.reindex-project'; projectId: string; reason: string | null }
  | { kind: 'ai.eval'; retrievalOnly: boolean; target: string | null }
  | { kind: 'ai.attacks' };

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
  ai reindex-channel <channel id> [--reason <text>]
      Index the messages and threads of a public or private channel for the AI search. The worker
      does it in the background; what is already indexed and unchanged is not sent to the model
      again. Texts the provider refused are sent again by every run.
  ai reindex-project <project id> [--reason <text>]
      Index the tasks, decisions and standup answers of a project for the AI search, and drop the
      chunks of those that are gone. As with a channel, the worker does it in the background and
      what is already indexed and unchanged is not sent again. Texts the provider refused are
      sent again by every run.
  ai eval [--retrieval] [--target <host>]
      Ask the reference questions of the workspace ai-eval and print how they were answered;
      --retrieval runs the search only. Run in the worker's environment. Anywhere but a local
      setup --target must name the web host of a staging stack; production is refused
      (apps/api/README.md, "Checking answer quality").
  ai attacks
      Put planted instructions before the chat model of the environment (OPENAI_*, AI_CHAT_MODEL)
      and print whether it followed them and whether the server's checks held. Uses invented texts
      only, reads and writes no database (apps/api/README.md, "Planted instructions").
  help
      Print this text.

Every command except help and ai attacks is written to the audit journal with actor "cli", the host name and
the OS user. Exit codes: 0 done, 1 refused or failed, 2 wrong usage.`;

const MAX_EMAIL = 320;
const MAX_REASON = 2000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** `[--reason <text>]` around one positional argument; anything else is a usage error. */
function oneAndReason(
  command: string,
  what: string,
  rest: readonly string[],
): { given: string; reason: string | null } {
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
    throw new CliUsageError(`${command} takes exactly one ${what}`);
  }
  if (reason !== null && reason.length > MAX_REASON) {
    throw new CliUsageError(`--reason is longer than ${String(MAX_REASON)} characters`);
  }
  return { given, reason };
}

function emailAndReason(
  sub: string,
  rest: readonly string[],
): { email: string; reason: string | null } {
  const { given, reason } = oneAndReason(`platform-admin ${sub}`, 'email', rest);
  const email = given.trim();
  if (email.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new CliUsageError(`not an email address: ${given}`);
  }
  return { email, reason };
}

function parseEval(args: readonly string[]): CliCommand {
  const rest = [...args];
  let retrievalOnly = false;
  let target: string | null = null;
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === '--retrieval' && !retrievalOnly) retrievalOnly = true;
    else if (arg === '--target' && target === null && rest[0] && !rest[0].startsWith('-')) {
      target = rest.shift() ?? null;
    } else throw new CliUsageError('ai eval takes only --retrieval and --target <host>');
  }
  return { kind: 'ai.eval', retrievalOnly, target };
}

function parseAiCommand(sub: string | undefined, rest: readonly string[]): CliCommand {
  if (sub === undefined) {
    throw new CliUsageError(
      'ai needs a subcommand: reindex-channel, reindex-project, eval or attacks',
    );
  }
  if (sub === 'eval') return parseEval(rest);
  if (sub === 'attacks') {
    if (rest.length > 0) throw new CliUsageError('ai attacks takes no arguments');
    return { kind: 'ai.attacks' };
  }
  if (sub !== 'reindex-channel' && sub !== 'reindex-project') {
    throw new CliUsageError(`unknown ai subcommand ${sub}`);
  }
  const what = sub === 'reindex-channel' ? 'channel' : 'project';
  const { given, reason } = oneAndReason(`ai ${sub}`, `${what} id`, rest);
  const id = given.trim().toLowerCase();
  if (!UUID.test(id)) throw new CliUsageError(`not a ${what} id: ${given}`);
  return sub === 'reindex-channel'
    ? { kind: 'ai.reindex-channel', channelId: id, reason }
    : { kind: 'ai.reindex-project', projectId: id, reason };
}

/** Parses `process.argv.slice(2)`. Throws CliUsageError on anything it does not know. */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [group, sub, ...rest] = argv;
  if (group === undefined || group === 'help' || group === '--help' || group === '-h') {
    return { kind: 'help' };
  }
  if (group === 'ai') return parseAiCommand(sub, rest);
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
