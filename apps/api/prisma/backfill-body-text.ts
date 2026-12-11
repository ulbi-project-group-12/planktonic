import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { backfillBodyText } from './body-text-backfill.js';

// `pnpm --filter @app/api db:backfill:body-text` (UL-363): re-projects `body_text` of messages
// sent before message search existed, so link addresses and markup stop matching. Search works
// without it (migration 20261210120000_message_search_tsv indexes every existing row); this only
// makes old rows match the way new ones do. Safe to run again and next to a running app.

// Same env-file rule as the Prisma CLI (prisma.config.ts): the repo-root .env is read only in
// development and only when DATABASE_URL is not already exported.
if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) {
  throw new Error('DATABASE_URL is not set');
}

async function main() {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const started = Date.now();
    const changed = await backfillBodyText(prisma);
    console.log(
      `Re-projected body_text of ${String(changed)} messages in ${String(Date.now() - started)}ms`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
