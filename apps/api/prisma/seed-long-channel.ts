import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { ChannelRole, ChannelType } from '../src/generated/prisma/client.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import {
  LONG_CHANNEL_ID,
  MEMBER_USER_ID,
  OWNER_USER_ID,
  PROJECT_ID,
  WORKSPACE_ID,
} from './seed-ids.js';

// Long-history channel seed (UL-188): a PUBLIC channel `long-history` in workspace `dev` /
// project `DEV` filled with SEED_MESSAGE_COUNT messages (default 5000) so the virtualization
// spike and, later, UL-199's demo and UL-425's load seed have a realistic long feed. Requires
// `pnpm db:seed` first — it reuses that seed's workspace, project and users and never creates
// them itself.
//
// Safety rules (a wrong row here deletes real-looking history):
// - the channel id is fixed; if a channel with that id exists but is not our `long-history`
//   fixture, the script stops instead of touching it;
// - `long-history` is unique per workspace, so a name taken by another channel also stops it;
// - only this channel's messages are deleted — inside one transaction together with the
//   `last_seq` update, so a failure leaves the channel untouched.

const CHANNEL_NAME = 'long-history';
const DEFAULT_MESSAGE_COUNT = 5000;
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

/** Deterministic UUID-shaped key: unique per index, stable across runs. */
function clientMsgId(index: number): string {
  return `00000000-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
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
        await tx.channelMember.upsert({
          where: { channelId_userId: { channelId: channel.id, userId: member.id } },
          update: { role: ChannelRole.MEMBER },
          create: { channelId: channel.id, userId: member.id, role: ChannelRole.MEMBER },
        });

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
        await tx.message.deleteMany({ where: { channelId: channel.id } });

        const rng = mulberry32(188);
        const base = Date.now() - count * MINUTE_MS;
        for (let offset = 0; offset < count; offset += INSERT_BATCH) {
          const batch = [];
          for (let i = offset; i < Math.min(offset + INSERT_BATCH, count); i++) {
            const seq = BigInt(i + 1);
            const body = messageBody(rng, i + 1);
            const authorId = i % 2 === 0 ? owner.id : member.id;
            batch.push({
              channelId: channel.id,
              seq,
              authorId,
              clientMsgId: clientMsgId(i + 1),
              body,
              bodyText: body,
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
        `in ${String(Date.now() - started)}ms`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
