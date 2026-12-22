import type { PrismaService } from '../src/core/prisma/prisma.service.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { StandupRunRepository } from '../src/modules/standups/standup-run.repository.js';

/**
 * Opens the standup day of a project as the worker does at its scheduled time, without the
 * reminders. A day that the worker has opened meanwhile is as good; any other outcome is an error.
 */
export async function openStandupDay(
  prisma: PrismaClient,
  workspaceSlug: string,
  projectKey: string,
  at: Date,
): Promise<void> {
  const config = await prisma.standupConfig.findFirstOrThrow({
    where: { project: { key: projectKey, workspace: { slug: workspaceSlug } } },
    select: { id: true },
  });
  const runs = new StandupRunRepository(prisma as unknown as PrismaService);
  const { status } = await runs.openRun(config.id, at);
  if (status !== 'created' && status !== 'exists') {
    throw new Error(`The standup day was not opened: ${status}`);
  }
}
