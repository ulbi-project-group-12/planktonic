import { argon2id, hash } from 'argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, ProjectRole, WsRole } from '../src/generated/prisma/client.js';

// Fixed ids keep the seed idempotent: Channel.name is not unique.
const TEST_CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const TEST_USER_ID = '00000000-0000-7000-8000-000000000002';
const OWNER_USER_ID = '00000000-0000-7000-8000-000000000010';
const MEMBER_USER_ID = '00000000-0000-7000-8000-000000000011';
const WORKSPACE_ID = '00000000-0000-7000-8000-000000000020';
const PROJECT_ID = '00000000-0000-7000-8000-000000000030';

const OWNER_PASSWORD = 'e2e-owner-dev-passphrase';
const MEMBER_PASSWORD = 'e2e-member-dev-passphrase';

function assertDevDatabase(connectionString: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('The dev seed must not run with NODE_ENV=production');
  }
  const { hostname } = new URL(connectionString);
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  if (!loopback && process.env.ALLOW_NONLOCAL_DEV_SEED !== 'true') {
    throw new Error(
      'The dev seed only runs against a loopback database. Set ALLOW_NONLOCAL_DEV_SEED=true for a deliberate non-local dev database.',
    );
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (connectionString === undefined) {
    throw new Error('DATABASE_URL is not set');
  }
  assertDevDatabase(connectionString);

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

    const [ownerPasswordHash, memberPasswordHash] = await Promise.all([
      hash(OWNER_PASSWORD, { type: argon2id }),
      hash(MEMBER_PASSWORD, { type: argon2id }),
    ]);
    const owner = await prisma.user.upsert({
      where: { id: OWNER_USER_ID },
      update: { passwordHash: ownerPasswordHash },
      create: {
        id: OWNER_USER_ID,
        name: 'E2E Owner',
        email: 'e2e-owner@users.invalid',
        passwordHash: ownerPasswordHash,
      },
    });
    const member = await prisma.user.upsert({
      where: { id: MEMBER_USER_ID },
      update: { passwordHash: memberPasswordHash },
      create: {
        id: MEMBER_USER_ID,
        name: 'E2E Member',
        email: 'e2e-member@users.invalid',
        passwordHash: memberPasswordHash,
      },
    });

    const workspace = await prisma.workspace.upsert({
      where: { id: WORKSPACE_ID },
      update: { name: 'E2E Workspace', slug: 'e2e-workspace' },
      create: { id: WORKSPACE_ID, name: 'E2E Workspace', slug: 'e2e-workspace' },
    });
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
      update: { workspaceId: workspace.id, key: 'E2E', name: 'E2E Project' },
      create: {
        id: PROJECT_ID,
        workspaceId: workspace.id,
        key: 'E2E',
        name: 'E2E Project',
        description: 'Project for local development and browser tests',
      },
    });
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

    const channel = await prisma.channel.upsert({
      where: { id: TEST_CHANNEL_ID },
      update: {},
      create: { id: TEST_CHANNEL_ID, name: 'general', description: 'Test channel' },
    });
    console.log(
      `Seeded users ${owner.email}, ${member.email}; workspace ${workspace.slug}; project ${project.key}; channel ${channel.name}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
