import { PrismaPg } from '@prisma/adapter-pg';
import { argon2id, hash } from 'argon2';
import { BASE_BOARD_COLUMNS } from '../src/core/prisma/base-board-columns.js';
import { ChannelRole, ChannelType, ProjectRole, WsRole } from '../src/generated/prisma/client.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

// Fixed ids keep the seed idempotent: Channel.name is not unique. The workspace and project ids
// predate the member user, so databases seeded before UL-156 are updated in place.
const TEST_CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const OWNER_USER_ID = '00000000-0000-7000-8000-000000000002';
const WORKSPACE_ID = '00000000-0000-7000-8000-000000000003';
const PROJECT_ID = '00000000-0000-7000-8000-000000000004';
const MEMBER_USER_ID = '00000000-0000-7000-8000-000000000005';

interface SeedUser {
  id: string;
  name: string;
  email: string;
  password: string;
}

const ownerUser: SeedUser = {
  id: OWNER_USER_ID,
  name: 'Dev Owner',
  email: 'owner@users.invalid',
  password: 'owner-dev-password',
};

const memberUser: SeedUser = {
  id: MEMBER_USER_ID,
  name: 'Dev Member',
  email: 'member@users.invalid',
  password: 'member-dev-password',
};

async function upsertUser(prisma: PrismaClient, user: SeedUser) {
  const passwordHash = await hash(user.password, { type: argon2id });
  return prisma.user.upsert({
    where: { id: user.id },
    update: {
      name: user.name,
      email: user.email,
      passwordHash,
      deactivatedAt: null,
      // The seed addresses cannot receive letters, so the users are confirmed here: UL-158's
      // gate would otherwise lock every development database out of the app.
      emailVerifiedAt: new Date(),
    },
    create: {
      id: user.id,
      name: user.name,
      email: user.email,
      passwordHash,
      emailVerifiedAt: new Date(),
    },
  });
}

async function main(): Promise<void> {
  // The api's rule (src/core/config/env.ts): unset or empty NODE_ENV means development. Anything
  // else than development or test, a typo included, is refused before connecting.
  const nodeEnv = process.env.NODE_ENV ?? '';
  if (!['', 'development', 'test'].includes(nodeEnv)) {
    throw new Error(
      `The development seed must not run in production (NODE_ENV=${nodeEnv}); ` +
        'it runs only with NODE_ENV unset, development or test',
    );
  }
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined) {
    throw new Error('DATABASE_URL is not set');
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const owner = await upsertUser(prisma, ownerUser);
    const member = await upsertUser(prisma, memberUser);
    console.log(`Seeded users ${owner.email} and ${member.email}`);

    const workspace = await prisma.workspace.upsert({
      where: { id: WORKSPACE_ID },
      update: { name: 'Development', slug: 'dev' },
      create: { id: WORKSPACE_ID, name: 'Development', slug: 'dev' },
    });
    console.log(`Seeded workspace ${workspace.slug} (${workspace.id})`);

    await prisma.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId: workspace.id, userId: owner.id } },
      update: { role: WsRole.OWNER },
      create: { workspaceId: workspace.id, userId: owner.id, role: WsRole.OWNER },
    });
    await prisma.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId: workspace.id, userId: member.id } },
      update: { role: WsRole.MEMBER },
      create: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
    });

    const project = await prisma.project.upsert({
      where: { id: PROJECT_ID },
      update: {
        workspaceId: workspace.id,
        key: 'DEV',
        name: 'Development',
        description: 'Seed project for local development and e2e tests',
      },
      create: {
        id: PROJECT_ID,
        workspaceId: workspace.id,
        key: 'DEV',
        name: 'Development',
        description: 'Seed project for local development and e2e tests',
      },
    });
    console.log(`Seeded project ${project.key} (${project.id})`);

    await prisma.projectMember.upsert({
      where: { projectId_userId: { projectId: project.id, userId: owner.id } },
      update: { role: ProjectRole.ADMIN },
      create: { projectId: project.id, userId: owner.id, role: ProjectRole.ADMIN },
    });
    await prisma.projectMember.upsert({
      where: { projectId_userId: { projectId: project.id, userId: member.id } },
      update: { role: ProjectRole.MEMBER },
      create: { projectId: project.id, userId: member.id, role: ProjectRole.MEMBER },
    });

    for (const column of BASE_BOARD_COLUMNS) {
      const existing = await prisma.boardColumn.findFirst({
        where: { projectId: project.id, category: column.category },
        select: { id: true },
      });
      if (!existing) {
        await prisma.boardColumn.create({ data: { projectId: project.id, ...column } });
      }
    }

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
        createdById: owner.id,
        members: { create: { userId: owner.id, role: ChannelRole.ADMIN } },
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
