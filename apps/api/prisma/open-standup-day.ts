import { PrismaPg } from '@prisma/adapter-pg';
import type { PrismaService } from '../src/core/prisma/prisma.service.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { StandupRunRepository } from '../src/modules/standups/standup-run.repository.js';

// For browser tests: opens today's standup of a project as the worker does at its scheduled time,
// without the reminders.
const [slug, key] = process.argv.slice(2);
if (!slug || !key) {
  throw new Error('Usage: tsx prisma/open-standup-day.ts <workspace slug> <project key>');
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL must be set');
}

async function main(
  workspaceSlug: string,
  projectKey: string,
  connectionString: string,
): Promise<void> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const config = await prisma.standupConfig.findFirstOrThrow({
      where: { project: { key: projectKey, workspace: { slug: workspaceSlug } } },
      select: { id: true },
    });
    const runs = new StandupRunRepository(prisma as unknown as PrismaService);
    const { status } = await runs.openRun(config.id, new Date());
    if (status !== 'created') throw new Error(`The standup day was not opened: ${status}`);
  } finally {
    await prisma.$disconnect();
  }
}

main(slug, key, databaseUrl).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
