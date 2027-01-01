// UL-1093: the job of `ai reindex-project`, on an in-memory stand-in for the tables it reads and a
// fake embeddings server. The SQL (the pages, the orphans, the access) and the locks run in
// test/integration/ai-index-project.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddings } from '../../../../test/fixtures/fake-embeddings.js';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import type { ProviderGate } from '../provider-gate.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import { AiIndexNothingStoredError, type AiIndexResult } from './ai-index-job.js';
import { AiIndexProcessor } from './ai-index.processor.js';
import { DecisionIndexHandler } from './decision-index.handler.js';
import { AI_INDEX_PAGE_SOURCES, ProjectIndexHandler } from './project-index.handler.js';
import {
  AI_INDEX_MAX_REFUSED,
  AI_INDEX_MAX_TRIES,
  AI_INDEX_SLICE_MS,
  indexBasis,
  WindowProgress,
} from './source-indexer.js';
import { StandupAnswerIndexHandler } from './standup-answer-index.handler.js';
import { TaskIndexHandler } from './task-index.handler.js';

const uuid = (n: number) => `0198c1a2-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PROJECT = uuid(1);
const CHANNEL = uuid(2);
/** Where the standup posted before. */
const EARLIER = uuid(3);
const fake = new FakeEmbeddings();

interface Task {
  id: string;
  title: string;
  column: string;
}
interface Decision {
  id: string;
  title: string;
  status: string;
}
interface Answer {
  id: string;
  messageId: string;
  channelId: string;
  text: string;
  deleted: boolean;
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

let projects: Set<string>;
let tasks: Task[];
let decisions: Decision[];
let answers: Answer[];
let rows: Map<string, Row>;
/** Runs before each read outside a transaction: other people change things between any two. */
let beforeRead: (() => Promise<void>) | undefined;

const after = <T extends { id: string }>(list: T[], where: { id?: { gt: string } }, take: number) =>
  list
    .filter(({ id }) => where.id === undefined || id > where.id.gt)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, take);

function database(inTransaction: boolean) {
  const read = async () => {
    if (!inTransaction) await beforeRead?.();
  };
  interface Page {
    where: { id?: { gt: string } };
    take: number;
  }
  const byId = <T extends { id: string }>(list: T[], id: string) =>
    list.find((one) => one.id === id);
  return {
    $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(database(true)),
    $queryRaw: () => Promise.resolve([]),
    $executeRaw: (sql: TemplateStringsArray, value: unknown) => {
      if (sql.join('').includes('DELETE')) {
        const alive: Record<string, { id: string; deleted?: boolean }[]> = {
          TASK: tasks,
          DECISION: decisions,
          STANDUP_ANSWER: answers,
        };
        let count = 0;
        for (const [key, row] of rows) {
          const source = byId(alive[row.sourceType]!, row.sourceId);
          if (row.projectId === value && (source === undefined || source.deleted === true)) {
            rows.delete(key);
            count += 1;
          }
        }
        return Promise.resolve(count);
      }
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
    project: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(projects.has(where.id) ? { id: where.id } : null),
    },
    channel: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve({
          type: 'PUBLIC',
          name: where.id,
          workspaceId: uuid(8),
          projectId: PROJECT,
        }),
      findMany: () => Promise.resolve([]),
    },
    task: {
      findMany: async ({ where, take }: Page) => {
        await read();
        return after(tasks, where, take);
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        await read();
        const task = byId(tasks, where.id);
        return task
          ? {
              number: 1,
              title: task.title,
              description: '',
              blockedReason: null,
              createdAt: new Date(),
              projectId: PROJECT,
              project: { key: 'WEB', workspaceId: uuid(8) },
              column: { name: task.column },
              events: [],
            }
          : null;
      },
    },
    decision: {
      findMany: async ({ where, take }: Page) => {
        await read();
        return after(decisions, where, take);
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        await read();
        const decision = byId(decisions, where.id);
        return decision
          ? {
              title: decision.title,
              body: 'Because.',
              status: decision.status,
              supersedeReason: null,
              createdAt: new Date(),
              projectId: PROJECT,
              project: { workspaceId: uuid(8) },
              supersededBy: null,
            }
          : null;
      },
    },
    standupAnswer: {
      findUnique: async ({ where }: { where: { messageId: string } }) => {
        await read();
        const answer = answers.find(({ messageId }) => messageId === where.messageId);
        return answer ? { id: answer.id, message: { channelId: answer.channelId } } : null;
      },
      findMany: async ({ where, take }: Page) => {
        await read();
        return after(answers, where, take).map(({ id, messageId, channelId }) => ({
          id,
          messageId,
          message: { channelId },
        }));
      },
      findFirst: async ({
        where,
      }: {
        where: { id: string; messageId: string; message: { channelId: string } };
      }) => {
        await read();
        const answer = byId(answers, where.id);
        if (!answer || answer.deleted || answer.channelId !== where.message.channelId) return null;
        return {
          run: { localDate: '2026-12-10' },
          message: {
            bodyText: answer.text,
            createdAt: new Date(),
            editedAt: null,
            author: { name: 'Ann' },
          },
        };
      },
    },
    aiChunk: {
      findMany: ({ where }: { where: { sourceType: string; sourceId: string } }) =>
        Promise.resolve(
          [...rows.values()].filter(
            (row) => row.sourceType === where.sourceType && row.sourceId === where.sourceId,
          ),
        ),
      deleteMany: ({
        where,
      }: {
        where: { sourceId?: string; OR?: { id: string; contentHash: string }[] };
      }) => {
        let count = 0;
        for (const [key, row] of rows) {
          const hit = where.OR
            ? where.OR.some(
                ({ id, contentHash }) => id === row.id && contentHash === row.contentHash,
              )
            : row.sourceId === where.sourceId;
          if (hit) {
            rows.delete(key);
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      groupBy: ({ where }: { where: { projectId: string; sourceType: { in: string[] } } }) => {
        const own = [...rows.values()].filter(
          (row) =>
            row.projectId === where.projectId && where.sourceType.in.includes(row.sourceType),
        );
        return Promise.resolve(
          [...new Set(own.map(({ model }) => model))].map((model) => ({ model })),
        );
      },
    },
  };
}

const gate = {
  epoch: () => Promise.resolve('0'),
  acquire: vi.fn<ProviderGate['acquire']>(),
  throttled: vi.fn<ProviderGate['throttled']>(),
  succeeded: vi.fn<ProviderGate['succeeded']>(),
  settle: vi.fn<ProviderGate['settle']>(),
};

function run(
  name: string,
  data: Record<string, string>,
  {
    model = 'bge-m3',
    enabled = true,
    save,
  }: {
    model?: string;
    enabled?: boolean;
    save?: (data: Record<string, string>) => void;
  } = {},
): Promise<AiIndexResult> {
  const embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'unit-key',
      model,
      batchSize: 10,
      limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 0.8 },
    },
    gate as unknown as ProviderGate,
  );
  const chunks = new AiChunkRepository(database(false) as unknown as PrismaService);
  const processor = new AiIndexProcessor(
    [
      new ProjectIndexHandler(chunks, embedder),
      new TaskIndexHandler(chunks, embedder),
      new DecisionIndexHandler(chunks, embedder),
      new StandupAnswerIndexHandler(chunks, embedder),
    ],
    embedder,
    settingsStub({ 'ai.enabled': enabled }),
    new MetricsService(),
    gate as unknown as ProviderGate,
  );
  const job = {
    name,
    data,
    updateData: (next: Record<string, string>) => {
      save?.(next);
      return Promise.resolve();
    },
    moveToDelayed: () => Promise.resolve(),
  };
  return processor.process(job as unknown as Job<Record<string, string>>, 'token');
}

let data: Record<string, string>;

/** The command's job to its end, through the pauses that give its slot back. */
async function reindex(
  options: Parameters<typeof run>[2] = {},
  from: Record<string, string> = { projectId: PROJECT },
): Promise<AiIndexResult> {
  data = from;
  for (;;) {
    try {
      return await run('reindex-project', data, { ...options, save: (next) => (data = next) });
    } catch (error) {
      if (!(error instanceof DelayedError)) throw error;
    }
  }
}

const contents = () => [...rows.values()].map(({ content }) => content).sort();
const expected = () =>
  [
    ...tasks.map(({ title, column }) => `WEB-1 · ${title} · ${column}`),
    ...decisions.map(({ title, status }) => `Decision · ${title} · ${status}\nBecause.`),
    ...answers
      .filter(({ deleted }) => !deleted)
      .map(({ text }) => `Standup 2026-12-10 · Ann\n${text}`),
  ].sort();

const task = (n: number, title = `task${String(n)}`): Task => ({
  id: uuid(3000 + n),
  title,
  column: 'To do',
});
const decision = (n: number): Decision => ({
  id: uuid(2000 + n),
  title: `decision${String(n)}`,
  status: 'ACCEPTED',
});
const answer = (n: number, channelId = CHANNEL): Answer => ({
  id: uuid(1000 + n),
  messageId: uuid(4000 + n),
  channelId,
  text: `answer${String(n)}`,
  deleted: false,
});

beforeAll(() => fake.start());
afterAll(() => fake.stop());
let logged: string[];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'debug'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
  }
  fake.reset();
  gate.acquire.mockReset().mockResolvedValue({ allowed: true, day: 1 });
  beforeRead = undefined;
  projects = new Set([PROJECT]);
  tasks = [task(1), task(2)];
  decisions = [decision(1)];
  answers = [answer(1, EARLIER), answer(2)];
  rows = new Map();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('ai.index reindex-project (UL-1093)', () => {
  it('indexes tasks, then decisions, then answers, and a second run calls nobody', async () => {
    await expect(reindex()).resolves.toMatchObject({
      outcome: 'DONE',
      tasks: 2,
      decisions: 1,
      answers: 2,
      counts: { embedded: 5 },
    });
    expect(contents()).toEqual(expected());
    // Questions of users go first.
    expect(gate.acquire.mock.calls.map(([, priority]) => priority)).toEqual(
      Array(5).fill(AI_PRIORITY.BULK),
    );
    expect(fake.inputs.flat().map((text) => text.split(' ')[0])).toEqual([
      'WEB-1',
      'WEB-1',
      'Decision',
      'Standup',
      'Standup',
    ]);
    // Each answer has the channel of its reply, also after the standup moved.
    expect([...rows.values()].map(({ channelId, projectId }) => [channelId, projectId])).toEqual([
      [null, PROJECT],
      [null, PROJECT],
      [null, PROJECT],
      [EARLIER, PROJECT],
      [CHANNEL, PROJECT],
    ]);
    expect(logged.join()).toContain(`project ${PROJECT}: DONE tasks=2 decisions=1 answers=2 `);

    fake.requests.length = 0;
    await expect(reindex()).resolves.toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 0, unchanged: 5 },
    });
    expect(fake.requests).toEqual([]);
  });

  it('goes through more than a page of each kind', async () => {
    tasks = Array.from({ length: AI_INDEX_PAGE_SOURCES + 3 }, (_, n) => task(n));
    decisions = Array.from({ length: AI_INDEX_PAGE_SOURCES + 1 }, (_, n) => decision(n));

    await expect(reindex()).resolves.toMatchObject({
      tasks: AI_INDEX_PAGE_SOURCES + 3,
      decisions: AI_INDEX_PAGE_SOURCES + 1,
      answers: 2,
    });
    expect(contents()).toEqual(expected());
  });

  it('replaces what is stale or of another model, and drops what has no source', async () => {
    await reindex();
    tasks[0]!.column = 'Done';
    decisions[0]!.status = 'SUPERSEDED';
    tasks.pop();
    answers[1]!.deleted = true;
    fake.requests.length = 0;

    await expect(reindex()).resolves.toMatchObject({
      outcome: 'DONE',
      tasks: 1,
      answers: 1,
      counts: { embedded: 2, unchanged: 1, deleted: 2 },
    });
    expect(contents()).toEqual(expected());

    fake.requests.length = 0;
    await expect(reindex({ model: 'other' })).resolves.toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 3 },
    });
    expect(fake.requests).toHaveLength(3);
  });

  it('ends PARTIAL when another worker left a row of another model behind the walk', async () => {
    // A row of another project does not count.
    const elsewhere = { projectId: uuid(7), sourceType: 'TASK', model: 'old' };
    rows.set('elsewhere', elsewhere as Row);
    await expect(reindex()).resolves.toMatchObject({ outcome: 'DONE' });

    decisions.push(decision(2));
    fake.whileOpen = () => {
      // The first task is behind the walk by now.
      [...rows.values()].find(({ sourceId }) => sourceId === tasks[0]!.id)!.model = 'old';
    };
    await expect(reindex()).resolves.toMatchObject({ outcome: 'PARTIAL' });
    expect(logged.join()).toContain('rows of another model');
  });

  it('gives its slot back and goes on where it was', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += AI_INDEX_SLICE_MS));
    const places: string[] = [];
    data = { projectId: PROJECT };
    let result: AiIndexResult | undefined;
    while (result === undefined) {
      try {
        result = await run('reindex-project', data, { save: (next) => (data = next) });
      } catch (error) {
        if (!(error instanceof DelayedError)) throw error;
        places.push(`${data.kind!} ${data.after!.slice(-4)}`);
      }
    }
    expect(places).toEqual([
      'tasks 3001',
      'tasks 3002',
      'decisions 2001',
      'answers 1001',
      'answers 1002',
    ]);
    expect(result).toMatchObject({ outcome: 'DONE', tasks: 2, decisions: 1, answers: 2 });
    expect(fake.requests).toHaveLength(5);
  });

  it('goes on after a failed call or a closed gate with what is left', async () => {
    fake.failures = [null, null, { status: 503 }];
    data = { projectId: PROJECT };
    await expect(run('reindex-project', data, { save: (next) => (data = next) })).rejects.toThrow(
      /503|InternalServer/,
    );
    expect(data).toMatchObject({ kind: 'tasks', after: tasks[1]!.id, tasks: '2' });

    gate.acquire.mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1 });
    fake.requests.length = 0;
    await expect(reindex({}, data)).resolves.toMatchObject({
      outcome: 'DONE',
      tasks: 2,
      decisions: 1,
      answers: 2,
    });
    expect(fake.requests).toHaveLength(3);
  });

  it('starts from the beginning when the model changed while it was away', async () => {
    fake.failures = [null, null, { status: 503 }];
    data = { projectId: PROJECT };
    await run('reindex-project', data, { save: (next) => (data = next) }).catch(() => undefined);

    await expect(reindex({ model: 'other' }, data)).resolves.toMatchObject({
      tasks: 2,
      counts: { embedded: 5 },
    });
  });

  it('gives the tries of a source that went away to nobody else', async () => {
    let now = Date.now();
    // The first task keeps changing, and the job is paused in the middle of its tries.
    fake.whileOpen = () => {
      now += AI_INDEX_SLICE_MS;
      tasks[0]!.title += '+';
    };
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    data = { projectId: PROJECT };
    // As many tries as a text gets.
    for (let at = 0; at < 3; at += 1) {
      await expect(
        run('reindex-project', data, { save: (next) => (data = next) }),
      ).rejects.toBeInstanceOf(DelayedError);
    }
    expect(data).toMatchObject({ item: tasks[0]!.id, tries: '0:0=3' });
    fake.whileOpen = undefined;
    tasks.shift();
    tasks[0]!.title = 'next';

    await expect(reindex({}, data)).resolves.toMatchObject({
      outcome: 'DONE',
      tasks: 1,
      counts: { unsettled: 0 },
    });
    expect(contents()).toEqual(expected());
  });

  it.each([
    ['while the job is paused on it', AI_INDEX_SLICE_MS],
    ['while its refused text is at the provider', 0],
  ])('forgets the refusal of a source that is deleted %s', async (_, slice) => {
    [tasks, decisions, answers] = [[], [], [answer(1)]];
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    fake.answer = { failFor: 'answer1' };
    fake.whileOpen = () => {
      now += slice;
      if (slice === 0) answers = [];
    };
    data = { projectId: PROJECT };
    if (slice > 0) {
      await expect(
        run('reindex-project', data, { save: (next) => (data = next) }),
      ).rejects.toBeInstanceOf(DelayedError);
      expect(data).toMatchObject({ item: answers[0]!.id, leftOut: '1' });
      answers = [];
    }

    await expect(reindex({}, data)).resolves.toMatchObject({
      outcome: 'DONE',
      answers: 0,
      counts: { refused: 0 },
    });
  });

  it('takes what a gone source left out, refused or ever changing, out of the counts', () => {
    const progress = new WindowProgress('bge-m3', {
      basis: indexBasis('bge-m3'),
      refused: `0:0:${'a'.repeat(64)}`,
      tries: `0:0=1,0:1=${String(AI_INDEX_MAX_TRIES + 1)}`,
      leftOut: '3',
      unsettled: '2',
    });
    progress.drop();
    expect(progress.counts).toMatchObject({ refused: 2, unsettled: 1 });
    expect(progress.data()).toEqual({ basis: indexBasis('bge-m3'), leftOut: '2', unsettled: '1' });
  });

  it('keeps the refusals of finished sources when the paused one is deleted', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    fake.answer = { failFor: 'WEB-1' };
    fake.whileOpen = () => {
      // Only the second task's call takes the rest of the slice.
      if (fake.requests.length === 2) now += AI_INDEX_SLICE_MS;
    };
    data = { projectId: PROJECT };
    await expect(
      run('reindex-project', data, { save: (next) => (data = next) }),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(data).toMatchObject({ item: tasks[1]!.id, leftOut: '2' });
    tasks.pop();

    await expect(reindex({}, data)).resolves.toMatchObject({
      outcome: 'PARTIAL',
      counts: { refused: 1 },
    });
  });

  it('ends PARTIAL over a text that is refused, and does the rest', async () => {
    fake.answer = { failFor: 'task1' };
    await expect(reindex()).resolves.toMatchObject({
      outcome: 'PARTIAL',
      counts: { refused: 1, embedded: 4 },
    });
  });

  it('fails after a page of refusals, however many sources they are', async () => {
    tasks = Array.from({ length: 30 }, (_, n) => task(n));
    fake.answer = { failFor: 'WEB-1' };

    await expect(reindex()).rejects.toThrow(/BadRequestError/);
    expect(fake.requests).toHaveLength(AI_INDEX_MAX_REFUSED);
  });

  it('counts refusals page by page', async () => {
    const bad = AI_INDEX_MAX_REFUSED - 1;
    tasks = Array.from({ length: 2 * AI_INDEX_PAGE_SOURCES }, (_, n) =>
      task(n, n % AI_INDEX_PAGE_SOURCES < bad ? `unusable${String(n)}` : `fine${String(n)}`),
    );
    fake.answer = { failFor: 'unusable' };

    await expect(reindex()).resolves.toMatchObject({
      outcome: 'PARTIAL',
      counts: { refused: 2 * bad },
    });
  });

  it('fails when nothing of the project can be stored', async () => {
    fake.answer = { failFor: '·' };
    await expect(reindex()).rejects.toThrow(
      new AiIndexNothingStoredError(`project ${PROJECT}`, 5).message,
    );
  });

  it('sends nothing with AI off, and skips a project that is gone', async () => {
    await expect(reindex({ enabled: false })).resolves.toEqual({ outcome: 'DISABLED' });
    projects.clear();
    await expect(reindex()).resolves.toMatchObject({ outcome: 'SKIPPED' });
    expect(fake.requests).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('ends with the live texts whatever changes, fails or waits during it', async () => {
    const seen = { during: 0, failed: 0, gone: 0, jobs: 0, paused: 0, refused: 0 };
    for (let seed = 1; seed <= 100; seed += 1) {
      let state = seed * 7919;
      const random = (below: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * below);
      };
      fake.reset();
      beforeRead = undefined;
      tasks = [task(1), task(2), task(3)];
      decisions = [decision(1), decision(2)];
      answers = [answer(1, EARLIER), answer(2), answer(3)];
      rows = new Map();
      // Older than the index, made while AI was off: the command alone knows of them.
      await reindex();
      tasks[1]!.title = 'unseen';

      let version = 0;
      /** The jobs that the changes wrote events for. */
      const queued: [string, Record<string, string>][] = [];
      let busy = false;
      const change = async () => {
        if (busy || random(4) !== 0) return;
        busy = true;
        seen.during += 1;
        const what = random(7);
        const some = <T>(list: T[]) => list[random(list.length)];
        const next = `v${String((version += 1))}`;
        if (what === 0 && tasks.length > 0) {
          const changed = some(tasks)!;
          changed.title = next;
          queued.push(['reindex-task', { taskId: changed.id }]);
        } else if (what === 1 && tasks.length > 0) {
          // No event: a renamed column.
          some(tasks)!.column = next;
        } else if (what === 2 && tasks.length > 0) {
          tasks.splice(random(tasks.length), 1);
          seen.gone += 1;
        } else if (what === 3 && decisions.length > 0) {
          const old = some(decisions)!;
          old.status = 'SUPERSEDED';
          const added = decision(100 + version);
          decisions.push(added);
          queued.push(['reindex-decision', { decisionId: old.id }]);
          queued.push(['reindex-decision', { decisionId: added.id }]);
        } else if (what <= 5) {
          const changed = some(answers);
          if (changed) {
            // As an edit and a deletion do: the rows leave in their transaction.
            for (const [key, row] of rows) {
              if (row.messageIds.includes(changed.messageId)) rows.delete(key);
            }
            if (what === 4) changed.text = next;
            else changed.deleted = true;
            queued.push(['reindex-standup-answer', { messageId: changed.messageId }]);
          }
        } else if (queued.length > 0) {
          // The other slot of the queue.
          const [name, payload] = queued.shift()!;
          seen.jobs += 1;
          await run(name, payload);
        }
        busy = false;
      };
      beforeRead = change;
      fake.whileOpen = change;
      let now = 0;
      vi.spyOn(Date, 'now').mockImplementation(
        () => (now += random(3) === 0 ? AI_INDEX_SLICE_MS : 1),
      );

      data = { projectId: PROJECT };
      let result: AiIndexResult | undefined;
      /** The most refusals the result may count. */
      let refusals = 0;
      while (result === undefined) {
        const status = [500, 400][random(5)];
        fake.failures = status === undefined ? [] : [{ status }];
        try {
          result = await run('reindex-project', data, { save: (next) => (data = next) });
        } catch (error) {
          if (!(error instanceof DelayedError)) seen.failed += 1;
        }
        if (status === 400 && fake.failures.length === 0) {
          refusals += 1;
          seen.refused += 1;
        }
        const { item } = data;
        if (result === undefined && item !== undefined && random(2) === 0) {
          // The source the job stopped on is deleted before it comes back.
          seen.paused += 1;
          refusals -= data.refused?.split(',').length ?? 0;
          tasks = tasks.filter(({ id }) => id !== item);
          decisions = decisions.filter(({ id }) => id !== item);
          const gone = answers.find(({ id }) => id === item);
          if (gone) gone.deleted = true;
          for (const [key, row] of rows) {
            if (gone && row.messageIds.includes(gone.messageId)) rows.delete(key);
          }
        }
      }
      expect(result.counts!.refused, `seed ${String(seed)}`).toBeGreaterThanOrEqual(0);
      expect(result.counts!.refused, `seed ${String(seed)}`).toBeLessThanOrEqual(refusals);
      beforeRead = undefined;
      fake.whileOpen = undefined;
      fake.failures = [];
      vi.mocked(Date.now).mockRestore();
      for (const [name, payload] of queued) await run(name, payload);
      // A renamed column behind the job's place has no job: the next run finds it.
      await expect(reindex()).resolves.toMatchObject({ outcome: 'DONE' });
      expect(contents(), `seed ${String(seed)}`).toEqual(expected());
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(20);
    // 100 orders take about 3 s; a slow runner needed more than the default 5 s.
  }, 20_000);
});
