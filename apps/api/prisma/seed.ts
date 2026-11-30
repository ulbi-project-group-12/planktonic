import { PrismaPg } from '@prisma/adapter-pg';
import { ChannelRole, ChannelType, ProjectRole, WsRole } from '../src/generated/prisma/client.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

// Fixed ids keep the seed idempotent: Channel.name is not unique.
const TEST_CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const TEST_USER_ID = '00000000-0000-7000-8000-000000000002';
const TEST_WORKSPACE_ID = '00000000-0000-7000-8000-000000000003';
const TEST_PROJECT_ID = '00000000-0000-7000-8000-000000000004';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined) {
    throw new Error('DATABASE_URL is not set');
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const user = await prisma.user.upsert({
      where: { id: TEST_USER_ID },
      update: {},
      create: {
        id: TEST_USER_ID,
        name: 'test-user',
        email: 'test-user@users.invalid',
        passwordHash: '!',
      },
    });
    console.log(`Seeded user ${user.name} (${user.id})`);
    const workspace = await prisma.workspace.upsert({
      where: { id: TEST_WORKSPACE_ID },
      update: {},
      create: {
        id: TEST_WORKSPACE_ID,
        name: 'Test team',
        slug: 'test-team',
        members: { create: { userId: user.id, role: WsRole.OWNER } },
      },
    });
    console.log(`Seeded workspace ${workspace.name} (${workspace.id})`);
    const project = await prisma.project.upsert({
      where: { id: TEST_PROJECT_ID },
      update: {},
      create: {
        id: TEST_PROJECT_ID,
        workspaceId: workspace.id,
        key: 'TEST',
        name: 'Test project',
        members: { create: { userId: user.id, role: ProjectRole.ADMIN } },
      },
    });
    console.log(`Seeded project ${project.name} (${project.id})`);
    const channel = await prisma.channel.upsert({
      where: { id: TEST_CHANNEL_ID },
      update: {},
      create: {
        id: TEST_CHANNEL_ID,
        workspaceId: workspace.id,
        projectId: project.id,
        type: ChannelType.PUBLIC,
        name: 'general',
        description: 'Test channel',
        createdById: user.id,
        members: { create: { userId: user.id, role: ChannelRole.ADMIN } },
      },
    });
    console.log(`Seeded channel ${channel.name ?? 'unnamed'} (${channel.id})`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
