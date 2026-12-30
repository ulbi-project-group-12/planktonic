// `pnpm --filter @app/api db:seed:ai-eval [--remove]` (UL-400); in the server image
// `node dist/cli/ai-eval/ai-eval-seed.main.js --target <host>` (ai-eval-target.ts). The default seed does not include this workspace.

import { EVAL_CHANNELS, EVAL_MESSAGES } from './ai-eval-data.js';
import { EVAL_SLUG } from './ai-eval-ids.js';
import { aiEvalRefusal, loadAiEvalEnv, parseSeedArgs } from './ai-eval-target.js';
import { openAiEvalDatabase, removeAiEval, seedAiEval } from './ai-eval-seed.repository.js';

async function main(args: readonly string[]): Promise<void> {
  const { remove, target } = parseSeedArgs(args);
  loadAiEvalEnv();
  const refusal = aiEvalRefusal(process.env, target);
  if (refusal !== null) throw new Error(`The eval seed does not run here: ${refusal}`);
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
