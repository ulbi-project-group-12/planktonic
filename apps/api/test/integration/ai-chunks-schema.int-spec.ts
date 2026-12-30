// UL-387: what the database itself promises about `ai_chunks`. Rows are written with raw SQL, as
// the client cannot create a row with a vector.
import { expect, it } from 'vitest';
import { AI_CHUNK_DIM } from '../../src/core/config/worker-env.js';
import { fakeEmbedding } from '../fixtures/fake-embeddings.js';
import { createChannel } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function channel() {
  return stand.prisma.channel.findUniqueOrThrow({
    where: { id: await createChannel(stand.prisma) },
    select: { id: true, projectId: true, workspaceId: true },
  });
}

type Scope = Awaited<ReturnType<typeof channel>>;

function insert(
  scope: Scope,
  {
    channelId = scope.id,
    projectId = scope.projectId,
    vector = fakeEmbedding('a'),
  }: {
    channelId?: string | null;
    projectId?: string | null;
    vector?: number[];
  } = {},
) {
  return stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (source_type, source_id, window_seq, workspace_id, project_id, channel_id,
                           message_ids, content, content_hash, model, source_updated_at, embedding)
    VALUES ('CHANNEL_WINDOW', ${scope.id}::uuid, 1, ${scope.workspaceId}::uuid, ${projectId}::uuid,
            ${channelId}::uuid, ARRAY[${scope.id}::uuid], 'text', 'hash', 'fake-embed', now(),
            ${`[${vector.join(',')}]`}::vector)`;
}

it('has a vector column of the size the code checks', async () => {
  const [column] = await stand.prisma.$queryRaw<{ size: number }[]>`
    SELECT atttypmod AS size FROM pg_attribute
    WHERE attrelid = 'ai_chunks'::regclass AND attname = 'embedding'`;

  expect(column?.size).toBe(AI_CHUNK_DIM);
  await expect(insert(await channel(), { vector: fakeEmbedding('a').slice(1) })).rejects.toThrow(
    /dimensions/,
  );
});

it('gives a vector back as it was stored', async () => {
  const scope = await channel();
  await insert(scope);

  const [row] = await stand.prisma.$queryRaw<{ embedding: string }[]>`
    SELECT embedding::text AS embedding FROM ai_chunks`;

  expect(JSON.parse(row!.embedding)).toEqual(fakeEmbedding('a').map(Math.fround));
  expect(await stand.prisma.aiChunk.findFirst()).toMatchObject({
    sourceType: 'CHANNEL_WINDOW',
    windowSeq: 1n,
    part: 0,
    channelId: scope.id,
    projectId: scope.projectId,
    messageIds: [scope.id],
  });
});

it('makes the words of a chunk from its text, on every write (UL-394)', async () => {
  const scope = await channel();
  const words = async () =>
    (
      await stand.prisma.$queryRaw<{ words: string }[]>`
        SELECT search_tsv::text AS words FROM ai_chunks`
    ).map((row) => row.words);
  // An INSERT that does not name the column, as the version before it sends.
  await insert(scope);
  expect(await words()).toEqual(["'text':1"]);

  await stand.prisma.$executeRaw`UPDATE ai_chunks SET content = 'libraries'`;
  expect(await words()).toEqual(["'librari':1"]);
});

it('holds one row per source, window and part', async () => {
  const scope = await channel();
  await insert(scope);

  await expect(insert(scope)).rejects.toThrow(/unique|already exists/i);
  expect(await stand.prisma.aiChunk.count()).toBe(1);
});

it('refuses a chunk with neither a channel nor a project', async () => {
  const scope = await channel();

  await expect(insert(scope, { channelId: null, projectId: null })).rejects.toThrow(
    /ai_chunks_scope_check/,
  );
  await insert(scope, { channelId: null });
});

it('goes with its channel', async () => {
  const [gone, kept] = [await channel(), await channel()];
  await insert(gone);
  await insert(kept);

  await stand.prisma.channel.delete({ where: { id: gone.id } });

  expect(await stand.prisma.aiChunk.findMany({ select: { channelId: true } })).toEqual([
    { channelId: kept.id },
  ]);
});
