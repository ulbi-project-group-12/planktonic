// Server CLI of @app/api (UL-543, ADR-0007 §3): actions that only someone with shell access to the
// server may take, such as granting the platform admin role or indexing a channel for the AI. In
// production:
//
//   docker compose exec api node dist/cli.js platform-admin grant <email>
//
// Arguments are parsed before Nest starts, so a usage error never touches the database. Then the
// Nest application context (no HTTP, CliModule) runs the command and closes. docs/platform-admin.md
// is the operator's guide.
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadAiEvalEnv, loadAndJudge } from './cli/ai-eval/ai-eval-target.js';
import { AiIndexCommandService } from './cli/ai-index/ai-index-command.service.js';
import { CliUsageError, parseCliArgs, USAGE } from './cli/cli-args.js';
import { cliActor } from './cli/cli-actor.js';
import { CliModule } from './cli/cli.module.js';
import { PlatformAdminService } from './cli/platform-admin/platform-admin.service.js';
import { type CliOutput, EXIT, runAiCommand, runCommand } from './cli/run-cli.js';

const output: CliOutput = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

async function main(argv: readonly string[]): Promise<number> {
  let command;
  try {
    command = parseCliArgs(argv);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    output.err(`error: ${error.message}`);
    output.err('');
    output.err(USAGE);
    return EXIT.usage;
  }
  if (command.kind === 'help') {
    output.out(USAGE);
    return EXIT.ok;
  }

  if (command.kind === 'ai.eval') return runAiEval(command);
  if (command.kind === 'ai.attacks') {
    // No Nest application: it has a model and nothing else, so neither a database nor Redis.
    loadAiEvalEnv();
    Logger.overrideLogger(['error']);
    const { attackedModel, runAiAttacks } = await import('./cli/ai-attacks/ai-attacks.js');
    return runAiAttacks(attackedModel(process.env), output);
  }

  // abortOnError: false makes a startup failure (an invalid environment included) reject here
  // instead of Nest calling process.exit. Only warnings and errors are logged: stdout is the
  // command's answer.
  const app = await NestFactory.createApplicationContext(CliModule, {
    abortOnError: false,
    logger: ['error', 'warn'],
  });
  try {
    if (command.kind === 'ai.reindex-channel' || command.kind === 'ai.reindex-project') {
      return await runAiCommand(command, app.get(AiIndexCommandService), cliActor(), output);
    }
    return await runCommand(command, app.get(PlatformAdminService), cliActor(), output);
  } finally {
    await app.close();
  }
}

/** Its own context: it needs the worker's environment and the AI pipeline (UL-400). */
async function runAiEval({
  retrievalOnly,
  target,
}: {
  retrievalOnly: boolean;
  target: string | null;
}): Promise<number> {
  // Before Nest starts: the run writes requests and spends the provider's limits.
  const refusal = loadAndJudge(target);
  if (refusal !== null) {
    output.err(`error: ai eval does not run here: ${refusal}`);
    return EXIT.failed;
  }
  // Imported only now: a module validates its environment as it is loaded, and the other commands
  // run without the worker's.
  const { AiEvalModule } = await import('./cli/ai-eval/ai-eval.module.js');
  const { AiEvalService } = await import('./cli/ai-eval/ai-eval.service.js');
  const app = await NestFactory.createApplicationContext(AiEvalModule, {
    abortOnError: false,
    logger: ['error', 'warn'],
  });
  try {
    return await app.get(AiEvalService).run(retrievalOnly, cliActor(), output);
  } finally {
    await app.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    output.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = EXIT.failed;
  },
);
