// `pnpm --filter @app/api db:seed:ai-eval [--remove]` (UL-400); in the server image
// `node dist/cli/ai-eval/ai-eval-seed.main.js`. The default seed does not include this workspace.

import { existsSync } from 'node:fs';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../../core/config/env-file.js';
import { EVAL_CHANNELS, EVAL_MESSAGES } from './ai-eval-data.js';
import { EVAL_SLUG } from './ai-eval-ids.js';
import { openAiEvalDatabase, removeAiEval, seedAiEval } from './ai-eval-seed.repository.js';

async function main(args: readonly string[]): Promise<void> {
  // The rule of prisma/seed.ts.
  const nodeEnv = process.env.NODE_ENV ?? '';
  if (!['', 'development', 'test'].includes(nodeEnv)) {
    throw new Error(
      `The eval seed must not run in production (NODE_ENV=${nodeEnv}); ` +
        'it runs only with NODE_ENV unset, development or test',
    );
  }
  const remove = args[0] === '--remove';
  if (args.length > (remove ? 1 : 0)) throw new Error('The only option is --remove');
  if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
    process.loadEnvFile(ROOT_ENV_FILE);
  }
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined) throw new Error('DATABASE_URL is not set');
  const prisma = openAiEvalDatabase(connectionString);
  try {
    if (remove) {
      await removeAiEval(prisma);
      console.log(`Removed the workspace ${EVAL_SLUG}`);
      return;
    }
    await seedAiEval(prisma);
    console.log(
      `Seeded the workspace ${EVAL_SLUG}: ${String(EVAL_MESSAGES.length)} messages. Index its channels:`,
    );
    for (const { id, name } of EVAL_CHANNELS) console.log(`  ai reindex-channel ${id}  # ${name}`);
  } finally {
    await prisma.$disconnect();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
