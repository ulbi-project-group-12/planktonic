import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { argon2id, hash } from 'argon2';
import { ChannelRole, ChannelType, ProjectRole, WsRole } from '../src/generated/prisma/client.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { messagePlainText } from '../src/modules/messages/message-plain-text.js';
import {
  LONG_CHANNEL_ID,
  MEMBER_USER_ID,
  OWNER_USER_ID,
  PROJECT_ID,
  WORKSPACE_ID,
} from './seed-ids.js';
import { uuidv5 } from './seed-uuid.js';

// Long-history channel seed (UL-188, UL-425): a PUBLIC channel `long-history` in workspace `dev` /
// project `DEV` filled with SEED_MESSAGE_COUNT messages (default 5000) so the virtualization
// spike and, later, UL-199's demo and UL-425's load seed have a realistic long feed. Requires
// `pnpm db:seed` first — it reuses that seed's workspace, project and users and never creates
// them itself.
//
// Load seed (UL-425): `--load` (`pnpm db:seed:load`) switches the defaults to 10 000 messages and
// 50 extra users `load-01@users.invalid`.. — separate accounts, because rate limits count per user
// and 50 clients under one account would hit RATE_LIMITED. Every extra user is a member of
// workspace `dev`, project `DEV` and the channel (without those the channel answers 404, ADR-0002),
// and the messages are spread over all members. SEED_MESSAGE_COUNT / SEED_USER_COUNT override
// either preset. Users are only ever added: a later run with fewer users leaves the others alone.
//
// Safety rules (a wrong row here deletes real-looking history):
// - the channel id is fixed; if a channel with that id exists but is not our `long-history`
//   fixture, the script stops instead of touching it;
// - `long-history` is unique per workspace, so a name taken by another channel also stops it;
// - only this channel's messages are deleted — inside one transaction together with the
//   `last_seq` update, so a failure leaves the channel untouched.

const CHANNEL_NAME = 'long-history';
/** `--load` is the load-test preset (UL-426, UL-428); without it the UL-188 defaults apply. */
const LOAD_PRESET = process.argv.slice(2).includes('--load');
const DEFAULT_MESSAGE_COUNT = LOAD_PRESET ? 10_000 : 5000;
const DEFAULT_USER_COUNT = LOAD_PRESET ? 50 : 0;
const MAX_USER_COUNT = 999;
/** Development-only password of every load user, documented in the README next to the dev seed's. */
const DEFAULT_LOAD_PASSWORD = 'load-dev-password';
const INSERT_BATCH = 500;
/** Messages sit one minute apart, newest last; a deterministic jitter keeps heights of the feed realistic. */
const MINUTE_MS = 60_000;

// Same env rule as seed.ts: unset/empty NODE_ENV means development; anything else is refused
// before connecting. `production` (or a typo) must never get a 5000-message fixture channel.
const nodeEnv = process.env.NODE_ENV ?? '';
if (!['', 'development', 'test'].includes(nodeEnv)) {
  throw new Error(
    `The long-history seed must not run in production (NODE_ENV=${nodeEnv}); ` +
      'it runs only with NODE_ENV unset, development or test',
  );
}

// Same env-file rule as the Prisma CLI (prisma.config.ts): the repo-root .env is read only in
// development and only when DATABASE_URL is not already exported.
if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) {
  throw new Error('DATABASE_URL is not set');
}

const count = Number(process.env.SEED_MESSAGE_COUNT ?? DEFAULT_MESSAGE_COUNT);
if (!Number.isInteger(count) || count < 1) {
  throw new Error(
    `SEED_MESSAGE_COUNT must be a positive integer, got "${process.env.SEED_MESSAGE_COUNT ?? ''}"`,
  );
}

const userCount = Number(process.env.SEED_USER_COUNT ?? DEFAULT_USER_COUNT);
if (!Number.isInteger(userCount) || userCount < 0 || userCount > MAX_USER_COUNT) {
  throw new Error(
    `SEED_USER_COUNT must be an integer from 0 to ${String(MAX_USER_COUNT)}, ` +
      `got "${process.env.SEED_USER_COUNT ?? ''}"`,
  );
}

const loadPassword = process.env.SEED_USER_PASSWORD ?? DEFAULT_LOAD_PASSWORD;
if (loadPassword.length < 8) {
  throw new Error('SEED_USER_PASSWORD must be at least 8 characters');
}

interface LoadUser {
  id: string;
  name: string;
  email: string;
}

/** Load user n (1-based): the id is a UUIDv5 of its number, so every run upserts the same row. */
function loadUser(n: number): LoadUser {
  const label = String(n).padStart(2, '0');
  return {
    id: uuidv5(`seed:user:load-${String(n)}`),
    name: `Load User ${label}`,
    email: `load-${label}@users.invalid`,
  };
}

/** Deterministic PRNG (mulberry32): the same bodies and timestamps on every run. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BODY_TEMPLATES = [
  (i: number) => `Short note #${String(i)}: staging sync is done.`,
  (i: number) =>
    `Message #${String(i)}: rolled the migration out to staging, verified rollback on a ` +
    'database copy. The e2e run is green, good to merge.',
  (i: number) =>
    `Long report #${String(i)}.\n\nThis sprint closed ${String((i % 7) + 3)} tickets: two on ` +
    'realtime, one on design and the rest minor fixes. No blockers; the next step is a load ' +
    'run on a longer channel to catch feed degradation before the release.',
  (i: number) =>
    '```ts\nconst page = await fetchMessages(channelId, { beforeSeq: String(cursor), limit: 100 });\n' +
    `// page ${String(i)}: hasMore = ${String(i % 2 === 0)}\n` +
    'const rows = page.messages.map(toRow);\n```',
  (i: number) =>
    `Discussion link #${String(i)}: https://tracker.example.invalid/tickets/UL-${String(180 + (i % 40))} ` +
    '— screenshots and before/after measurements are attached there too.',
  (i: number) =>
    `Question #${String(i)}: does anyone else see a delay opening a long channel on mobile? ` +
    'My first scroll freezes for about five seconds.',
  (i: number) =>
    `Reply #${String(i)}: yes, saw the same. Without list virtualization the DOM balloons ` +
    'to thousands of nodes — that is the freeze. See UL-188/UL-189.',
  (i: number) =>
    `Multiline message #${String(i)}:\n- first point\n- second point, wrapped\n` +
    '- third point, long enough that the line definitely wraps to the next one',
] as const;

const [firstTemplate] = BODY_TEMPLATES;

function messageBody(rng: () => number, seq: number): string {
  // `?? firstTemplate`: under noUncheckedIndexedAccess indexing still returns `| undefined`;
  // destructuring a const tuple does not, so the fallback needs no assertion.
  return (BODY_TEMPLATES[Math.floor(rng() * BODY_TEMPLATES.length)] ?? firstTemplate)(seq);
}

/**
 * Idempotency key of the seeded message `seq` (decision of 2026-12-04): a UUIDv5 in the seed's
 * own namespace, the same on every run. A run replaces the channel's messages wholesale, so keys
 * of an earlier format (UL-188's zero-time v7) are deleted with their rows, never duplicated.
 */
function clientMsgId(channelId: string, seq: number): string {
  return uuidv5(`seed:${channelId}:${String(seq)}`);
}

function assertLongChannel(channel: {
  workspaceId: string;
  projectId: string | null;
  type: ChannelType;
  name: string | null;
  createdById: string;
}): void {
  const ours =
    channel.workspaceId === WORKSPACE_ID &&
    channel.projectId === PROJECT_ID &&
    channel.type === 'PUBLIC' &&
    channel.name === CHANNEL_NAME &&
    channel.createdById === OWNER_USER_ID;
  if (!ours) {
    throw new Error(
      `Channel ${LONG_CHANNEL_ID} exists but is not the long-history fixture ` +
        `(workspaceId=${channel.workspaceId}, name=${channel.name ?? 'null'}, type=${channel.type}) — ` +
        'refusing to touch it',
    );
  }
}

/**
 * Upserts the load users with their workspace and project memberships. One argon2id hash is
 * shared by all of them: 50 separate hashes would add seconds to every run.
 */
async function upsertLoadUsers(
  prisma: PrismaClient,
  users: readonly LoadUser[],
  workspaceId: string,
  projectId: string,
): Promise<void> {
  if (users.length === 0) {
    return;
  }
  // Emails are unique case-insensitively (users_email_lower_key). An address taken by a different
  // account (someone registered it by hand) must stop the seed, not be taken over.
  const taken = await prisma.user.findMany({
    where: {
      OR: users.map((user) => ({ email: { equals: user.email, mode: 'insensitive' as const } })),
      id: { notIn: users.map((user) => user.id) },
    },
    select: { id: true, email: true },
  });
  if (taken.length > 0) {
    throw new Error(
      `Load user emails already belong to other accounts: ${taken.map((user) => user.email).join(', ')} ` +
        '— refusing to continue',
    );
  }

  const passwordHash = await hash(loadPassword, { type: argon2id });
  for (const user of users) {
    await prisma.user.upsert({
      where: { id: user.id },
      update: {
        name: user.name,
        email: user.email,
        passwordHash,
        deactivatedAt: null,
        // `.invalid` addresses cannot receive letters, so the accounts are confirmed here, as in
        // seed.ts.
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
    await prisma.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId, userId: user.id } },
      update: { role: WsRole.MEMBER },
      create: { workspaceId, userId: user.id, role: WsRole.MEMBER },
    });
    await prisma.projectMember.upsert({
      where: { projectId_userId: { projectId, userId: user.id } },
      update: { role: ProjectRole.MEMBER },
      create: { projectId, userId: user.id, role: ProjectRole.MEMBER },
    });
  }
}

async function main(): Promise<void> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    // Preconditions: the base seed owns workspace/project/users; without it there is nothing
    // safe to attach the channel to.
    const [workspace, project, owner, member] = await Promise.all([
      prisma.workspace.findUnique({ where: { id: WORKSPACE_ID } }),
      prisma.project.findUnique({ where: { id: PROJECT_ID } }),
      prisma.user.findUnique({ where: { id: OWNER_USER_ID } }),
      prisma.user.findUnique({ where: { id: MEMBER_USER_ID } }),
    ]);
    if (!workspace || !project || !owner || !member) {
      throw new Error(
        'Seed fixtures are missing (workspace dev / project DEV / owner / member). ' +
          'Run `pnpm db:seed` first.',
      );
    }
    if (project.workspaceId !== workspace.id) {
      throw new Error(`Project ${PROJECT_ID} does not belong to workspace ${WORKSPACE_ID}`);
    }

    const loadUsers = Array.from({ length: userCount }, (_, i) => loadUser(i + 1));
    await upsertLoadUsers(prisma, loadUsers, workspace.id, project.id);

    const started = Date.now();
    await prisma.$transaction(
      async (tx) => {
        // Identity check inside the transaction: whatever we are about to delete must be our
        // fixture channel, and its name must not be squatted by a different channel.
        const byId = await tx.channel.findUnique({ where: { id: LONG_CHANNEL_ID } });
        if (byId) {
          assertLongChannel(byId);
        } else {
          const nameTaken = await tx.channel.findFirst({
            where: {
              workspaceId: workspace.id,
              name: { equals: CHANNEL_NAME, mode: 'insensitive' },
            },
          });
          if (nameTaken) {
            throw new Error(
              `Channel name "${CHANNEL_NAME}" is already used by ${nameTaken.id} — refusing to continue`,
            );
          }
        }

        const channel = await tx.channel.upsert({
          where: { id: LONG_CHANNEL_ID },
          update: {
            name: CHANNEL_NAME,
            description: 'Long-history seed channel (UL-188)',
            archivedAt: null,
          },
          create: {
            id: LONG_CHANNEL_ID,
            workspaceId: workspace.id,
            projectId: project.id,
            type: ChannelType.PUBLIC,
            name: CHANNEL_NAME,
            description: 'Long-history seed channel (UL-188)',
            createdById: owner.id,
          },
        });
        await tx.channelMember.upsert({
          where: { channelId_userId: { channelId: channel.id, userId: owner.id } },
          update: { role: ChannelRole.ADMIN },
          create: { channelId: channel.id, userId: owner.id, role: ChannelRole.ADMIN },
        });
        for (const user of [member, ...loadUsers]) {
          await tx.channelMember.upsert({
            where: { channelId_userId: { channelId: channel.id, userId: user.id } },
            update: { role: ChannelRole.MEMBER },
            create: { channelId: channel.id, userId: user.id, role: ChannelRole.MEMBER },
          });
        }

        // tasks.source_message_id is RESTRICT: a re-run would fail the delete as soon as a task
        // was created from one of these messages. The fixture channel is regenerated wholesale,
        // so its tasks' source links are dropped first, in the same transaction.
        await tx.task.updateMany({
          where: { sourceMessage: { channelId: channel.id } },
          data: { sourceMessageId: null },
        });
        // tasks.thread_root_id is RESTRICT too (UL-288); a reply-sourced task's root can differ
        // from its source, so the roots are dropped by their own channel.
        await tx.task.updateMany({
          where: { threadRoot: { channelId: channel.id } },
          data: { threadRootId: null },
        });
        // Mentions go with their messages (Cascade) and forwards elsewhere keep their copy
        // (SetNull). Read pointers would point into the old feed, so every member starts unread.
        await tx.message.deleteMany({ where: { channelId: channel.id } });
        await tx.channelReadState.deleteMany({ where: { channelId: channel.id } });

        // Authors take turns: owner, member, load-01, load-02, … — every member has messages.
        const authors = [owner.id, member.id, ...loadUsers.map((user) => user.id)];
        const rng = mulberry32(188);
        const base = Date.now() - count * MINUTE_MS;
        for (let offset = 0; offset < count; offset += INSERT_BATCH) {
          const batch = [];
          for (let i = offset; i < Math.min(offset + INSERT_BATCH, count); i++) {
            const seq = BigInt(i + 1);
            const body = messageBody(rng, i + 1);
            const authorId = authors[i % authors.length] ?? owner.id;
            batch.push({
              channelId: channel.id,
              seq,
              authorId,
              clientMsgId: clientMsgId(channel.id, i + 1),
              body,
              bodyText: messagePlainText(body),
              createdAt: new Date(base + i * MINUTE_MS + Math.floor(rng() * 50) * 1000),
            });
          }
          await tx.message.createMany({ data: batch });
        }

        await tx.channel.update({
          where: { id: channel.id },
          data: { lastSeq: BigInt(count) },
        });
      },
      { timeout: 120_000, maxWait: 10_000 },
    );

    console.log(
      `Seeded channel "${CHANNEL_NAME}" (${LONG_CHANNEL_ID}) with ${String(count)} messages ` +
        `and ${String(userCount)} load users in ${String(Date.now() - started)}ms`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
