import {
  AiIndexCommandError,
  type AiIndexCommandService,
} from './ai-index/ai-index-command.service.js';
import type { CliCommand } from './cli-args.js';
import type { PlatformAdminRow } from './platform-admin/platform-admin.repository.js';
import {
  type CliActor,
  PlatformAdminError,
  type PlatformAdminService,
} from './platform-admin/platform-admin.service.js';

export interface CliOutput {
  out(line: string): void;
  err(line: string): void;
}

/** Exit codes of cli.ts: 0 done, 1 refused or failed, 2 wrong usage. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

function date(value: Date | null): string {
  return value === null ? '-' : value.toISOString();
}

function table(admins: readonly PlatformAdminRow[]): string[] {
  const header = ['EMAIL', 'NAME', '2FA', 'DEACTIVATED', 'ID'];
  const rows: string[][] = [
    header,
    ...admins.map((a) => [
      a.email,
      a.name,
      a.totpEnabledAt === null ? 'off' : 'on',
      date(a.deactivatedAt),
      a.id,
    ]),
  ];
  const widths = header.map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0)));
  return rows.map((r) =>
    r
      .map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd(),
  );
}

/** The `ai` commands; refusals and exit codes as in {@link runCommand}. */
export async function runAiCommand(
  command: Extract<CliCommand, { kind: 'ai.reindex-channel' | 'ai.reindex-project' }>,
  service: AiIndexCommandService,
  actor: CliActor,
  output: CliOutput,
): Promise<number> {
  try {
    if (command.kind === 'ai.reindex-channel') {
      const { name } = await service.reindexChannel({ ...command, actor });
      output.out(`Indexing of #${name} (${command.channelId}) is queued.`);
    } else {
      const { key } = await service.reindexProject({ ...command, actor });
      output.out(`Indexing of the project ${key} (${command.projectId}) is queued.`);
    }
    output.out(
      'Nothing is sent while the AI is switched off or the worker has no EMBED_* variables.',
    );
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof AiIndexCommandError)) throw error;
    output.err(`error [${error.code}]: ${error.message}`);
    return EXIT.failed;
  }
}

/**
 * Runs one `platform-admin` command and returns the exit code. A PlatformAdminError is the
 * operator's to fix: its message and hint go to stderr. Anything else propagates to cli.ts, which
 * prints it and exits with 1.
 */
export async function runCommand(
  command: Extract<CliCommand, { kind: `platform-admin.${string}` }>,
  service: PlatformAdminService,
  actor: CliActor,
  output: CliOutput,
): Promise<number> {
  try {
    switch (command.kind) {
      case 'platform-admin.grant': {
        const user = await service.grant({ ...command, actor });
        output.out(`Granted PLATFORM_ADMIN to ${user.email} (${user.id}).`);
        output.out('They open the admin area after signing in and entering a 2FA code.');
        break;
      }
      case 'platform-admin.revoke': {
        const user = await service.revoke({ ...command, actor });
        output.out(`Revoked PLATFORM_ADMIN from ${user.email} (${user.id}).`);
        break;
      }
      case 'platform-admin.reset-2fa': {
        const user = await service.resetTwoFactor({ ...command, actor });
        output.out(`Two-factor authentication of ${user.email} (${user.id}) is off.`);
        output.out(
          'They keep the role; the admin area stays closed until they turn 2FA on again in ' +
            'the account settings.',
        );
        break;
      }
      case 'platform-admin.list': {
        const admins = await service.list({ actor });
        if (admins.length === 0) {
          output.out('No platform admins.');
        } else {
          for (const line of table(admins)) output.out(line);
        }
        break;
      }
    }
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof PlatformAdminError)) throw error;
    output.err(`error [${error.code}]: ${error.message}`);
    if (error.hint !== undefined) output.err(error.hint);
    return EXIT.failed;
  }
}
