import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { requireE2eDatabase } from './e2e-database.js';

// For browser tests: connects a made-up repository to the channel's project, with that channel as
// the notification channel, as the connect flow does once GitHub has confirmed the choice. The
// stand has no GitHub. The project must have no repository yet.
const [channelId, repoId] = process.argv.slice(2);
if (!channelId || !repoId) {
  throw new Error('Usage: tsx prisma/e2e-connect-repo.ts <channel id> <repository id>');
}

async function main(notifyChannelId: string, id: bigint, connectionString: string): Promise<void> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const { projectId, createdById } = await prisma.channel.findUniqueOrThrow({
      where: { id: notifyChannelId },
      select: { projectId: true, createdById: true },
    });
    if (!projectId) throw new Error('The channel belongs to no project');
    await prisma.projectRepo.create({
      data: {
        project: { connect: { id: projectId } },
        // The installation's id is the repository's, as in the test's deliveries.
        installation: {
          create: { id, accountId: id, accountLogin: 'Codertocat', accountType: 'User' },
        },
        repoId: id,
        fullName: 'Codertocat/Hello-World',
        isPrivate: false,
        notifyChannel: { connect: { id: notifyChannelId } },
        ...(createdById ? { connectedBy: { connect: { id: createdById } } } : {}),
      },
    });
  } finally {
    await prisma.$disconnect();
  }
}

main(channelId, BigInt(repoId), requireE2eDatabase(process.env)).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
