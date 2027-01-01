// UL-390, UL-1089: threads in the search index, on a small in-memory stand-in for the tables and a fake
// embeddings server. The changes write their events and take their rows out with the real code. The
// locks and the SQL run in test/integration/ai-index-threads.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddings } from '../../../../test/fixtures/fake-embeddings.js';
import type { MessageSendFacts } from '../../../core/access/access.service.js';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import type { OutboxService } from '../../../core/outbox/outbox.service.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import type { ChannelType, MessageKind, Prisma } from '../../../generated/prisma/client.js';
import { MessagesRepository } from '../../messages/messages.repository.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import type { ProviderGate } from '../provider-gate.js';
import {
  AiChunkRepository,
  AiChunkWriteError,
  channelSource,
  type IndexSource,
  removeMessageFromIndex,
  threadSource,
} from './ai-chunk.repository.js';
import { type AiIndexResult, AiIndexUnsettledError } from './ai-index-job.js';
import { AiIndexProcessor } from './ai-index.processor.js';
import { AI_INDEX_PAGE_WINDOWS, ChannelIndexHandler } from './channel-index.handler.js';
import { ChannelWindowsHandler } from './channel-windows.handler.js';
import { windowSeqs } from './channel-windows.js';
import { AI_INDEX_MAX_REFUSED, AI_INDEX_SLICE_MS } from './source-indexer.js';
import { ThreadIndexHandler } from './thread-index.handler.js';
import { threadBlockOf } from './thread-chunks.js';

const uuid = (n: number) => `0198c1a2-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CHANNEL = uuid(1);
const DIRECT = uuid(2);
const OPEN = uuid(3);
const GONE = uuid(4);

interface Message {
  id: string;
  channelId: string;
  seq: bigint | null;
  parentId: string | null;
  threadSeq: number | null;
  replyCount: number;
  kind: MessageKind;
  bodyText: string;
  forwardedBody: string | null;
  forwardedChannelId: string | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  author: { name: string };
}
interface Row {
  id: string;
  sourceType: string;
  sourceId: string;
  windowSeq: bigint;
  part: number;
  workspaceId: string;
  projectId: string | null;
  channelId: string | null;
  messageIds: string[];
  content: string;
  contentHash: string;
  model: string;
}
interface Event {
  type: keyof typeof OUTBOX_EVENTS;
  payload: Record<string, string>;
}

let channels: Map<string, { type: ChannelType; name: string | null; lastSeq: bigint }>;
let messages: Message[];
let rows: Map<string, Row>;
let events: Event[];
/** Runs before each read outside a transaction: other people change things between any two. */
let beforeRead: (() => Promise<void>) | undefined;
let writeError: Error | undefined;

const inRange = (value: bigint | number | null, range?: { gte: bigint; lte: bigint }) =>
  range === undefined || (value !== null && value >= range.gte && value <= range.lte);

/** The queries of the index, answered from memory. */
function database(inTransaction: boolean) {
  const read = async () => {
    if (!inTransaction) await beforeRead?.();
  };
  return {
    $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(database(true)),
    $queryRaw: () => Promise.resolve([]),
    $executeRaw: (sql: TemplateStringsArray, value: unknown) => {
      if (sql.join('').includes('DELETE')) {
        for (const [key, row] of rows) {
          if (row.messageIds.includes(value as string)) rows.delete(key);
        }
        return Promise.resolve(0);
      }
      if (writeError) return Promise.reject(writeError);
      const { values } = value as Prisma.Sql;
      for (let at = 0; at < values.length; at += 13) {
        const [sourceType, sourceId, windowSeq, part, workspaceId, projectId, channelId, ...rest] =
          values.slice(at, at + 13);
        const [messageIds, content, contentHash, model] = rest;
        const id = [sourceType, sourceId, windowSeq, part].map(String).join(':');
        const place = { id, sourceType, sourceId, windowSeq, part };
        const scope = { workspaceId, projectId, channelId };
        rows.set(id, { ...place, ...scope, messageIds, content, contentHash, model } as Row);
      }
      return Promise.resolve(0);
    },
    channel: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        await read();
        const channel = channels.get(where.id);
        return channel ? { ...channel, workspaceId: uuid(8), projectId: uuid(9) } : null;
      },
      // No change here: it follows the read of the texts, and nothing waits after that one.
      findMany: ({ where }: { where: { id: { in: string[] }; type: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in
            .filter((id) => where.type.in.includes(channels.get(id)?.type ?? ''))
            .map((id) => ({ id })),
        ),
    },
    message: {
      // The root of a job, or the next one with replies: the messages are in the order of `seq`.
      findFirst: async ({
        where,
      }: {
        where: { id?: string; channelId: string; seq?: { gte: bigint }; replyCount?: object };
      }) => {
        await read();
        const found = messages.find(
          ({ id, channelId, parentId, seq, replyCount }) =>
            (where.id === undefined || id === where.id) &&
            channelId === where.channelId &&
            parentId === null &&
            (where.seq === undefined || seq! >= where.seq.gte) &&
            (where.replyCount === undefined || replyCount > 0),
        );
        return found ? { id: found.id, seq: found.seq, replyCount: found.replyCount } : null;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        await read();
        const pieces = where.OR as {
          id?: string;
          parentId?: string | null;
          seq?: { gte: bigint; lte: bigint };
          threadSeq?: { gte: bigint; lte: bigint };
        }[];
        return messages
          .filter(
            (row) =>
              row.channelId === where.channelId &&
              row.kind === where.kind &&
              row.deletedAt === where.deletedAt &&
              pieces.some(
                ({ id, parentId, seq, threadSeq }) =>
                  (id === undefined || row.id === id) &&
                  (parentId === undefined || row.parentId === parentId) &&
                  inRange(row.seq, seq) &&
                  inRange(row.threadSeq, threadSeq),
              ),
          )
          .toSorted((a, b) => Number(a.seq ?? 1e9) - Number(b.seq ?? 1e9))
          .map((row) => ({ ...row }));
      },
    },
    aiChunk: {
      findMany: async ({
        where,
      }: {
        where: { sourceType: string; sourceId: string; windowSeq: { in: bigint[] } };
      }) => {
        await read();
        return [...rows.values()].filter(
          ({ sourceType, sourceId, windowSeq }) =>
            sourceType === where.sourceType &&
            sourceId === where.sourceId &&
            where.windowSeq.in.includes(windowSeq),
        );
      },
      groupBy: ({ where }: { where: { channelId: string; sourceType: { in: string[] } } }) => {
        const found = [...rows.values()].filter(
          ({ channelId, sourceType }) =>
            channelId === where.channelId && where.sourceType.in.includes(sourceType),
        );
        return Promise.resolve(
          [...new Set(found.map(({ model }) => model))].map((model) => ({ model })),
        );
      },
      deleteMany: ({ where }: { where: { OR?: Partial<Row>[] } & Partial<Row> }) => {
        const any = where.OR ?? [where];
        const hit = [...rows].filter(([, row]) =>
          any.some((one) =>
            Object.entries(one).every(([key, value]) => row[key as keyof Row] === value),
          ),
        );
        for (const [key] of hit) rows.delete(key);
        return Promise.resolve({ count: hit.length });
      },
    },
  };
}
const prisma = () => database(false) as unknown as PrismaService;
const tx = () => database(true) as unknown as Prisma.TransactionClient;

const fake = new FakeEmbeddings();
const gate = {
  epoch: () => Promise.resolve('0'),
  acquire: vi.fn<ProviderGate['acquire']>(),
  throttled: vi.fn<ProviderGate['throttled']>(),
  succeeded: vi.fn<ProviderGate['succeeded']>(),
  settle: vi.fn<ProviderGate['settle']>(),
};
let updateData: ((data: Record<string, string>) => Promise<void>) | undefined;

function run(
  { type, payload }: Event,
  {
    batchSize = 10,
    configured = true,
    enabled = true,
    model = 'bge-m3',
    save,
  }: {
    batchSize?: number;
    configured?: boolean;
    enabled?: boolean | (() => boolean);
    model?: string;
    save?: typeof updateData;
  } = {},
): Promise<AiIndexResult> {
  const embedder = new AiEmbedder(
    configured
      ? {
          baseURL: fake.baseUrl,
          apiKey: 'unit-key',
          model,
          batchSize,
          limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 0.8 },
        }
      : null,
    gate as unknown as ProviderGate,
  );
  const repository = new AiChunkRepository(prisma());
  const settings = settingsStub({ 'ai.enabled': typeof enabled === 'function' || enabled });
  if (typeof enabled === 'function') vi.spyOn(settings, 'get').mockImplementation(enabled);
  const processor = new AiIndexProcessor(
    [
      new ChannelIndexHandler(repository, embedder),
      new ChannelWindowsHandler(repository, embedder),
      new ThreadIndexHandler(repository, embedder),
    ],
    embedder,
    settings,
    new MetricsService(),
    gate as unknown as ProviderGate,
  );
  const job = {
    name: OUTBOX_EVENTS[type].job,
    data: payload,
    updateData: (data: Record<string, string>) => (save ?? updateData)?.(data) ?? Promise.resolve(),
    moveToDelayed: () => Promise.resolve(),
  };
  return processor.process(job as unknown as Job<Record<string, string>>, 'token');
}

let onEvent: ((event: Event) => void) | undefined;
const outbox = {
  add: (_tx: unknown, type: Event['type'], payload: Event['payload']) => {
    // As the relay: a payload the schema refuses never gets here.
    OUTBOX_EVENTS[type].payload.parse(payload);
    events.push({ type, payload });
    onEvent?.({ type, payload });
    return Promise.resolve();
  },
};
const writer = new MessagesRepository(prisma(), outbox as unknown as OutboxService);
const queue = (message: Message) =>
  writer.queueReindex(
    tx(),
    {
      channel: { id: message.channelId, type: channels.get(message.channelId)!.type },
    } as unknown as MessageSendFacts,
    message,
  );

let made = 100;
/** A message or, with `rootId`, a reply, and its event: as the two transactions write them. */
async function send(
  bodyText: string,
  { rootId, ...fields }: Partial<Message> & { rootId?: string } = {},
): Promise<string> {
  const channelId = fields.channelId ?? CHANNEL;
  const channel = channels.get(channelId)!;
  const root = messages.find(({ id }) => id === rootId);
  if (root) root.replyCount += 1;
  else channel.lastSeq += 1n;
  const message: Message = {
    id: uuid((made += 1)),
    channelId,
    seq: root ? null : channel.lastSeq,
    parentId: root?.id ?? null,
    threadSeq: root?.replyCount ?? null,
    replyCount: 0,
    kind: 'USER',
    bodyText,
    forwardedBody: null,
    forwardedChannelId: null,
    createdAt: new Date('2026-12-22T09:00:00Z'),
    editedAt: null,
    deletedAt: null,
    author: { name: 'Ann' },
    ...fields,
  };
  messages.push(message);
  // `insertReplyIn` writes no event for a standup answer.
  if (!(root && message.kind === 'STANDUP')) await queue(message);
  return message.id;
}
const byId = (id: string) => messages.find((message) => message.id === id)!;
async function edit(id: string, bodyText: string): Promise<void> {
  Object.assign(byId(id), { bodyText, editedAt: new Date() });
  await removeMessageFromIndex(tx(), id);
  await queue(byId(id));
}
async function remove(id: string): Promise<void> {
  Object.assign(byId(id), { bodyText: '', forwardedBody: null, deletedAt: new Date() });
  await removeMessageFromIndex(tx(), id);
  await queue(byId(id));
}

const threadRows = () =>
  [...rows.values()]
    .filter(({ sourceType }) => sourceType === 'THREAD')
    .toSorted((a, b) => Number(a.windowSeq - b.windowSeq) || a.part - b.part);
/** Runs the last event of a thread and returns its result and the texts it sent. */
async function index(options?: Parameters<typeof run>[1]) {
  const event = events.findLast(({ type }) => type === 'ai.index.thread');
  expect(event).toBeDefined();
  fake.requests.length = 0;
  const result = await run(event!, options);
  return { result, sent: fake.inputs.flat() };
}
/** A root and `count` replies with the texts "reply 1." and so on, all in the index. */
async function thread(count: number, fields: Partial<Message> = {}) {
  const rootId = await send('the root.', fields);
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    ids.push(await send(`reply ${String(n)}.`, { rootId, channelId: byId(rootId).channelId }));
  }
  return { rootId, ids };
}

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  channels = new Map([
    [CHANNEL, { type: 'PUBLIC', name: 'general', lastSeq: 0n }],
    [DIRECT, { type: 'DM', name: null, lastSeq: 0n }],
    [OPEN, { type: 'PRIVATE', name: 'open', lastSeq: 0n }],
  ]);
  messages = [];
  rows = new Map();
  events = [];
  beforeRead = undefined;
  writeError = undefined;
  updateData = undefined;
  onEvent = undefined;
  gate.acquire.mockReset().mockResolvedValue({ allowed: true, day: 1 });
  gate.throttled.mockReset().mockImplementation((_key, ms) => Promise.resolve(ms ?? 1000));
  gate.succeeded.mockReset().mockResolvedValue(undefined);
  gate.settle.mockReset().mockResolvedValue(undefined);
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('ai.index reindex-thread', () => {
  it('stores the thread as one row of its root, for the readers of its channel', async () => {
    const { rootId, ids } = await thread(3);

    expect((await index()).result).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(threadRows()).toMatchObject([
      {
        sourceId: rootId,
        windowSeq: 1n,
        part: 0,
        channelId: CHANNEL,
        workspaceId: uuid(8),
        projectId: uuid(9),
        messageIds: [rootId, ...ids],
      },
    ]);
    expect(gate.acquire.mock.calls[0]?.[1]).toBe(AI_PRIORITY.BACKGROUND);
    expect((await index()).sent).toEqual([]);
  });

  it('embeds only the block of a new, an edited and a deleted reply', async () => {
    const { rootId, ids } = await thread(45);
    expect((await index()).sent).toHaveLength(3);

    await send('one more.', { rootId });
    expect((await index()).sent).toEqual([expect.stringContaining('one more.')]);

    await edit(ids[4]!, 'edited.');
    expect(threadRows().map(({ windowSeq }) => windowSeq)).toEqual([21n, 41n]);
    expect((await index()).sent).toEqual([expect.stringContaining('edited.')]);

    await remove(ids[24]!);
    expect(threadRows().map(({ windowSeq }) => windowSeq)).toEqual([1n, 41n]);
    const { sent } = await index();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('reply 25.');
    expect(threadRows()[1]?.messageIds).toHaveLength(20);
  });

  it('reads and embeds a bounded part of a thread of thousands', async () => {
    const { rootId, ids } = await thread(2_000);
    const [batchSize, replies] = [10, 200];

    // The newest reply: its block alone.
    expect((await index({ batchSize })).sent).toHaveLength(1);
    // The root: the first blocks alone.
    await edit(rootId, 'new root.');
    expect((await index({ batchSize })).sent).toHaveLength(replies / 20);
    expect(threadRows().at(-2)?.windowSeq).toBe(181n);
    await edit(ids[250]!, 'edited.');
    expect((await index({ batchSize })).sent).toHaveLength(1);
  });

  it('builds what is left of a thread without its deleted root, also after a new reply', async () => {
    const { rootId, ids } = await thread(2);
    await index();

    await remove(rootId);
    expect(threadRows()).toEqual([]);
    await index();
    expect(threadRows()).toMatchObject([{ messageIds: ids }]);

    const later = await send('later.', { rootId });
    await index();
    expect(threadRows()).toMatchObject([{ messageIds: [...ids, later] }]);
    expect(threadRows()[0]?.content).not.toContain('the root.');
  });

  it('has no row once every reply is deleted', async () => {
    const { ids } = await thread(2);
    await index();
    for (const id of ids) await remove(id);

    expect(await index()).toMatchObject({ result: { outcome: 'DONE' }, sent: [] });
    expect(threadRows()).toEqual([]);
  });

  it('leaves out a standup post and its answers, and keeps the replies of people', async () => {
    const { rootId } = await thread(0, { kind: 'STANDUP' });
    await send('an answer.', { rootId, kind: 'STANDUP' });
    expect(events.filter(({ type }) => type === 'ai.index.thread')).toEqual([]);

    const comment = await send('a comment.', { rootId });
    const { sent } = await index();

    expect(sent).toEqual([expect.not.stringMatching(/the root|an answer/)]);
    expect(threadRows()).toMatchObject([{ messageIds: [comment] }]);
  });

  it('writes no event in a direct conversation, and sends nothing if one is made', async () => {
    const { rootId } = await thread(1, { channelId: DIRECT });
    expect(events).toEqual([]);

    const payload = { channelId: DIRECT, rootId, threadSeq: '1' };
    expect(await run({ type: 'ai.index.thread', payload })).toMatchObject({ outcome: 'SKIPPED' });
    expect(fake.requests).toHaveLength(0);
    expect(rows.size).toBe(0);
  });

  it('skips a root that is not of this channel', async () => {
    const { rootId } = await thread(1);
    const payload = { channelId: OPEN, rootId, threadSeq: '1' };
    expect(await run({ type: 'ai.index.thread', payload })).toEqual({ outcome: 'SKIPPED' });
  });

  it.each([
    ['a thread', () => threadSource(CHANNEL, uuid(50))],
    ['a channel', () => channelSource(CHANNEL)],
  ])('writes %s under the lock of its channel, taken before the text is read', async (_, of) => {
    const steps: string[] = [];
    const client = database(true);
    const locking = {
      ...client,
      $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
        steps.push(sql.join('?').replaceAll(/\s+/g, ' ').trim(), String(values));
        return Promise.resolve([]);
      },
      channel: {
        ...client.channel,
        findUnique: (query: { where: { id: string } }) => {
          steps.push('read');
          return client.channel.findUnique(query);
        },
      },
    };
    const held = { $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(locking) };

    await new AiChunkRepository(held as unknown as PrismaService).writeSource(of(), 'm', [1n], []);

    expect(steps).toEqual([
      'SELECT id FROM channels WHERE id = ?::uuid FOR SHARE',
      CHANNEL,
      'read',
    ]);
  });

  describe('text forwarded to the channel', () => {
    it.each([
      ['a private channel', OPEN, true],
      ['a direct conversation', DIRECT, false],
      ['a channel that is gone', GONE, false],
    ])('from %s follows the rule of the windows', async (_name, forwardedChannelId, isSent) => {
      const forwarded = { forwardedBody: 'forwarded words', forwardedChannelId };
      const { rootId } = await thread(1, forwarded);
      await send('a note.', { rootId, ...forwarded });

      const { sent } = await index();

      const count = sent.join().split('forwarded words').length - 1;
      expect(count).toBe(isSent ? 2 : 0);
      expect(sent.join()).toContain('the root.');
      expect(sent.join()).toContain('a note.');
      expect(threadRows().map(({ content }) => content)).toEqual(sent);
    });

    it('gives a root of nothing else no place in the row', async () => {
      const root = { bodyText: '', forwardedBody: 'words', forwardedChannelId: DIRECT };
      const { ids } = await thread(1, root);
      expect((await index()).sent).toEqual([expect.not.stringContaining('words')]);
      expect(threadRows()).toMatchObject([{ messageIds: ids }]);
    });

    it('is not sent when its source goes while the call waits for its slot', async () => {
      await thread(1, { forwardedBody: 'forwarded words', forwardedChannelId: OPEN });
      gate.acquire.mockImplementationOnce(() => {
        channels.delete(OPEN);
        return Promise.resolve({ allowed: true, day: 1 });
      });
      expect((await index()).sent).toEqual([expect.not.stringContaining('forwarded words')]);
    });
  });

  describe('a change during the job', () => {
    it.each<[string, (rootId: string, id: string) => Promise<void>]>([
      ['a deleted reply', (_, id) => remove(id)],
      ['an edited reply', (_, id) => edit(id, 'newer.')],
      ['a deleted root', (rootId) => remove(rootId)],
      ['an edited root', (rootId) => edit(rootId, 'newer.')],
    ])('keeps the text of %s from being sent and from being stored', async (_, change) => {
      for (const during of ['wait', 'call'] as const) {
        const { rootId, ids } = await thread(2);
        const text = byId(rootId).bodyText;
        const old = `old ${during}.`;
        await edit(ids[0]!, old);
        await edit(rootId, `${text} ${old}`);
        const apply = async () => {
          await change(rootId, ids[0]!);
          expect(threadRows().filter(({ sourceId }) => sourceId === rootId)).toEqual([]);
        };
        if (during === 'wait') {
          gate.acquire.mockImplementationOnce(async () => {
            await apply();
            return { allowed: true, day: 1 };
          });
        } else {
          fake.whileOpen = () => {
            fake.whileOpen = undefined;
            return apply();
          };
        }

        const { result, sent } = await index();

        expect(result.outcome).toBe('DONE');
        // Changed while it was out: its vector is dropped and the new text sent.
        expect(result.counts?.stale).toBe(during === 'wait' ? 0 : 1);
        expect(sent).toHaveLength(during === 'wait' ? 1 : 2);
        const stored = threadRows().filter(({ sourceId }) => sourceId === rootId);
        expect(stored.map(({ content }) => content)).toEqual([sent.at(-1)]);
        // The root and the reply both had it; the one that did not change still does.
        expect(stored[0]!.content.split(old)).toHaveLength(2);
      }
    });

    it('takes every row of a thread whose channel may not be indexed any more', async () => {
      const { rootId } = await thread(25);
      await index();
      await edit(rootId, 'newer.');
      expect(threadRows()).toEqual([]);
      await index();
      expect(threadRows()).toHaveLength(2);
      await send('one more.', { rootId });
      fake.whileOpen = () => {
        channels.get(CHANNEL)!.type = 'GROUP';
      };

      expect((await index()).result).toMatchObject({ outcome: 'SKIPPED', counts: { stale: 1 } });
      expect(threadRows()).toEqual([]);
    });
  });

  it('remembers its place after a delay', async () => {
    const { rootId } = await thread(25);
    let saved: Record<string, string> | undefined;
    updateData = (data) => {
      saved = data;
      return Promise.resolve();
    };
    gate.acquire
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });

    await expect(index({ batchSize: 1 })).rejects.toBeInstanceOf(DelayedError);
    expect(saved).toMatchObject({ channelId: CHANNEL, rootId, threadSeq: '25' });
    fake.requests.length = 0;
    expect(await run({ type: 'ai.index.thread', payload: saved! })).toMatchObject({
      outcome: 'DONE',
    });

    expect(fake.inputs.flat()).toHaveLength(1);
    expect(threadRows()).toHaveLength(2);
  });

  it('fails, to be tried again, on a text that changes under every call', async () => {
    const { ids } = await thread(1);
    let n = 0;
    fake.whileOpen = () => edit(ids[0]!, `version ${String((n += 1))}.`);

    await expect(index()).rejects.toBeInstanceOf(AiIndexUnsettledError);
    expect(fake.requests).toHaveLength(3);
    expect(threadRows()).toEqual([]);
  });

  it('sends nothing without a provider or with AI switched off', async () => {
    await thread(1);
    for (const options of [{ configured: false }, { enabled: false }]) {
      expect(await index(options)).toEqual({ result: { outcome: 'DISABLED' }, sent: [] });
    }
  });

  it('keeps the text out of the log, the result and the error of a failed write', async () => {
    const { rootId } = await thread(1);
    writeError = new Error('duplicate key: the root. reply 1.');
    const error = await index().catch((thrown: unknown) => thrown as Error);
    expect(error).toBeInstanceOf(AiChunkWriteError);
    writeError = undefined;
    const { result } = await index();

    const logged = (['log', 'warn', 'error', 'debug'] as const).flatMap(
      (method) => vi.mocked(Logger.prototype[method]).mock.calls,
    );
    expect(JSON.stringify(logged)).toContain(rootId);
    const told = [logged, result, (error as Error).message, (error as Error).cause];
    expect(JSON.stringify(told)).not.toMatch(/the root|reply 1/);
  });
});

describe('ai.index reindex-channel', () => {
  const COMMAND: Event = { type: 'ai.index.channel', payload: { channelId: CHANNEL } };
  /** Runs a job of the command, a new one unless it goes on with `data`, and what it sent. */
  let data: Record<string, string>;
  async function reindex(options?: Parameters<typeof run>[1], from = COMMAND.payload) {
    fake.requests.length = 0;
    data = from;
    const save = (next: Record<string, string>) => {
      data = next;
      return Promise.resolve();
    };
    const result = await run({ type: COMMAND.type, payload: from }, { save, ...options });
    return { result, sent: fake.inputs.flat() };
  }
  const logged = () => vi.mocked(Logger.prototype.log).mock.calls.join('\n');
  const heldIds = () => threadRows().flatMap(({ messageIds }) => messageIds);

  it('indexes every thread no event told of, and sends nothing a second time', async () => {
    const plain = await thread(3);
    const long = await thread(250);
    const headless = await thread(2);
    Object.assign(byId(headless.rootId), { bodyText: '', deletedAt: new Date() });
    const standup = await thread(0, { kind: 'STANDUP' });
    const comment = await send('a comment.', { rootId: standup.rootId });
    const emptied = await thread(1);
    Object.assign(byId(emptied.ids[0]!), { bodyText: '', deletedAt: new Date() });

    const { result, sent } = await reindex();

    expect(result).toMatchObject({ outcome: 'DONE', threads: 5, upToSeq: '5' });
    expect(logged()).toMatch(/DONE upToSeq=5 threads=5 /);
    // One window, and the blocks of 3, 250, 2 and 1 replies.
    expect(sent).toHaveLength(1 + 1 + 13 + 1 + 1);
    const blocks = threadRows().filter(({ sourceId }) => sourceId === long.rootId);
    expect(blocks.map(({ windowSeq }) => windowSeq)).toEqual(
      Array.from({ length: 13 }, (_, at) => BigInt(at * 20 + 1)),
    );
    expect(
      heldIds()
        .filter((id) => id !== plain.rootId && id !== long.rootId)
        .sort(),
    ).toEqual([...plain.ids, ...long.ids, ...headless.ids, comment].sort());
    expect(gate.acquire.mock.calls.every(([, priority]) => priority === AI_PRIORITY.BULK)).toBe(
      true,
    );

    expect(await reindex()).toMatchObject({ result: { outcome: 'DONE', threads: 5 }, sent: [] });
  });

  it('reads at most a page of replies and sends at most a batch at a time', async () => {
    await thread(450);
    const sizes: number[] = [];
    const { findMany } = database(false).message;
    const client = { ...database(false), message: { ...database(false).message } };
    client.message.findMany = async (query) => {
      const found = await findMany(query);
      sizes.push(found.length);
      return found;
    };
    vi.spyOn(AiChunkRepository.prototype, 'currentChunks').mockImplementation(
      async (source, pieces, model) =>
        (await source.read(client as never, pieces, model))?.chunks ?? null,
    );

    await reindex({ batchSize: 4 });

    expect(heldIds().filter((id) => byId(id).parentId !== null)).toHaveLength(450);
    // 200 replies and the root.
    expect(Math.max(...sizes)).toBe(201);
    expect(Math.max(...fake.inputs.map((inputs) => inputs.length))).toBe(4);
  });

  it('replaces what an old api or another model left, and removes what is gone', async () => {
    const edited = await thread(45);
    const emptied = await thread(2);
    const refused = await thread(1);
    await reindex({ model: 'former' });
    const former = threadRows()[0]!.model;
    // As an api without UL-389 does it: the rows stay, and there is no event.
    Object.assign(byId(edited.ids[4]!), { bodyText: 'edited.' });
    for (const id of [...edited.ids.slice(20, 40), ...emptied.ids]) {
      Object.assign(byId(id), { bodyText: '', deletedAt: new Date() });
    }
    Object.assign(byId(refused.ids[0]!), { bodyText: 'unusable.' });
    fake.answer = { zeroFor: 'unusable.' };

    const { result } = await reindex();

    expect(result).toMatchObject({ outcome: 'PARTIAL', threads: 3, counts: { refused: 1 } });
    expect(logged()).toMatch(/PARTIAL upToSeq=3 threads=3 .*refused=1/);
    expect(threadRows().map(({ sourceId, windowSeq }) => [sourceId, windowSeq])).toEqual([
      [edited.rootId, 1n],
      [edited.rootId, 41n],
    ]);
    expect(
      threadRows()
        .map(({ content }) => content)
        .join(),
    ).not.toContain('reply 5.');
    expect([...rows.values()].some(({ model }) => model === former)).toBe(false);
  });

  it('does not say DONE while a row of a thread is of another model', async () => {
    await thread(1);
    await thread(1);
    await reindex({ model: 'former' });
    const late = threadRows()[0]!;
    fake.whileOpen = () => {
      // The old worker writes over a thread the job has passed.
      if (fake.requests.length === 3) rows.set(late.id, late);
    };
    expect((await reindex()).result).toMatchObject({ outcome: 'PARTIAL', threads: 2 });
    fake.whileOpen = undefined;
    expect(await reindex()).toMatchObject({
      result: { outcome: 'DONE' },
      sent: [expect.any(String)],
    });
  });

  it('goes on in the middle of a long thread, whatever got its first reply meanwhile', async () => {
    const early = await send('no reply yet.');
    const { ids } = await thread(250);
    gate.acquire
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
    await expect(reindex()).rejects.toBeInstanceOf(DelayedError);
    expect(data).toMatchObject({ threadFrom: '2', repliesDone: '200', threads: '0' });
    // Its own job builds it; here it must not take the place of the thread in work.
    await send('the first reply.', { rootId: early });

    const { result, sent } = await reindex({}, data);

    expect(result).toMatchObject({ outcome: 'DONE', threads: 1 });
    expect(sent).toHaveLength(3);
    expect(heldIds()).toEqual(expect.arrayContaining(ids));
  });

  it('starts from the beginning when the model changed while it waited', async () => {
    await thread(1);
    await thread(1);
    gate.acquire
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
    await expect(reindex()).rejects.toBeInstanceOf(DelayedError);
    expect(data).toMatchObject({ threadFrom: '2', threads: '1' });

    const { result, sent } = await reindex({ model: 'next' }, data);
    expect(result).toMatchObject({ outcome: 'DONE', threads: 2 });
    expect(sent).toHaveLength(3);
  });

  it('gives its slot back between threads, and counts them over the whole job', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let n = 0; n < 3; n += 1) await thread(1);
      fake.whileOpen = () => {
        vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
      };
      await expect(reindex()).rejects.toBeInstanceOf(DelayedError);
      for (const threads of ['1', '2', '3']) {
        await expect(reindex({}, data)).rejects.toBeInstanceOf(DelayedError);
        expect(data.threads).toBe(threads);
      }
      expect(await reindex({}, data)).toMatchObject({
        result: { outcome: 'DONE', threads: 3 },
        sent: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['the provider fails', () => (fake.failures = [null, null, { status: 500 }]), undefined],
    ['AI is switched off', () => undefined, 'DISABLED'],
  ])(
    'leaves no wrong text when %s in the middle, and a new run does the rest',
    async (_, arrange, outcome) => {
      for (let n = 0; n < 3; n += 1) await thread(1);
      arrange();
      const enabled = () => outcome === undefined || fake.requests.length < 2;

      const stopped = await reindex({ enabled }).catch((error: unknown) => error);

      if (outcome === undefined) expect(stopped).toBeInstanceOf(Error);
      else {
        expect(stopped).toMatchObject({ result: { outcome, threads: 1 } });
        expect(logged()).toMatch(/DISABLED threads=1 /);
      }
      expect(threadRows()).toHaveLength(1);
      expect(await reindex()).toMatchObject({ result: { outcome: 'DONE', threads: 3 } });
      expect(fake.inputs.flat()).toHaveLength(2);
      expect(threadRows()).toHaveLength(3);
    },
  );

  it('stops after a page of refusals, however many threads they are spread over', async () => {
    for (let n = 0; n < 30; n += 1) await thread(1);
    await reindex();
    rows = new Map([...rows].filter(([, { sourceType }]) => sourceType !== 'THREAD'));
    fake.answer = { failFor: 'reply 1.' };

    await expect(reindex()).rejects.toThrow(/BadRequestError/);

    expect(fake.requests).toHaveLength(AI_INDEX_MAX_REFUSED);
  });

  it('counts refusals page by page, so a channel with a few on each is indexed', async () => {
    const bad = AI_INDEX_MAX_REFUSED - 1;
    for (let n = 0; n < 2 * AI_INDEX_PAGE_WINDOWS; n += 1) {
      const rootId = await send('the root.');
      await send(n % AI_INDEX_PAGE_WINDOWS < bad ? 'unusable.' : 'fine.', { rootId });
    }
    fake.answer = { zeroFor: 'unusable.' };

    expect((await reindex()).result).toMatchObject({
      outcome: 'PARTIAL',
      threads: 2 * AI_INDEX_PAGE_WINDOWS,
      counts: { refused: 2 * bad },
    });
  });

  it('indexes the threads of a channel whose own messages are all refused', async () => {
    const { ids } = await thread(1, { kind: 'STANDUP' });
    await send('unusable.');
    fake.answer = { failFor: 'unusable.' };
    expect((await reindex()).result).toMatchObject({ outcome: 'PARTIAL', threads: 1 });
    expect(heldIds()).toEqual(ids);
  });

  it('ends SKIPPED when the channel goes while it waits among the threads', async () => {
    await thread(1);
    await thread(1);
    gate.acquire
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
    await expect(reindex()).rejects.toBeInstanceOf(DelayedError);
    expect(data.threadFrom).toBe('2');
    channels.delete(CHANNEL);
    messages = [];
    expect((await reindex({}, data)).result).toMatchObject({ outcome: 'SKIPPED' });
  });

  it('sends nothing of a direct conversation, nor text forwarded from one', async () => {
    await thread(2, { channelId: DIRECT });
    expect((await reindex({}, { channelId: DIRECT })).result.outcome).toBe('SKIPPED');
    expect(fake.requests).toHaveLength(0);

    const forwarded = { forwardedBody: 'forwarded words', forwardedChannelId: DIRECT };
    const { rootId } = await thread(1, forwarded);
    await send('a note.', { rootId, ...forwarded });
    const { sent } = await reindex();
    expect(sent.join()).toContain('a note.');
    expect(sent.join()).not.toContain('forwarded words');
  });

  it.each([
    ['waits for its slot', 'wait'],
    ['is at the provider', 'call'],
  ])(
    'stores no older text over a newer one when a reply changes while its block %s',
    async (_, during) => {
      const { ids } = await thread(2);
      const change = async () => {
        await edit(ids[0]!, 'newer.');
        await remove(ids[1]!);
        // The live job of the change comes first.
        const event = events.findLast(({ type }) => type === 'ai.index.thread')!;
        await run(event);
      };
      let calls = 0;
      if (during === 'wait') {
        gate.acquire.mockImplementation(async () => {
          if ((calls += 1) === 2) await change();
          return { allowed: true, day: 1 };
        });
      } else {
        fake.whileOpen = async () => {
          if ((calls += 1) === 2) await change();
        };
      }
      const { result, sent } = await reindex();

      expect(result.outcome).toBe('DONE');
      expect(threadRows()).toMatchObject([
        { messageIds: expect.not.arrayContaining([ids[1]]) as unknown },
      ]);
      expect(threadRows()[0]!.content).toContain('newer.');
      // The window, the block (never its old text after the change) and the live job's.
      expect(sent.filter((content) => content.includes('reply 1.'))).toHaveLength(
        during === 'wait' ? 0 : 1,
      );
    },
  );
});

// Replies, edits, deletions and moves of the channel at every point where a job reads or waits, with
// the queue's rule for events of one job. The seeds are fixed, so a failure names a run to repeat.
// With the command the threads and the rows are older than UL-390 or made by an old api: no event tells
// of them, and old text stands in some rows until the command has ended.
async function inAnyOrder(command: boolean): Promise<void> {
  const seen = { during: 0, dropped: 0, again: 0, delayed: 0, unsettled: 0, late: 0, moved: 0 };
  const seenByCommand = { planted: 0, beside: 0, waited: 0, partial: 0 };
  for (let seed = 1; seed <= 150; seed += 1) {
    let state = seed * 7919;
    const random = (below: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * below);
    };
    const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
    beforeRead = undefined;
    updateData = undefined;
    onEvent = undefined;
    fake.reset();
    channels.set(CHANNEL, { type: 'PUBLIC', name: 'general', lastSeq: 0n });
    messages = [];
    rows = new Map();

    /** Every text ever written, unique; `false` once it must be nowhere. */
    const texts = new Map<string, boolean>();
    let written = 0;
    const text = (allowed = true) => {
      const word = `t${String((written += 1))}.`;
      texts.set(word, allowed);
      return word;
    };
    /** An edit leaves the text a message forwards, a deletion does not. */
    const drop = (id: string, withForwarded: boolean) => {
      const { bodyText, forwardedBody } = byId(id);
      if (bodyText !== '') texts.set(bodyText, false);
      if (withForwarded && forwardedBody !== null) texts.set(forwardedBody, false);
    };
    /** Old words an old api left in the rows. */
    const planted = new Set<string>();
    const holdsNoOld = (contents: readonly string[], what: string) => {
      const old = contents.flatMap((content) =>
        (content.match(/\bt\d+\./g) ?? []).filter(
          (word) => texts.get(word) !== true && !(what === 'a row' && planted.has(word)),
        ),
      );
      expect(old, `${what}, seed ${String(seed)}`).toEqual([]);
    };
    /** What a job of the command says when it ends, and what then holds. */
    const ended = (event: Event, { outcome, counts }: AiIndexResult) => {
      const isCommand = event.type === 'ai.index.channel';
      const leftOut = isCommand && counts!.unsettled > 0;
      expect(outcome, `seed ${String(seed)}`).toBe(leftOut ? 'PARTIAL' : 'DONE');
      if (!isCommand) return;
      if (leftOut) seenByCommand.partial += 1;
      seenByCommand.planted += planted.size;
      planted.clear();
    };

    // The queue: an event is dropped while its job waits, and kept for later while it runs.
    const waiting = new Map<string, Event>();
    const later = new Map<string, Event>();
    let active: string | undefined;
    let held: string | undefined;
    onEvent = (event) => {
      const { id } = OUTBOX_EVENTS[event.type].deduplication!(event.payload as never);
      if (active === id) later.set(id, event);
      else if (held === id || waiting.has(id)) seen.dropped += 1;
      else waiting.set(id, event);
    };

    let changing = false;
    /** The other slot of the queue takes a job, from its start to its end or its next wait. */
    const beside = async () => {
      const [id, event] = pick([...waiting]);
      waiting.delete(id);
      let payload = event.payload;
      const save = (next: Record<string, string>) => {
        payload = next;
        return Promise.resolve();
      };
      try {
        ended(event, await run({ type: event.type, payload }, { save }));
        seenByCommand.beside += 1;
      } catch (error) {
        if (!(error instanceof DelayedError)) throw error;
        waiting.set(id, { type: event.type, payload });
      }
    };
    const change = async () => {
      if (active !== undefined) seen.during += 1;
      if (command && active !== undefined && waiting.size > 0 && random(4) === 0) {
        await beside();
        return;
      }
      const roots = messages.filter(({ parentId }) => parentId === null);
      const live = messages.filter(({ deletedAt, kind }) => deletedAt === null && kind === 'USER');
      const kind = random(12);
      if (kind === 0) {
        const channel = channels.get(CHANNEL)!;
        channel.type = channel.type === 'PUBLIC' ? 'PRIVATE' : 'PUBLIC';
        seen.moved += 1;
      } else if (kind === 1) {
        const [forwardedChannelId, isOpen] = pick([
          [DIRECT, false],
          [OPEN, true],
          [GONE, false],
        ] as const);
        await send(text(), { forwardedBody: text(isOpen), forwardedChannelId });
      } else if (kind === 2) {
        await send(text(false), { rootId: pick(roots).id, kind: 'STANDUP' });
      } else if (kind <= 6 || live.length === 0) {
        const rootId = pick(roots).id;
        const count = random(4) === 0 ? 15 + random(10) : 1;
        for (let n = 0; n < count; n += 1) await send(text(), { rootId });
      } else {
        const { id } = pick(live);
        drop(id, kind > 9);
        if (kind <= 9) await edit(id, text());
        else await remove(id);
        // From its commit on the text is nowhere, whatever the job does.
        holdsNoOld(
          [...rows.values()].map(({ content }) => content),
          'a row',
        );
      }
    };
    let leak: Error | undefined;
    let budget = 0;
    const maybe = async (odds: number) => {
      if (changing || budget === 0 || random(odds) > 0) return;
      budget -= 1;
      changing = true;
      await change();
      changing = false;
    };

    const queued = onEvent;
    if (command) onEvent = undefined;
    await send(text());
    await send(text(false), { kind: 'STANDUP' });
    if (command && seed % 10 === 0) {
      for (let n = 0; n < 230; n += 1) await send(text(), { rootId: messages[0]!.id });
    }
    for (let n = 0; n < 8; n += 1) await change();
    if (command) {
      gate.acquire.mockResolvedValue({ allowed: true, day: 1 });
      const payload = { channelId: CHANNEL };
      const model = random(3) === 0 ? 'former' : 'bge-m3';
      await run({ type: 'ai.index.channel', payload }, { model });
      for (const [key] of rows) if (random(4) === 0) rows.delete(key);
      for (const message of messages) {
        if (message.deletedAt !== null || message.kind !== 'USER' || random(5) > 0) continue;
        // As an api without UL-389: the rows stay, and nobody is told.
        for (const word of [message.bodyText, message.forwardedBody ?? '']) {
          texts.set(word, false);
          planted.add(word);
        }
        const isDeleted = random(2) === 0;
        Object.assign(message, { forwardedBody: null, forwardedChannelId: null });
        Object.assign(message, { bodyText: isDeleted ? '' : text() });
        if (isDeleted) message.deletedAt = new Date();
      }
      for (let n = 0; n <= random(2); n += 1) {
        waiting.set(`command ${String(n)}`, { type: 'ai.index.channel', payload });
      }
      fake.reset();
    }
    onEvent = queued;

    beforeRead = () => maybe(6);
    updateData = () => maybe(4);
    gate.acquire.mockImplementation(async () => {
      await maybe(2);
      return random(8) === 0
        ? { allowed: false, reason: 'minute', retryInMs: 5 }
        : { allowed: true, day: 1 };
    });
    fake.whileOpen = async ({ body }) => {
      // Before anything else happens: what came is what the last read saw.
      try {
        holdsNoOld(body.input, 'a sent text');
      } catch (error) {
        // Thrown here, it would only close the connection.
        leak ??= error as Error;
      }
      await maybe(2);
    };
    budget = command ? 80 : 25;
    for (let jobs = 0; waiting.size > 0; jobs += 1) {
      expect(jobs, `the queue never ends, seed ${String(seed)}`).toBeLessThan(500);
      const [id, event] = pick([...waiting]);
      waiting.delete(id);
      let data = event.payload;
      const save = () => maybe(4);
      updateData = (next) => {
        data = next;
        return save();
      };
      for (;;) {
        let done = false;
        active = id;
        try {
          const batchSize = 1 + random(4);
          ended(event, await run({ type: event.type, payload: data }, { batchSize }));
          done = true;
        } catch (error) {
          if (error instanceof AiIndexUnsettledError) seen.unsettled += 1;
          else if (error instanceof DelayedError) {
            seen.delayed += 1;
            if (event.type === 'ai.index.channel') seenByCommand.waited += 1;
          } else throw leak ?? error;
        }
        if (leak) throw leak;
        active = undefined;
        holdsNoOld(
          [...rows.values()].map(({ content }) => content),
          'a row',
        );
        if (done) break;
        // It waits: a change now adds no event of its own.
        held = id;
        await maybe(1);
        held = undefined;
        if (later.has(id)) seen.late += 1;
      }
      const next = later.get(id);
      later.delete(id);
      if (next) {
        seen.again += 1;
        waiting.set(id, next);
      }
    }

    // Exactly the current chunks of every source are there.
    beforeRead = undefined;
    const reader = new AiChunkRepository(prisma());
    const model = [...rows.values()][0]?.model ?? '';
    const wanted: string[] = [];
    const collect = async (source: IndexSource, pieces: bigint[]) => {
      const current = (await reader.currentChunks(source, pieces, model)) ?? [];
      wanted.push(...current.map(({ contentHash }) => contentHash));
    };
    await collect(
      channelSource(CHANNEL),
      windowSeqs(channels.get(CHANNEL)!.lastSeq, 1n, Number.MAX_SAFE_INTEGER),
    );
    for (const { id, parentId, replyCount } of messages) {
      if (parentId !== null || replyCount === 0) continue;
      const last = threadBlockOf(BigInt(replyCount));
      const blocks: bigint[] = [];
      for (let block = 1n; block <= last; block += 20n) blocks.push(block);
      await collect(threadSource(CHANNEL, id), blocks);
    }
    expect(
      [...rows.values()].map(({ contentHash }) => contentHash).sort(),
      `rows, seed ${String(seed)}`,
    ).toEqual(wanted.sort());
    // And every live reply of a person is in one row of its thread, without asking the code above.
    const inThreads = threadRows().flatMap(({ messageIds }) => messageIds);
    const replies = messages.filter(
      ({ parentId, deletedAt, kind }) => parentId !== null && deletedAt === null && kind === 'USER',
    );
    expect(
      replies.filter(({ id }) => inThreads.filter((one) => one === id).length !== 1),
      `replies, seed ${String(seed)}`,
    ).toEqual([]);
  }
  // The runs above did meet what they are for.
  const met = command ? { ...seen, ...seenByCommand } : seen;
  for (const [what, count] of Object.entries(met)) {
    // A text that changes under three tries is rare next to so much other work.
    const isRare = command && (what === 'unsettled' || what === 'partial');
    expect(count, what).toBeGreaterThan(isRare ? 0 : 10);
  }
}
it.each([
  ['the events alone', false],
  ['`ai reindex-channel` beside them', true],
])(
  'never holds or sends an old text, and ends up to date, with %s',
  (_, command) => inAnyOrder(command),
  60_000,
);
