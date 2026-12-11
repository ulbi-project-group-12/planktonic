import { existsSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { ChannelRole, ChannelType, PrismaClient } from '../src/generated/prisma/client.js';
import { mayReadEnvFile, ROOT_ENV_FILE } from '../src/core/config/env-file.js';
import { messagePlainText } from '../src/modules/messages/message-plain-text.js';
import { corpusMessage, mulberry32, searchLoadChannel } from './fixtures/search-load-corpus.js';
import { MEMBER_USER_ID, OWNER_USER_ID, PROJECT_ID, WORKSPACE_ID } from './seed-ids.js';

// Search load seed (UL-368): SEARCH_SEED_MESSAGES messages (default 50 000) spread over
// SEARCH_SEED_CHANNELS public channels `search-load-NN` (default 10) of workspace `dev` / project
// `DEV`, with varied Russian and English text, word forms, identifiers and some Markdown, over a
// year of dates. `pnpm --filter @app/api search:measure` then measures search on them. Requires
// `pnpm db:seed` first, like the long-history seed (UL-188), whose safety rules it follows:
// - channel ids are fixed; a channel with one of them that is not our fixture stops the script;
// - a `search-load-NN` name taken by another channel stops it too;
// - only the fixture channels' messages are deleted and rewritten, one channel per transaction;
// - a re-seed with fewer SEARCH_SEED_CHANNELS leaves the higher-numbered fixture channels as they
//   were: the measurement then counts their messages too.

const DEFAULT_MESSAGE_COUNT = 50_000;
const DEFAULT_CHANNEL_COUNT = 10;
const INSERT_BATCH = 1000;
const DESCRIPTION = 'Search load seed channel (UL-368)';
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const nodeEnv = process.env.NODE_ENV ?? '';
if (!['', 'development', 'test'].includes(nodeEnv)) {
  throw new Error(
    `The search load seed must not run in production (NODE_ENV=${nodeEnv}); ` +
      'it runs only with NODE_ENV unset, development or test',
  );
}

if (mayReadEnvFile() && process.env.DATABASE_URL === undefined && existsSync(ROOT_ENV_FILE)) {
  process.loadEnvFile(ROOT_ENV_FILE);
}

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined) {
  throw new Error('DATABASE_URL is not set');
}

function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${process.env[name] ?? ''}"`);
  }
  return value;
}

const messageCount = positiveInteger('SEARCH_SEED_MESSAGES', DEFAULT_MESSAGE_COUNT);
const channelCount = positiveInteger('SEARCH_SEED_CHANNELS', DEFAULT_CHANNEL_COUNT);
if (channelCount > 99) throw new Error('SEARCH_SEED_CHANNELS must be at most 99');

/**
 * How many of the messages go to channel `n`: uneven, like real channels (the first ones are the
 * busy ones), and summing to `messageCount` exactly.
 */
function channelShares(): number[] {
  const weights = Array.from({ length: channelCount }, (_, i) => 1 / (i + 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const shares = weights.map((weight) => Math.floor((weight / total) * messageCount));
  shares[0] = (shares[0] ?? 0) + messageCount - shares.reduce((sum, share) => sum + share, 0);
  return shares;
}

function clientMsgId(channel: number, index: number): string {
  return `00000000-0000-7000-8368-${String(channel).padStart(2, '0')}${index.toString(16).padStart(10, '0')}`;
}

async function main(): Promise<void> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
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

    const started = Date.now();
    const rng = mulberry32(368);
    const now = Date.now();
    let index = 0;
    for (const [i, share] of channelShares().entries()) {
      const { id, name } = searchLoadChannel(i + 1);
      await prisma.$transaction(
        async (tx) => {
          const byId = await tx.channel.findUnique({ where: { id } });
          if (byId) {
            const ours =
              byId.workspaceId === WORKSPACE_ID &&
              byId.projectId === PROJECT_ID &&
              byId.type === 'PUBLIC' &&
              byId.name === name &&
              byId.description === DESCRIPTION;
            if (!ours) {
              throw new Error(
                `Channel ${id} exists but is not the ${name} fixture — refusing to touch it`,
              );
            }
          } else {
            const nameTaken = await tx.channel.findFirst({
              where: { workspaceId: WORKSPACE_ID, name: { equals: name, mode: 'insensitive' } },
            });
            if (nameTaken) {
              throw new Error(
                `Channel name "${name}" is already used by ${nameTaken.id} — refusing to continue`,
              );
            }
            await tx.channel.create({
              data: {
                id,
                workspaceId: WORKSPACE_ID,
                projectId: PROJECT_ID,
                type: ChannelType.PUBLIC,
                name,
                description: DESCRIPTION,
                createdById: OWNER_USER_ID,
                members: {
                  create: [
                    { userId: OWNER_USER_ID, role: ChannelRole.ADMIN },
                    { userId: MEMBER_USER_ID, role: ChannelRole.MEMBER },
                  ],
                },
              },
            });
          }

          await tx.task.updateMany({
            where: { sourceMessage: { channelId: id } },
            data: { sourceMessageId: null },
          });
          await tx.message.deleteMany({ where: { channelId: id } });

          for (let offset = 0; offset < share; offset += INSERT_BATCH) {
            const batch = [];
            for (let seq = offset + 1; seq <= Math.min(offset + INSERT_BATCH, share); seq++) {
              index++;
              const body = corpusMessage(rng, index);
              batch.push({
                channelId: id,
                seq: BigInt(seq),
                authorId: rng() < 0.5 ? OWNER_USER_ID : MEMBER_USER_ID,
                clientMsgId: clientMsgId(i + 1, seq),
                body,
                bodyText: messagePlainText(body),
                // Spread over the last year, in seq order within the channel.
                createdAt: new Date(now - YEAR_MS + Math.floor((seq / share) * YEAR_MS)),
              });
            }
            await tx.message.createMany({ data: batch });
          }
          await tx.channel.update({ where: { id }, data: { lastSeq: BigInt(share) } });
        },
        { timeout: 300_000, maxWait: 10_000 },
      );
      console.log(`${name}: ${String(share)} messages`);
    }
    // Before the measurement: VACUUM drops the rows a re-seed deleted and flushes the GIN pending
    // lists (fastupdate), which every search would otherwise scan; ANALYZE gives the planner the
    // new rows. Outside any transaction, as VACUUM requires.
    await prisma.$executeRawUnsafe('VACUUM (ANALYZE) messages');
    console.log(
      `Seeded ${String(messageCount)} messages in ${String(channelCount)} channels ` +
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
