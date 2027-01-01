// UL-393, UL-394: the search over `ai_chunks` never finds what its author may not read right now, by
// vector or by words. The cases of access run on each branch alone too, where one that lost its
// filter cannot hide behind the other.
// Every denied case first proves that someone allowed finds that very chunk with the same question,
// so an empty answer can only come from the access rule. Chunks are written with raw SQL.
import { randomUUIDv7 } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder, storedModelName } from '../../src/modules/ai/ai-embedder.js';
import {
  AiAccessLostError,
  AiEmbedResponseInvalidError,
  AiSearchTimeoutError,
} from '../../src/modules/ai/ai-errors.js';
import { AI_PRIORITY } from '../../src/modules/ai/ai-priority.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { ChannelWindowsHandler } from '../../src/modules/ai/index/channel-windows.handler.js';
import { AI_EMBED_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import {
  AI_RETRIEVAL_LIMIT,
  AI_RRF_K,
  AI_TEXT_MAX_WORDS,
  AiRetrievalRepository,
  type AiTextSearch,
  type AiVectorSearch,
  isReadableHit,
} from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { fakeEmbedding, FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { deleteMessage, patchMessage } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);
const fake = new FakeEmbeddings();

const MODEL = 'fake-embed';
const QUESTION = 'why did we choose this library';
/** A minute window no real minute boundary can cross. */
const WINDOW_MS = 10_000_000_000_000;
const LIMITS = { rpm: 100, rpd: 10_000, backgroundShare: 0.8 };

/** What the rows name as their model; the address of the fake is known once it runs. */
const storedModel = () => storedModelName({ model: MODEL, baseURL: fake.baseUrl });
/** The caller's last check before a send; its own cases are in the unit spec. */
const confirmSend = () => Promise.resolve();

let gate: ProviderGate;
let embedder: AiEmbedder;
/** One instance per test, as in the worker: a list it kept would show. */
let retrieval: AiRetrievalService;
let repository: AiRetrievalRepository;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  const app = stand.apps[0]!;
  gate = new ProviderGate(app.get(ConfigService).getOrThrow<string>('REDIS_URL'), settingsStub(), {
    windowMs: WINDOW_MS,
  });
  embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'int-test-key',
      model: MODEL,
      batchSize: 10,
      limits: LIMITS,
    },
    gate,
  );
  repository = new AiRetrievalRepository(stand.prisma as unknown as PrismaService);
  retrieval = new AiRetrievalService(app.get(AccessService), repository, embedder);
});
afterEach(() => {
  vi.restoreAllMocks();
  gate.onApplicationShutdown();
});

interface ChunkOptions {
  /** Only where equal chunks must come in a known order: two ids of one millisecond have none. */
  id?: string;
  /** null: a chunk of the project itself, as tasks and decisions will have. */
  channelId: string | null;
  projectId?: string | null;
  model?: string;
  content?: string;
  vector?: number[];
}

/** A chunk that is an exact match of QUESTION, by vector and by words, unless told otherwise; its id. */
async function chunk(
  f: SearchFixture,
  {
    id = randomUUIDv7(),
    channelId,
    projectId = f.projectId,
    model = storedModel(),
    content = QUESTION,
    vector = fakeEmbedding(QUESTION),
  }: ChunkOptions,
): Promise<string> {
  await stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (id, source_type, source_id, window_seq, workspace_id, project_id,
                           channel_id, message_ids, content, content_hash, model,
                           source_updated_at, embedding)
    VALUES (${id}::uuid, ${channelId === null ? 'TASK' : 'CHANNEL_WINDOW'}::ai_chunk_source,
            ${id}::uuid, 7, ${f.workspaceId}::uuid, ${projectId}::uuid, ${channelId}::uuid,
            ARRAY[${id}::uuid], ${content}, 'hash', ${model}, now(),
            ${`[${vector.join(',')}]`}::vector)`;
  return id;
}

const everywhere = (f: SearchFixture) => ({
  workspaceId: f.workspaceId,
  projectId: null as string | null,
  channelId: null as string | null,
});

const search = (f: SearchFixture, userId: string, scope = {}, service = retrieval) =>
  service.search({
    userId,
    scope: { ...everywhere(f), ...scope },
    question: QUESTION,
    confirmSend,
  });

const found = async (f: SearchFixture, userId: string, scope = {}, service = retrieval) =>
  (await search(f, userId, scope, service)).map((hit) => hit.chunkId);

/** What a user gets, and each half of it alone. */
const SEARCHES = [
  ['both branches', 'findHybrid'],
  ['the vector branch', 'findNearest'],
  ['the text branch', 'findByText'],
] as const;
type SearchMethod = (typeof SEARCHES)[number][1];

/** `found` through the real service and its access lists, with this query in the place of the hybrid. */
const foundBy =
  (method: SearchMethod) =>
  (f: SearchFixture, userId: string, scope = {}) =>
    found(
      f,
      userId,
      scope,
      new AiRetrievalService(
        stand.apps[0]!.get(AccessService),
        {
          findHybrid: (one: AiVectorSearch & AiTextSearch) => repository[method](one),
        } as unknown as AiRetrievalRepository,
        embedder,
      ),
    );

async function setWorkspaceRole(f: SearchFixture, userId: string, role: 'ADMIN' | 'OWNER') {
  await stand.prisma.workspaceMember.update({
    where: { workspaceId_userId: { workspaceId: f.workspaceId, userId } },
    data: { role },
  });
}

/** A second project of the fixture's workspace, with these members and one PUBLIC channel. */
async function secondProject(f: SearchFixture, memberIds: string[]): Promise<SearchFixture> {
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: f.workspaceId,
      key: 'TWO',
      name: 'two',
      members: { create: memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'two',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: f.workspaceId,
      projectId: project.id,
    },
  });
  return { ...f, projectId: project.id, publicChannelId: channel.id };
}

/** The vector of QUESTION, turned away from it: the larger the step, the farther. */
const vectorAt = (step: number) => {
  const noise = fakeEmbedding('noise');
  return fakeEmbedding(QUESTION).map((value, i) => value + noise[i]! * step);
};

const leaveChannel = (channelId: string, userId: string) =>
  stand.prisma.channelMember.delete({ where: { channelId_userId: { channelId, userId } } });
const leaveProject = (projectId: string, userId: string) =>
  stand.prisma.projectMember.delete({ where: { projectId_userId: { projectId, userId } } });
const leaveWorkspace = (workspaceId: string, userId: string) =>
  stand.prisma.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId } } });
const deactivate = (id: string) =>
  stand.prisma.user.update({ where: { id }, data: { deactivatedAt: new Date() } });

describe.each(SEARCHES)('someone who never had access, by %s', (_branch, method) => {
  const found = foundBy(method);

  it('a project member not invited to a private channel, whose chunk names the project', async () => {
    const f = await fixture();
    const insider = await member(f);
    const id = await chunk(f, { channelId: await privateChannel(f, [insider]) });

    expect(await found(f, insider)).toEqual([id]);
    expect(await found(f, await member(f))).toEqual([]);
  });

  it.each(['ADMIN', 'OWNER'] as const)(
    'a workspace %s, for a private channel, a project they are not in and its content',
    async (role) => {
      const f = await fixture();
      const insider = await member(f);
      const closed = await chunk(f, { channelId: await privateChannel(f, [insider]) });
      const open = await chunk(f, { channelId: f.publicChannelId });
      const content = await chunk(f, { channelId: null });
      const outside = await member(f, { project: false });
      const inside = await member(f);
      await setWorkspaceRole(f, outside, role);
      await setWorkspaceRole(f, inside, role);

      expect(await found(f, insider)).toEqual([closed, open, content].sort());
      expect(await found(f, outside)).toEqual([]);
      // In the project the role adds nothing to what a member reads.
      expect(await found(f, inside)).toEqual([open, content].sort());
    },
  );

  it('a project admin not invited to a private channel', async () => {
    const f = await fixture();
    const insider = await member(f);
    const id = await chunk(f, { channelId: await privateChannel(f, [insider]) });
    const admin = await member(f);
    await stand.prisma.projectMember.update({
      where: { projectId_userId: { projectId: f.projectId, userId: admin } },
      data: { role: 'ADMIN' },
    });

    expect(await found(f, insider)).toEqual([id]);
    expect(await found(f, admin)).toEqual([]);
  });

  it('a guest: a workspace member of no project, who sees their own conversations only', async () => {
    const f = await fixture();
    const guest = await member(f, { project: false });
    const open = await chunk(f, { channelId: f.publicChannelId });
    const content = await chunk(f, { channelId: null });
    const theirs = await chunk(f, {
      channelId: await conversation(f, 'GROUP', [guest, await member(f)]),
      projectId: null,
    });

    expect(await found(f, DEFAULT_AUTHOR_ID)).toEqual([open, content, theirs].sort());
    expect(await found(f, guest)).toEqual([theirs]);
  });

  it('a member of another project', async () => {
    const f = await fixture();
    const other = await member(f, { project: false });
    const two = await secondProject(f, [other]);
    const [open, content] = [
      await chunk(f, { channelId: f.publicChannelId }),
      await chunk(f, { channelId: null }),
    ];
    const own = await chunk(two, { channelId: null });

    expect(await found(f, await member(f))).toEqual([open, content].sort());
    expect(await found(f, other)).toEqual([own]);
  });

  it('a member of another workspace, whichever workspace they name', async () => {
    const [f, foreign] = [await fixture(), await fixture()];
    const reader = await member(f);
    const stranger = await member(foreign);
    const id = await chunk(f, { channelId: f.publicChannelId });
    const own = await chunk(foreign, { channelId: foreign.publicChannelId });

    expect(await found(f, reader)).toEqual([id]);
    expect(await found(f, stranger)).toEqual([]);
    expect(await found(foreign, stranger)).toEqual([own]);
    // The id of the foreign project or channel in the scope opens nothing either.
    expect(await found(foreign, stranger, { projectId: f.projectId })).toEqual([]);
    expect(await found(foreign, stranger, { channelId: f.publicChannelId })).toEqual([]);
  });

  it.each(['DM', 'GROUP'] as const)('a colleague outside a %s', async (type) => {
    const f = await fixture();
    const peer = await member(f);
    const id = await chunk(f, { channelId: await conversation(f, type, [peer]), projectId: null });

    expect(await found(f, peer)).toEqual([id]);
    expect(await found(f, DEFAULT_AUTHOR_ID)).toEqual([id]);
    expect(await found(f, await member(f))).toEqual([]);
  });
});

/** Ways to lose access to an indexed private channel; the reader could read it before. */
const LOSSES: [
  string,
  (f: SearchFixture, channelId: string, userId: string) => Promise<unknown>,
][] = [
  ['removed from the channel', (_, channelId, userId) => leaveChannel(channelId, userId)],
  [
    'removed from the project, with the channel row still there',
    (f, _, userId) => leaveProject(f.projectId, userId),
  ],
  ['removed from the workspace', (f, _, userId) => leaveWorkspace(f.workspaceId, userId)],
  ['deactivated', (_f, _c, userId) => deactivate(userId)],
];

describe.each(LOSSES)('someone %s after indexing', (_, lose) => {
  async function arrange() {
    const f = await fixture();
    const reader = await member(f);
    const channelId = await privateChannel(f, [reader]);
    const id = await chunk(f, { channelId });
    return { f, reader, id, lose: () => lose(f, channelId, reader) };
  }

  it('finds nothing from then on', async () => {
    const access = await arrange();
    expect(await found(access.f, access.reader)).toEqual([access.id]);

    await access.lose();

    expect(await found(access.f, access.reader)).toEqual([]);
    // The chunk is still there for those who stayed.
    expect(await found(access.f, DEFAULT_AUTHOR_ID)).toEqual([access.id]);
  });

  it('finds nothing when it happens while the question is being embedded', async () => {
    const access = await arrange();
    expect(await found(access.f, access.reader)).toEqual([access.id]);
    fake.whileOpen = async () => {
      await access.lose();
    };

    expect(await found(access.f, access.reader)).toEqual([]);
  });

  it('cannot use what they found before', async () => {
    const { f, reader, id, lose: loseNow } = await arrange();
    const hits = await search(f, reader);
    expect(hits.map((hit) => hit.chunkId)).toEqual([id]);
    await retrieval.confirmReadable(reader, f.workspaceId, hits);

    await loseNow();

    await expect(retrieval.confirmReadable(reader, f.workspaceId, hits)).rejects.toBeInstanceOf(
      AiAccessLostError,
    );
    await retrieval.confirmReadable(DEFAULT_AUTHOR_ID, f.workspaceId, hits);
  });
});

describe('found hits, right before their use', () => {
  it('are refused as a whole when one of them is lost', async () => {
    const f = await fixture();
    const reader = await member(f);
    const channelId = await privateChannel(f, [reader]);
    await chunk(f, { channelId });
    await chunk(f, { channelId: f.publicChannelId });
    const hits = await search(f, reader);
    expect(hits).toHaveLength(2);

    await leaveChannel(channelId, reader);

    await expect(retrieval.confirmReadable(reader, f.workspaceId, hits)).rejects.toBeInstanceOf(
      AiAccessLostError,
    );
    const open = hits.filter((hit) => hit.channelId === f.publicChannelId);
    await retrieval.confirmReadable(reader, f.workspaceId, open);
  });

  it('are refused for project content once its reader has left the project', async () => {
    const f = await fixture();
    const reader = await member(f);
    await chunk(f, { channelId: null });
    const hits = await search(f, reader);
    expect(hits).toHaveLength(1);
    await retrieval.confirmReadable(reader, f.workspaceId, hits);

    await leaveProject(f.projectId, reader);

    await expect(retrieval.confirmReadable(reader, f.workspaceId, hits)).rejects.toBeInstanceOf(
      AiAccessLostError,
    );
    expect(await found(f, reader)).toEqual([]);
  });
});

describe.each(SEARCHES)('the scope only narrows, by %s', (_branch, method) => {
  const found = foundBy(method);

  it('to one of the readable projects', async () => {
    const f = await fixture();
    const reader = await member(f);
    const two = await secondProject(f, [reader]);
    const one = [
      await chunk(f, { channelId: f.publicChannelId }),
      await chunk(f, { channelId: null }),
    ];
    const other = [
      await chunk(two, { channelId: two.publicChannelId }),
      await chunk(two, { channelId: null }),
    ];

    expect(await found(f, reader)).toEqual([...one, ...other].sort());
    expect(await found(f, reader, { projectId: f.projectId })).toEqual(one.sort());
    expect(await found(f, reader, { projectId: two.projectId })).toEqual(other.sort());
  });

  it('to one channel, and never to a channel the user cannot read', async () => {
    const f = await fixture();
    const insider = await member(f);
    const channelId = await privateChannel(f, [insider]);
    const id = await chunk(f, { channelId });
    await chunk(f, { channelId: f.publicChannelId });
    await chunk(f, { channelId: null });
    const scope = { projectId: f.projectId, channelId };

    expect(await found(f, insider, scope)).toEqual([id]);
    expect(await found(f, await member(f), scope)).toEqual([]);
  });
});

describe('the query', () => {
  it('compares only vectors of the current model and endpoint, of a channel or of a project', async () => {
    const f = await fixture();
    const others = [
      'old',
      MODEL,
      storedModelName({ model: 'old', baseURL: fake.baseUrl }),
      storedModelName({ model: MODEL, baseURL: 'https://other.example.test/v1' }),
    ];
    for (const model of others) {
      await chunk(f, { channelId: f.publicChannelId, model });
      await chunk(f, { channelId: null, model });
    }
    const far = [
      await chunk(f, { channelId: f.publicChannelId, vector: fakeEmbedding('far') }),
      await chunk(f, { channelId: null, vector: fakeEmbedding('far') }),
    ].sort();

    expect(await found(f, DEFAULT_AUTHOR_ID)).toEqual(far);
    expect(await foundBy('findByText')(f, DEFAULT_AUTHOR_ID)).toEqual(far);
  });

  it.each(SEARCHES)('stays in its workspace with the ids of another one: %s', async (_, method) => {
    const [f, foreign] = [await fixture(), await fixture()];
    const own = [
      await chunk(f, { channelId: f.publicChannelId }),
      await chunk(f, { channelId: null }),
    ].sort();
    const others = [
      await chunk(foreign, { channelId: foreign.publicChannelId }),
      await chunk(foreign, { channelId: null }),
    ].sort();
    const foundIn = async (workspaceId: string) =>
      (
        await repository[method]({
          workspaceId,
          model: storedModel(),
          vector: fakeEmbedding(QUESTION),
          text: QUESTION,
          channelIds: [f.publicChannelId, foreign.publicChannelId],
          projectIds: [f.projectId, foreign.projectId],
        })
      ).map((hit) => hit.chunkId);

    expect(await foundIn(f.workspaceId)).toEqual(own);
    expect(await foundIn(foreign.workspaceId)).toEqual(others);
  });

  it('measures the angle, not the length: a longer vector of the same direction is at 0', async () => {
    const f = await fixture();
    const vector = fakeEmbedding(QUESTION).map((value) => value * 2);
    const id = await chunk(f, { channelId: f.publicChannelId, vector });

    const [hit] = await search(f, DEFAULT_AUTHOR_ID);

    expect(hit?.chunkId).toBe(id);
    expect(hit?.distance).toBeCloseTo(0, 5);
  });

  it('returns the 30 nearest readable chunks, equal ones by id', async () => {
    const f = await fixture();
    const outsider = await member(f);
    const closed = await privateChannel(f);
    // Nearer than everything readable: a filter after the LIMIT would leave the reader with none.
    for (let i = 0; i < AI_RETRIEVAL_LIMIT; i += 1) await chunk(f, { channelId: closed });
    // No word of the question in the readable ones: the order is of the distances alone.
    const content = 'other words';
    // Written from the farthest to the nearest, so the order is not the order of insertion.
    const byStep = new Map<number, string>();
    for (let step = 33; step >= 1; step -= 1) {
      const vector = vectorAt(step / 10);
      byStep.set(step, await chunk(f, { channelId: f.publicChannelId, content, vector }));
    }
    const twins = [
      await chunk(f, { channelId: f.publicChannelId, content }),
      await chunk(f, { channelId: f.publicChannelId, content }),
    ].sort();

    const hits = await search(f, outsider);

    const nearest = Array.from({ length: AI_RETRIEVAL_LIMIT - 2 }, (_, i) => byStep.get(i + 1));
    expect(hits.map((hit) => hit.chunkId)).toEqual([...twins, ...nearest]);
    const distances = hits.map((hit) => hit.distance!);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
    expect(distances[0]).toBeCloseTo(0, 5);
  });

  it('returns pointers without the text, and logs neither it nor the question', async () => {
    const f = await fixture();
    const lines: unknown[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(...args);
      });
    }
    const id = await chunk(f, { channelId: f.publicChannelId, content: 'marker-content' });

    const hits = await search(f, DEFAULT_AUTHOR_ID);

    expect(hits).toEqual([
      {
        chunkId: id,
        sourceType: 'CHANNEL_WINDOW',
        sourceId: id,
        windowSeq: 7n,
        part: 0,
        channelId: f.publicChannelId,
        projectId: f.projectId,
        messageIds: [id],
        distance: expect.any(Number) as number,
        matchesText: false,
        score: expect.closeTo(1 / (AI_RRF_K + 1), 10) as number,
      },
    ]);
    const logged = lines.map(String).join('\n');
    expect(logged).toContain(`search user=${DEFAULT_AUTHOR_ID}`);
    expect(logged).not.toContain('marker-content');
    expect(logged).not.toContain(QUESTION);
  });

  it.each(SEARCHES)('answers as isReadableHit does for every mix: %s', async (_, method) => {
    const f = await fixture();
    const two = await secondProject(f, []);
    const closed = await privateChannel(f);
    for (const [channelId, projectId] of [
      [f.publicChannelId, f.projectId],
      [closed, f.projectId],
      [two.publicChannelId, two.projectId],
      [null, f.projectId],
      [null, two.projectId],
      [closed, null],
    ] as const) {
      await chunk(f, { channelId, projectId });
    }
    const hitsOf = (channelIds: string[], projectIds: string[]) =>
      repository[method]({
        workspaceId: f.workspaceId,
        model: storedModel(),
        vector: fakeEmbedding(QUESTION),
        text: QUESTION,
        channelIds,
        projectIds,
      });
    const all = await hitsOf(
      [f.publicChannelId, closed, two.publicChannelId],
      [f.projectId, two.projectId],
    );
    expect(all).toHaveLength(6);

    for (const [channelIds, projectIds, count] of [
      [[], [], 0],
      [[], [f.projectId], 1],
      [[f.publicChannelId], [], 1],
      [[f.publicChannelId], [f.projectId], 2],
      [[closed], [two.projectId], 3],
    ] as [string[], string[], number][]) {
      const hits = await hitsOf(channelIds, projectIds);
      expect(hits).toHaveLength(count);
      // Without the scores: the places change with what is left out.
      expect(hits.map(({ chunkId }) => chunkId)).toEqual(
        all
          .filter((hit) => isReadableHit(hit, { channelIds, projectIds }))
          .map(({ chunkId }) => chunkId),
      );
    }
  });
});

describe('the two branches together (UL-394)', () => {
  const lists = (f: SearchFixture) => ({
    workspaceId: f.workspaceId,
    model: storedModel(),
    vector: fakeEmbedding(QUESTION),
    channelIds: [f.publicChannelId],
    projectIds: [f.projectId],
  });
  const ids = (hits: { chunkId: string }[]) => hits.map(({ chunkId }) => chunkId);

  it('find an exact word the vectors miss, and put a chunk of both branches first', async () => {
    const f = await fixture();
    const text = 'when is the rollout of PLAT-123';
    const near: string[] = [];
    for (let step = 1; step <= AI_RETRIEVAL_LIMIT; step += 1) {
      near.push(
        await chunk(f, {
          channelId: f.publicChannelId,
          content: step === 2 ? 'notes of a rollout' : 'other words',
          vector: vectorAt(step / 10),
        }),
      );
    }
    const exact = await chunk(f, {
      channelId: f.publicChannelId,
      content: 'PLAT-123: the rollout is on Monday',
      vector: fakeEmbedding(QUESTION).map((value) => -value),
    });

    expect(ids(await repository.findNearest(lists(f)))).toEqual(near);
    // The better match by words first, not the older chunk.
    expect(ids(await repository.findByText({ ...lists(f), text }))).toEqual([exact, near[1]]);

    const hits = await repository.findHybrid({ ...lists(f), text });

    expect(hits).toHaveLength(AI_RETRIEVAL_LIMIT);
    // Second in both branches beats first in one; of the two first ones the match by words leads.
    expect(ids(hits).slice(0, 3)).toEqual([near[1], exact, near[0]]);
    const [both, ...ones] = hits;
    expect(both).toMatchObject({ matchesText: true, distance: expect.any(Number) as number });
    expect(both!.score).toBeCloseTo(2 / (AI_RRF_K + 2), 10);
    const byText = ones.find(({ chunkId }) => chunkId === exact);
    expect(byText).toMatchObject({ matchesText: true, distance: null });
    expect(byText!.score).toBeCloseTo(1 / (AI_RRF_K + 1), 10);
    expect(ones.find(({ chunkId }) => chunkId === near[0])).toMatchObject({ matchesText: false });
  });

  it.each(SEARCHES)('let no closed chunk take a place of the 30: %s', async (_, method) => {
    const f = await fixture();
    const closed = await privateChannel(f);
    for (let i = 0; i < AI_RETRIEVAL_LIMIT; i += 1) await chunk(f, { channelId: closed });
    // Worse than all of the closed ones, by vector and by words.
    const open = await chunk(f, {
      channelId: f.publicChannelId,
      content: 'a library',
      vector: fakeEmbedding('far'),
    });

    expect(await foundBy(method)(f, await member(f))).toEqual([open]);
  });

  it('put the only chunk with the exact key before many with the common words', async () => {
    const f = await fixture();
    const text = 'What is the status of the PLAT-123 release';
    // The nearest one holds no word of the question.
    const nearest = await chunk(f, { channelId: f.publicChannelId, content: 'other words' });
    const common = Array.from({ length: AI_RETRIEVAL_LIMIT + 1 }, () => randomUUIDv7()).sort();
    // Between the third and the fourth of the common ones, in the vector branch only.
    const plain = await chunk(f, {
      channelId: f.publicChannelId,
      content: 'other words',
      vector: vectorAt(0.35),
    });
    for (const [index, id] of common.entries()) {
      await chunk(f, {
        id,
        channelId: f.publicChannelId,
        content: 'status of the release: PLAT-77 is next, the status is good',
        vector: vectorAt((index + 1) / 10),
      });
    }
    const exact = await chunk(f, {
      channelId: f.publicChannelId,
      content: 'PLAT-123',
      vector: fakeEmbedding(QUESTION).map((value) => -value),
    });

    expect(ids(await repository.findByText({ ...lists(f), text }))).toEqual([
      exact,
      ...common.slice(0, 29),
    ]);
    expect(ids(await repository.findNearest(lists(f)))).toEqual([
      nearest,
      ...common.slice(0, 3),
      plain,
      ...common.slice(3, 28),
    ]);
    // The first three of either branch lead: the best of each, after those of both. In the rest,
    // too, both beats one: `plain`, the fifth nearest, comes after all of them and is cut off.
    expect(ids(await repository.findHybrid({ ...lists(f), text }))).toEqual([
      ...common.slice(0, 2),
      exact,
      nearest,
      ...common.slice(2, 28),
    ]);
  });

  it('weigh a word by the chunks its reader may read, not by the closed ones', async () => {
    const [f, foreign] = [await fixture(), await fixture()];
    const closed = await privateChannel(f);
    const open = { channelId: f.publicChannelId };
    const zebras = [
      await chunk(f, { ...open, content: 'a zebra' }),
      await chunk(f, { ...open, content: 'a zebra' }),
    ].sort();
    const exact = await chunk(f, { ...open, content: 'PLAT-123' });
    const text = 'PLAT-123 or a zebra?';
    const byText = (channelIds: string[]) =>
      repository.findByText({ ...lists(f), channelIds, text });
    const before = await byText([f.publicChannelId]);
    expect(ids(before)).toEqual([exact, ...zebras]);

    for (let i = 0; i < 10; i += 1) {
      await chunk(f, { channelId: closed, content: 'PLAT-123' });
      await chunk(foreign, { channelId: foreign.publicChannelId, content: 'PLAT-123' });
    }

    expect(await byText([f.publicChannelId])).toEqual(before);
    // For one who reads the closed channel the key is the common word: the counts do matter.
    expect(ids(await byText([f.publicChannelId, closed])).slice(0, 2)).toEqual(zebras);
  });

  it('look for 50 words of a longer question: those with a digit, then the longest', async () => {
    const f = await fixture();
    const letter = (n: number) => String.fromCodePoint(97 + n);
    const long = Array.from(
      { length: AI_TEXT_MAX_WORDS + 10 },
      (_, i) => `zq${letter(Math.floor(i / 26))}${letter(i % 26)}zqk`,
    );
    const open = { channelId: f.publicChannelId };
    const all = await chunk(f, { ...open, content: long.join(' ') });
    const key = await chunk(f, { ...open, content: 'PLAT-123' });
    const short = await chunk(f, { ...open, content: 'an ox' });
    const byText = async (text: string) => ids(await repository.findByText({ ...lists(f), text }));

    expect(await byText('ox')).toEqual([short]);
    expect((await byText(`ox ${long.join(' ')} PLAT-123`)).sort()).toEqual([all, key].sort());
  });

  it('match words in another form, in Russian and in English', async () => {
    const f = await fixture();
    const russian = await chunk(f, { channelId: f.publicChannelId, content: 'выбрали библиотеку' });
    const english = await chunk(f, { channelId: f.publicChannelId, content: 'two libraries' });
    const byText = async (text: string) => ids(await repository.findByText({ ...lists(f), text }));

    expect(await byText('почему эта библиотека?')).toEqual([russian]);
    expect(await byText('which library?')).toEqual([english]);
  });

  it('leave a question of stop words to the vectors', async () => {
    const f = await fixture();
    const id = await chunk(f, { channelId: f.publicChannelId, content: 'what is it, и что там' });
    const question = { ...lists(f), text: 'what is it? и что там?' };

    expect(await repository.findByText(question)).toEqual([]);
    expect(await repository.findHybrid(question)).toMatchObject([
      { chunkId: id, matchesText: false },
    ]);
  });

  it('take any question as data, not as a query', async () => {
    const f = await fixture();
    const questions = [
      `it's a:b & 'zebra' | c \\ <-> !x:* ('`,
      'https://a.example.test/c?x=1&y=2',
      'zebra & | ! <2> yak',
      // The longest a question can be, in several hundred words.
      Array.from({ length: 700 }, (_, i) => `w${String(i)}`)
        .join(' ')
        .slice(0, 2_000),
    ];
    for (const text of questions) {
      const id = await chunk(f, { channelId: f.publicChannelId, content: text });
      const hits = await repository.findHybrid({ ...lists(f), text });
      expect(hits.find(({ chunkId }) => chunkId === id)).toMatchObject({ matchesText: true });
    }
    const byText = (text: string) => repository.findByText({ ...lists(f), text });
    // No negation: it would find the chunks without the word. No prefix either.
    expect(await byText('!unknownword')).toEqual([]);
    expect(await byText('zeb:*')).toEqual([]);
    expect(await byText(`' | 'zebraa`)).toEqual([]);
    // A single word too long for the index is skipped, as in the text of a chunk.
    expect(await byText('a'.repeat(4_000))).toEqual([]);
  });
});

describe('a message edited or deleted after indexing (UL-389)', () => {
  const OLD = 'marker-old-text';
  const NEW = 'marker-new-text';
  type Data = Record<string, string>;

  /** One job of the real indexer, without BullMQ. */
  const run = (name: string, data: Data) => {
    const chunks = new AiChunkRepository(stand.prisma as unknown as PrismaService);
    const processor = new AiIndexProcessor(
      [new ChannelIndexHandler(chunks, embedder), new ChannelWindowsHandler(chunks, embedder)],
      embedder,
      settingsStub(),
      new MetricsService(),
      gate,
    );
    const job = { name, data, updateData: () => Promise.resolve() };
    return processor.process(job as unknown as Job<Data>);
  };

  /** What a caller does with hits: the live text of the messages they point to. */
  const liveText = async (hits: { messageIds: string[] }[]) =>
    (
      await stand.prisma.message.findMany({
        where: { id: { in: hits.flatMap(({ messageIds }) => messageIds) }, deletedAt: null },
        orderBy: { seq: 'asc' },
      })
    ).map(({ bodyText }) => bodyText);
  const asText = (value: unknown) =>
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'bigint' ? String(item) : item,
    );

  it.each([
    [
      'edited',
      [NEW, 'kept'],
      (channelId: string, id: string, version: number) =>
        patchMessage(stand.apps[0]!, channelId, id, NEW, version),
    ],
    [
      'deleted',
      ['kept'],
      (channelId: string, id: string) => deleteMessage(stand.apps[0]!, channelId, id),
    ],
  ] as const)('%s: no search and no earlier hit gives its old text', async (_, texts, change) => {
    const f = await fixture();
    const message = await send(f.publicChannelId, OLD);
    const kept = await send(f.publicChannelId, 'kept');
    expect(await run('reindex-channel', { channelId: f.publicChannelId })).toMatchObject({
      outcome: 'DONE',
    });
    // The rows of the real indexer are found: both sides name the model alike.
    const before = await search(f, DEFAULT_AUTHOR_ID);
    expect(before.map(({ messageIds }) => messageIds)).toEqual([[message.id, kept.id]]);
    expect(await liveText(before)).toEqual([OLD, 'kept']);

    const response = await change(f.publicChannelId, message.id, message.version);
    expect(response.status).toBe(200);

    // Gone with the commit, before any worker has run.
    expect(await search(f, DEFAULT_AUTHOR_ID)).toEqual([]);
    expect(asText(before)).not.toContain(OLD);
    expect(await liveText(before)).toEqual(texts);

    const event = await stand.prisma.outbox.findFirstOrThrow({
      where: { type: 'ai.index.windows' },
      // The one of the change: each send wrote one, too.
      orderBy: { id: 'desc' },
    });
    await run('reindex-windows', event.payload as Data);
    const after = await search(f, DEFAULT_AUTHOR_ID);
    expect(after).toHaveLength(1);
    expect(after[0]!.messageIds.includes(message.id)).toBe(texts.length === 2);
    expect(asText(after)).not.toContain(OLD);
    expect(await liveText(after)).toEqual(texts);
  });
});

describe('the time limit of a search (UL-1082)', () => {
  const LIMIT_MS = 500;

  it.each(SEARCHES)(
    'cuts off a slow search by %s and gives its connection back without the limit',
    async (_, method) => {
      const f = await fixture();
      const id = await chunk(f, { channelId: f.publicChannelId });
      // One connection: a search that kept it, or left its limit on it, shows below.
      const client = new PrismaClient({
        adapter: new PrismaPg({
          connectionString: stand.apps[0]!.get(ConfigService).getOrThrow<string>('DATABASE_URL'),
          max: 1,
          connectionTimeoutMillis: 2000,
        }),
      });
      const limited = new AiRetrievalRepository(client as unknown as PrismaService, LIMIT_MS);
      const request = {
        workspaceId: f.workspaceId,
        model: storedModel(),
        channelIds: [f.publicChannelId],
        projectIds: [],
        vector: fakeEmbedding(QUESTION),
        text: QUESTION,
      };
      const locked = Promise.withResolvers<undefined>();
      const released = Promise.withResolvers<undefined>();
      // The slow query: it waits for the table as long as the lock is held.
      const lock = stand.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE ai_chunks IN ACCESS EXCLUSIVE MODE`;
          locked.resolve(undefined);
          await released.promise;
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      try {
        try {
          await Promise.race([locked.promise, lock]);
          // Answered while the lock is still held: only the limit can have ended it.
          await expect(limited[method](request)).rejects.toBeInstanceOf(AiSearchTimeoutError);
          await expect(
            client.$queryRaw`SELECT current_setting('statement_timeout') AS value`,
          ).resolves.toEqual([{ value: '0' }]);
        } finally {
          released.resolve(undefined);
          await lock;
        }
        expect((await limited[method](request)).map((hit) => hit.chunkId)).toEqual([id]);
      } finally {
        await client.$disconnect();
      }
    },
  );
});

describe('the embedding call', () => {
  it('sends one request with one input, cut to what the embedder takes', async () => {
    const f = await fixture();
    await retrieval.search({
      userId: DEFAULT_AUTHOR_ID,
      scope: everywhere(f),
      question: 'a'.repeat(5000),
      confirmSend,
    });

    expect(fake.inputs).toEqual([['a'.repeat(4000)]]);
  });

  it('fails, and does not say that nothing was found, when the vector has no direction', async () => {
    const f = await fixture();
    const id = await chunk(f, { channelId: f.publicChannelId });
    expect(await found(f, DEFAULT_AUTHOR_ID)).toEqual([id]);
    fake.answer = { allValues: 0 };

    await expect(search(f, DEFAULT_AUTHOR_ID)).rejects.toBeInstanceOf(AiEmbedResponseInvalidError);
  });

  it('passes as a person when background work has spent its share of the day', async () => {
    const f = await fixture();
    const id = await chunk(f, { channelId: f.publicChannelId });
    const bulk = (cost: number) =>
      gate.acquire(AI_EMBED_GATE_KEY, AI_PRIORITY.BULK, { limits: LIMITS, cost });
    expect(await bulk(8_000)).toMatchObject({ allowed: true });
    expect(await bulk(1)).toMatchObject({ allowed: false });

    expect(await found(f, DEFAULT_AUTHOR_ID)).toEqual([id]);
  });
});
