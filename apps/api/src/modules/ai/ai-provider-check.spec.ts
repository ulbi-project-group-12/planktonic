// UL-1125: an owner checks the connection to the own AI provider of the workspace. A local server stands
// in for the provider, and a small queue with BullMQ's rule of one job per deduplication id for Redis; the
// real queue runs in test/integration/ai-provider-check.int-spec.ts.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  FakeChat,
  type FakeAnswer,
  fails,
  failsIn200,
  key429,
  moderated,
  says,
  unknownModel,
} from '../../../test/fixtures/fake-chat.js';
import { aiKeyRingFromEnv } from '../../core/config/env.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { sealProviderKey } from './ai-key-secrets.js';
import { AiOwnProviders } from './ai-own-provider.js';
import { AI_PRIORITY } from './ai-priority.js';
import {
  AI_PROVIDER_CHECK_WAIT_MS,
  type AiProviderCheckJob,
  type AiProviderCheckOutcome,
  AiProviderChecks,
  checkJobOptions,
} from './ai-provider-check.js';
import { AiProviderCheckProcessor } from './ai-provider-check.processor.js';
import type { ProviderGate } from './provider-gate.js';
import type {
  StoredAiSettings,
  WorkspaceAiSettingsRepository,
} from './workspace-ai-settings.repository.js';
import { WorkspaceAiSettingsService } from './workspace-ai-settings.service.js';

const KEY = 'unit-test-key-ul1125';
const WORKSPACE = '00000000-0000-4000-8000-000000001125';
const RING = `v1:${randomBytes(32).toString('base64')}`;
const ring = aiKeyRingFromEnv({ AI_KEYS_ENCRYPTION_KEYS: RING })!;
const OK = says('{"ok":true}');
const MODEL = 'own-model';

const provider = new FakeChat(OK);
let logged: unknown[][];

beforeEach(async () => {
  await provider.start();
  logged = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const)
    vi.spyOn(Logger.prototype, level).mockImplementation((...line: unknown[]) => {
      logged.push(line);
    });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  provider.reset();
  await provider.stop();
});

function settingsOf(change: Partial<StoredAiSettings> = {}): StoredAiSettings {
  const baseUrl = provider.baseURL;
  return {
    baseUrl,
    apiKeyCiphertext: sealProviderKey(KEY, { workspaceId: WORKSPACE, baseUrl }, ring),
    apiKeyLast4: '1125',
    chatModel: MODEL,
    enabled: true,
    dailyTokenBudget: 1,
    rpmLimit: 1,
    version: 'v1',
    lastCheckedAt: null,
    lastCheckError: null,
    ...change,
  };
}

/** The row of the settings, with the rule of `noteCheck` in the repository. */
function setup({ keys = RING, allow = true }: { keys?: string | null; allow?: boolean } = {}) {
  const db = { row: settingsOf() as StoredAiSettings | null };
  const switches = { 'ai.byok_enabled': true, 'ai.enabled': true };
  const find = vi.fn(() => Promise.resolve(db.row && { ...db.row }));
  const noteCheck = vi.fn<WorkspaceAiSettingsRepository['noteCheck']>((_id, version, at, code) => {
    const { row } = db;
    if (row?.version === version && (row.lastCheckedAt === null || row.lastCheckedAt <= at)) {
      db.row = { ...row, lastCheckedAt: at, lastCheckError: code };
    }
    return Promise.resolve();
  });
  const gate = {
    acquire: vi.fn<ProviderGate['acquire']>().mockResolvedValue({ allowed: true }),
    settle: vi.fn<ProviderGate['settle']>().mockResolvedValue(undefined),
    throttled: vi.fn<ProviderGate['throttled']>().mockResolvedValue(1),
    succeeded: vi.fn<ProviderGate['succeeded']>().mockResolvedValue(undefined),
    hung: vi.fn<ProviderGate['hung']>().mockResolvedValue(undefined),
  };
  const providers = new AiOwnProviders(
    { find, noteCheck } as unknown as WorkspaceAiSettingsRepository,
    gate as unknown as ProviderGate,
    settingsStub(switches),
    {
      AI_KEYS_ENCRYPTION_KEYS: keys ?? undefined,
      AI_BYOK_ALLOWED_HOSTS: allow ? new URL(provider.baseURL).host : undefined,
    },
  );
  const processor = new AiProviderCheckProcessor(providers);
  const work = (data: AiProviderCheckJob) => processor.process({ data });
  const check = (change: Partial<AiProviderCheckJob> = {}) =>
    work({
      workspaceId: WORKSPACE,
      version: 'v1',
      waitUntil: Date.now() + AI_PROVIDER_CHECK_WAIT_MS,
      ...change,
    });
  return { db, switches, find, noteCheck, gate, providers, work, check };
}

describe('the call of a check', () => {
  it('asks the stored model once, with a small text of ours and the kind of answer real ones need', async () => {
    const { check, db } = setup();

    expect(await check()).toBe('ok');

    expect(provider.asked).toEqual([MODEL]);
    const body = JSON.parse(provider.bodies[0]!) as Record<string, unknown>;
    expect(body).toMatchObject({ max_tokens: 128, response_format: { type: 'json_schema' } });
    expect(provider.bodies[0]!.length).toBeLessThan(700);
    expect(provider.bodies[0]).not.toContain(WORKSPACE);
    expect(db.row).toMatchObject({ version: 'v1', lastCheckError: null });
    expect(db.row!.lastCheckedAt).toBeInstanceOf(Date);
  });

  it('works for a provider that is not switched on yet', async () => {
    const { check, db } = setup();
    db.row!.enabled = false;

    expect(await check()).toBe('ok');
    expect(db.row).toMatchObject({ enabled: false });
    expect(db.row!.lastCheckedAt).not.toBeNull();
  });

  const echo = `${KEY}: Incorrect API key provided`;
  it.each<[string, FakeAnswer, AiProviderCheckOutcome]>([
    ['401', fails(401, echo), 'ai.provider_unauthorized'],
    ['403', fails(403, echo), 'ai.provider_unauthorized'],
    ['404', fails(404, echo), 'ai.provider_model_not_found'],
    ['400 for an unknown model', unknownModel(MODEL), 'ai.provider_model_not_found'],
    ['400, as without JSON schemas', fails(400, 'response_format'), 'ai.provider_refused'],
    ['402', fails(402, echo), 'ai.provider_refused'],
    ['409', fails(409, echo), 'ai.provider_refused'],
    ['a moderation', moderated(echo), 'ai.provider_refused'],
    ['429', key429(9), 'ai.provider_refused'],
    ['a text that is no JSON', says(`Sure! ${echo}`), 'ai.provider_refused'],
    ['JSON of another shape', says('{"answer":1}'), 'ai.provider_refused'],
    ['an empty text', says(''), 'ai.provider_refused'],
    ['408', fails(408, echo), 'ai.provider_timeout'],
    ['500', fails(500, echo), 'ai.provider_unreachable'],
    ['a failure after its 200', failsIn200(503), 'ai.provider_unreachable'],
    ['half an answer', { ...OK, ends: 'cut' }, 'ai.provider_unreachable'],
    [
      'a redirect',
      { status: 307, headers: { location: 'https://example.com' }, body: {} },
      'ai.provider_unreachable',
    ],
  ])('%s: a code, stored for the owner, and no text or key', async (_what, answer, code) => {
    provider.script(MODEL, answer);
    const { check, db, gate } = setup();

    const outcome = await check();

    expect(outcome).toBe(code);
    expect(provider.asked).toHaveLength(1);
    expect(db.row).toMatchObject({ version: 'v1', lastCheckError: code });
    for (const touched of Object.values(gate)) expect(touched).not.toHaveBeenCalled();
    const seen = inspect([outcome, logged, db.row], { depth: 10 });
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain('Incorrect');
  });

  it.each<[string, string, AiProviderCheckOutcome]>([
    ['nothing was written yet', '', 'ok'],
    ['its JSON had begun', ' {"ok": tr', 'ok'],
    ['its fenced JSON had begun', '```json\n{"ok"', 'ok'],
    ['its bare fenced JSON had begun', '```\n\n{', 'ok'],
    ['a fence had begun', '``', 'ok'],
    ['the label of a fence had begun', '```js', 'ok'],
    ['a fence was still empty', '```json\n', 'ok'],
    // The server ignores the schema, as it will for a real request.
    ['it was fenced text', '```text\nSorry, I cannot', 'ai.provider_refused'],
    ['it was fenced code', '```js\n{"ok"', 'ai.provider_refused'],
    ['it was prose in a fence for JSON', '```json\nSorry, I cannot', 'ai.provider_refused'],
    ['it was prose', `Sure! Here is ${KEY}`, 'ai.provider_refused'],
  ])('judges an answer cut off by our small limit: %s', async (_what, content, outcome) => {
    const cut = says(content);
    const [choice] = (cut.body as { choices: { finish_reason: string }[] }).choices;
    choice!.finish_reason = 'length';
    provider.script(MODEL, cut);

    expect(await setup().check()).toBe(outcome);
    expect(inspect(logged, { depth: 10 })).not.toContain(KEY);
  });

  it('is given up when its settings are removed while the provider hangs', async () => {
    provider.script(MODEL, { ...OK, ends: 'stalls' });
    const { check, db, noteCheck } = setup();
    const outcome = check();
    await vi.waitFor(() => {
      expect(provider.asked).toHaveLength(1);
    });
    const from = performance.now();
    db.row = null;

    expect(await outcome).toBe('unsent');
    expect(performance.now() - from).toBeLessThan(3_000);
    expect(noteCheck).not.toHaveBeenCalled();
  });

  it('reads the settings no more once it is over', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { check, find } = setup();

    expect(await check()).toBe('ok');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(find).toHaveBeenCalledTimes(2);
  });

  const silence = new Promise<never>(() => undefined);
  const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const;

  it('has one read out at a time when the database goes silent', async () => {
    vi.useFakeTimers({ toFake: [...timers] });
    const { check, find } = setup();
    // The look before the send, and the first one of the watch.
    find.mockResolvedValueOnce(settingsOf()).mockReturnValue(silence);
    void check();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(find).toHaveBeenCalledTimes(3);
    expect(provider.asked).toEqual([]);
  });

  it('reads the settings no more after the wait when the look before the send hangs', async () => {
    vi.useFakeTimers({ toFake: [...timers] });
    const { check, find } = setup();
    find.mockResolvedValueOnce(settingsOf()).mockReturnValueOnce(silence);
    void check();

    await vi.advanceTimersByTimeAsync(AI_PROVIDER_CHECK_WAIT_MS);
    const reads = find.mock.calls.length;
    expect(reads).toBeGreaterThan(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(find).toHaveBeenCalledTimes(reads);
    expect(provider.asked).toEqual([]);
  });

  it('goes on when the settings cannot be read while it runs', async () => {
    provider.script(MODEL, () => new Promise((resolve) => setTimeout(resolve, 1_300, OK)) as never);
    const { check, find } = setup();
    const row = settingsOf();
    find.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
    find.mockRejectedValueOnce(new Error('no database'));

    expect(await check()).toBe('ok');
    expect(find).toHaveBeenCalledTimes(3);
  });

  it('gives up in time for the owner who waits, and pauses nothing', async () => {
    provider.script(MODEL, { ...OK, ends: 'stalls' });
    const { check, db, gate } = setup();
    const from = performance.now();

    // The shortest wait in which a call is still made.
    expect(await check({ waitUntil: Date.now() + 6_600 })).toBe('ai.provider_timeout');

    expect(performance.now() - from).toBeLessThan(6_600);
    expect(db.row).toMatchObject({ lastCheckError: 'ai.provider_timeout' });
    expect(gate.hung).not.toHaveBeenCalled();
  }, 10_000);

  it.each([
    ['the key ring is missing', { keys: null }, 'ai.provider_unauthorized'],
    ['its host is no longer allowed', { allow: false }, 'ai.provider_unreachable'],
  ])('is not made when %s', async (_what, env, code) => {
    const { check, db } = setup(env);

    expect(await check()).toBe(code);
    expect(db.row).toMatchObject({ lastCheckError: code });
    expect(provider.asked).toEqual([]);
  });

  type Setup = ReturnType<typeof setup>;
  const changes: [string, (of: Setup) => unknown][] = [
    ['other settings are stored', ({ db }) => (db.row = settingsOf({ version: 'v2' }))],
    ['the settings are removed', ({ db }) => (db.row = null)],
    ['own providers are switched off', ({ switches }) => (switches['ai.byok_enabled'] = false)],
    ['AI is switched off', ({ switches }) => (switches['ai.enabled'] = false)],
  ];
  it.each(changes)('is not made when %s before or while it is prepared', async (_what, change) => {
    for (const during of [false, true]) {
      const of = setup();
      if (during) {
        of.find.mockImplementationOnce(() => {
          const found = { ...of.db.row! };
          change(of);
          return Promise.resolve(found);
        });
      } else change(of);

      expect(await of.check()).toBe('unsent');
      expect(of.noteCheck).not.toHaveBeenCalled();
    }
    // Nor does a key that cannot be opened say anything about them.
    const keyless = setup({ keys: null });
    change(keyless);
    expect(await keyless.check()).toBe('unsent');
    expect(keyless.noteCheck).not.toHaveBeenCalled();
    expect(provider.asked).toEqual([]);
  });

  it('is not made when nobody waits for it any more, or not long enough', async () => {
    const { check, noteCheck } = setup();

    for (const leftMs of [-60_000, 0, 6_000]) {
      expect(await check({ waitUntil: Date.now() + leftMs })).toBe('unsent');
    }
    expect(provider.asked).toEqual([]);
    expect(noteCheck).not.toHaveBeenCalled();
  });

  it('blames the provider for no failure of ours', async () => {
    const { check, find, noteCheck } = setup();
    find.mockResolvedValueOnce(settingsOf()).mockRejectedValueOnce(new Error('no database'));

    await expect(check()).rejects.toThrow('no database');
    expect(provider.asked).toEqual([]);
    expect(noteCheck).not.toHaveBeenCalled();
  });

  it('ends with the wait when the database does not answer', async () => {
    const { check, find } = setup();
    find.mockReturnValue(new Promise(() => undefined));

    expect(await check({ waitUntil: Date.now() + 100 })).toBe('unsent');
  });
});

describe('what the owner sees last', () => {
  const ask = async (providers: AiOwnProviders) => {
    const own = await providers.find(WORKSPACE);
    return own?.chat({
      messages: [{ role: 'user', content: 'a question' }],
      schema: z.object({ ok: z.boolean() }),
      schemaName: 'answer',
      priority: AI_PRIORITY.INTERACTIVE,
    });
  };

  it('is the outcome of the call that was asked last, whatever the order they end in', async () => {
    // Only the clock: each step has a time of its own.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T12:00:00Z') });
    let seed = 1125;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const answers: [FakeAnswer, AiProviderCheckOutcome, boolean][] = [
      // Answer, what a check makes of it, and whether a real request tells the owner too.
      [OK, 'ok', true],
      [fails(401), 'ai.provider_unauthorized', true],
      [fails(402), 'ai.provider_refused', false],
      [fails(503), 'ai.provider_unreachable', false],
      [fails(404), 'ai.provider_model_not_found', false],
    ];
    const { db, check, providers } = setup();
    interface Open {
      version: string;
      at: Date;
      isCheck: boolean;
      end: (answer: FakeAnswer) => void;
      done: Promise<unknown>;
    }
    const open: Open[] = [];
    /** By the rule in words: of the calls about these settings that ended, the one asked last. */
    let best: { at: Date; code: AiProviderCheckOutcome } | null = null;
    let versions = 1;
    let compared = 0;

    const start = async (isCheck: boolean) => {
      const { row } = db;
      const before = provider.asked.length;
      let end: Open['end'] = () => undefined;
      provider.script(
        MODEL,
        () =>
          new Promise((resolve) => {
            end = (answer) => {
              resolve(answer as never);
            };
          }),
      );
      const at = new Date();
      const version = row?.version ?? 'none';
      const done = (isCheck ? check({ version }) : ask(providers)).catch(() => 'failed');
      if (!row || (!isCheck && !row.enabled)) {
        await done;
        expect(provider.asked).toHaveLength(before);
        return;
      }
      // Not `vi.waitFor`: it would move the clock.
      while (provider.asked.length === before)
        await new Promise((resolve) => setImmediate(resolve));
      open.push({
        version,
        at,
        isCheck,
        end: (answer) => {
          end(answer);
        },
        done,
      });
    };
    const finish = async () => {
      const [call] = open.splice(random(open.length), 1);
      if (!call) return;
      const [answer, code, told] = answers[random(answers.length)]!;
      call.end(answer);
      const outcome = await call.done;
      // A check of settings that were changed meanwhile may have been given up.
      const gone = call.version !== db.row?.version;
      if (call.isCheck && !(gone && outcome === 'unsent')) expect(outcome).toBe(code);
      if (gone || !(call.isCheck || told)) return;
      if (!best || best.at <= call.at) best = { at: call.at, code };
    };

    for (let step = 0; step < 600; step += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      const turn = random(20);
      if (turn < 5) await start(true);
      else if (turn < 9) await start(false);
      else if (turn < 17) await finish();
      else {
        // A save, a switch or a removal: what was found before is about other settings.
        versions += 1;
        const version = `v${String(versions)}`;
        db.row = turn === 19 ? null : settingsOf({ version, enabled: random(3) > 0 });
        best = null;
      }
      if (!db.row) continue;
      const expected = best as { at: Date; code: AiProviderCheckOutcome } | null;
      expect([db.row.lastCheckedAt, db.row.lastCheckError]).toEqual([
        expected?.at ?? null,
        expected && expected.code !== 'ok' ? expected.code : null,
      ]);
      if (expected) compared += 1;
    }
    while (open.length > 0) await finish();
    expect(compared).toBeGreaterThan(100);
  }, 60_000);
});

/** One job per deduplication id until it is over, as BullMQ; finished ones stay. */
class FakeQueue {
  readonly jobs = new Map<string, FakeJob>();
  private readonly open = new Map<string, string>();
  /** The worker; null while none runs. */
  worker: ((data: AiProviderCheckJob) => Promise<AiProviderCheckOutcome>) | null = null;

  add(_name: string, data: AiProviderCheckJob, options: ReturnType<typeof checkJobOptions>) {
    const key = options.deduplication!.id;
    const known = this.open.get(key);
    if (known !== undefined) return Promise.resolve({ id: known });
    const id = String(this.jobs.size + 1);
    this.jobs.set(id, { id, data: JSON.parse(JSON.stringify(data)) as AiProviderCheckJob });
    this.open.set(key, id);
    void this.runWaiting();
    return Promise.resolve({ id });
  }

  getJob(id: string) {
    const job = this.jobs.get(id);
    return Promise.resolve(job && { ...job });
  }

  async runWaiting() {
    const { worker } = this;
    if (!worker) return;
    for (const [key, id] of this.open) {
      const job = this.jobs.get(id)!;
      if (job.started) continue;
      job.started = true;
      try {
        job.returnvalue = await worker(job.data);
      } catch (error) {
        job.failedReason = (error as Error).message;
      }
      job.finishedOn = Date.now();
      this.open.delete(key);
    }
  }
}

interface FakeJob {
  id: string;
  data: AiProviderCheckJob;
  started?: boolean;
  returnvalue?: AiProviderCheckOutcome;
  failedReason?: string;
  finishedOn?: number;
}

describe('the wait for a check', () => {
  const apiOf = (queue: FakeQueue) => new AiProviderChecks(queue as never);
  const shortWait = (ms: number) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(ms));
  };

  it('gives one outcome to all who ask at once, on any api', async () => {
    const of = setup();
    const queue = new FakeQueue();
    queue.worker = of.work;
    provider.script(
      MODEL,
      () => new Promise((resolve) => setTimeout(resolve, 100, fails(401))) as never,
    );
    const apis = [apiOf(queue), apiOf(queue)];

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        apis[i % 2]!.run(WORKSPACE, () => Promise.resolve('v1')),
      ),
    );

    expect(new Set(outcomes)).toEqual(new Set(['ai.provider_unauthorized']));
    expect(provider.asked).toHaveLength(1);
    // The next one is a new check.
    expect(await apis[0]!.run(WORKSPACE, () => Promise.resolve('v1'))).toBeNull();
    expect(provider.asked).toHaveLength(2);
  });

  it('has no key, address or name in its job', async () => {
    const queue = new FakeQueue();
    queue.worker = setup().work;
    await apiOf(queue).run(WORKSPACE, () => Promise.resolve('v1'));

    expect([...queue.jobs.values()].map(({ data }) => Object.keys(data))).toEqual([
      ['workspaceId', 'version', 'waitUntil'],
    ]);
  });

  it('never takes the outcome of other settings for that of the stored ones', async () => {
    const of = setup();
    const queue = new FakeQueue();
    queue.worker = of.work;
    provider.script(
      MODEL,
      () => new Promise((resolve) => setTimeout(resolve, 100, fails(401))) as never,
    );
    const api = apiOf(queue);
    const versionNow = () => Promise.resolve(of.db.row!.version);
    const first = api.run(WORKSPACE, versionNow);
    await vi.waitFor(() => {
      expect(provider.asked).toHaveLength(1);
    });
    of.db.row = settingsOf({ version: 'v2' });

    expect(await api.run(WORKSPACE, versionNow)).toBeNull();
    // Nor for the one who asked before the save.
    expect(await first).toBeNull();
    expect(of.db.row).toMatchObject({ version: 'v2', lastCheckError: null });
  });

  it('does not keep a save waiting for a provider that hangs at the old address', async () => {
    const of = setup();
    const queue = new FakeQueue();
    queue.worker = of.work;
    provider.script(MODEL, { ...OK, ends: 'stalls' });
    const api = apiOf(queue);
    const versionNow = () => Promise.resolve(of.db.row!.version);
    const first = api.run(WORKSPACE, versionNow);
    await vi.waitFor(() => {
      expect(provider.asked).toHaveLength(1);
    });
    of.db.row = settingsOf({ version: 'v2' });
    const from = performance.now();

    expect(await Promise.all([first, api.run(WORKSPACE, versionNow)])).toEqual([null, null]);

    expect(performance.now() - from).toBeLessThan(5_000);
    expect(of.db.row).toMatchObject({ version: 'v2', lastCheckError: null });
  }, 20_000);

  it('checks the new settings when they were saved before the call left', async () => {
    const of = setup();
    const queue = new FakeQueue();
    queue.worker = of.work;
    const versions = ['v0', 'v1', 'v1'];

    expect(await apiOf(queue).run(WORKSPACE, () => Promise.resolve(versions.shift()!))).toBeNull();
    expect(provider.asked).toHaveLength(1);
  });

  it('has no outcome for settings that were removed during their check', async () => {
    const queue = new FakeQueue();
    const refusal = new Error('nothing stored');
    let isStored = true;
    queue.worker = () => {
      isStored = false;
      return Promise.resolve('ok' as const);
    };
    const versionNow = () => (isStored ? Promise.resolve('v1') : Promise.reject(refusal));

    await expect(apiOf(queue).run(WORKSPACE, versionNow)).rejects.toBe(refusal);
  });

  it.each([
    ['given up', 'unsent'],
    ['answered too late', 'ok'],
  ] as const)(
    'checks three versions for one who asks, each %s, and no more',
    async (_what, outcome) => {
      const queue = new FakeQueue();
      queue.worker = vi.fn(() => Promise.resolve(outcome));
      let saves = 0;
      // A save before every look.
      const versionNow = () => Promise.resolve(`v${String((saves += 1))}`);

      expect(await apiOf(queue).run(WORKSPACE, versionNow)).toBe('ai.provider_timeout');
      const checked = [...queue.jobs.values()].map(({ data }) => data.version);
      expect(checked).toHaveLength(3);
      expect(new Set(checked).size).toBe(3);
    },
    20_000,
  );

  it('ends without a worker, and what it leaves behind sends nothing and blocks nobody', async () => {
    const of = setup();
    const queue = new FakeQueue();
    const api = apiOf(queue);
    shortWait(300);
    expect(await api.run(WORKSPACE, () => Promise.resolve('v1'))).toBe('ai.provider_timeout');
    vi.restoreAllMocks();
    expect(queue.jobs.size).toBe(1);
    // The worker is back a minute later.
    queue.jobs.get('1')!.data.waitUntil -= 60_000;

    const again = api.run(WORKSPACE, () => Promise.resolve('v1'));
    queue.worker = of.work;
    await queue.runWaiting();

    expect(await again).toBeNull();
    expect(queue.jobs.get('1')).toMatchObject({ returnvalue: 'unsent' });
    expect(provider.asked).toHaveLength(1);
  });

  it('adds no job once the one who asked is gone', async () => {
    const queue = new FakeQueue();
    shortWait(50);
    let answer: (version: string) => void = () => undefined;
    const versionNow = () => new Promise<string>((resolve) => (answer = resolve));

    expect(await apiOf(queue).run(WORKSPACE, versionNow)).toBe('ai.provider_timeout');
    answer('v1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queue.jobs.size).toBe(0);
  });

  it.each([
    ['the job cannot be added', 'add'],
    ['it cannot be read', 'getJob'],
  ] as const)('answers 503 when %s', async (_what, command) => {
    const queue = new FakeQueue();
    vi.spyOn(queue, command).mockRejectedValue(new Error('no Redis'));

    await expect(apiOf(queue).run(WORKSPACE, () => Promise.resolve('v1'))).rejects.toMatchObject({
      status: 503,
      response: { code: 'service.unavailable' },
    });
  });

  it('answers 503 when the worker failed, and with the refusal of the settings', async () => {
    const queue = new FakeQueue();
    queue.worker = () => Promise.reject(new Error('no database'));
    const api = apiOf(queue);

    await expect(api.run(WORKSPACE, () => Promise.resolve('v1'))).rejects.toMatchObject({
      response: { code: 'service.unavailable' },
    });
    const refusal = new Error('nothing stored');
    await expect(api.run(WORKSPACE, () => Promise.reject(refusal))).rejects.toBe(refusal);
  });
});

describe('WorkspaceAiSettingsService.test', () => {
  const caller = { userId: 'u', sessionId: 's', request: {} } as never;

  function service({ keys = RING }: { keys?: string | null } = {}) {
    const may = { read: true, update: true };
    const switches = { 'ai.byok_enabled': true, 'ai.enabled': true };
    const db = { row: settingsOf() as StoredAiSettings | null };
    const run = vi.fn<AiProviderChecks['run']>(async (_id, versionNow) => {
      await versionNow();
      return 'ai.provider_refused';
    });
    const record = vi.fn(() => Promise.resolve({ id: 'a' }));
    const beforeCheck = vi.fn((_write: unknown, onFound: (tx: unknown) => Promise<unknown>) =>
      onFound({}).then(() => undefined),
    );
    const settings = new WorkspaceAiSettingsService(
      {
        findWorkspace: () => Promise.resolve({ id: WORKSPACE }),
        find: () => Promise.resolve(db.row),
        beforeCheck,
      } as never,
      {
        can: (_user: unknown, permission: string) =>
          Promise.resolve(permission === 'workspace.read' ? may.read : may.update),
      } as never,
      { record } as never,
      settingsStub(switches),
      {} as never,
      {} as never,
      { run } as never,
      { get: (name: string) => (name === 'AI_KEYS_ENCRYPTION_KEYS' ? keys : undefined) } as never,
    );
    return { test: () => settings.test('slug', caller), may, switches, db, run, record };
  }

  it('answers with the code, and the journal says who asked and no more', async () => {
    const { test, record } = service();

    expect(await test()).toEqual({ error: 'ai.provider_refused' });
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      actor: { kind: 'user', userId: 'u', sessionId: 's' },
      action: 'workspace.ai_settings.test',
      target: { type: 'workspace', id: WORKSPACE },
      maskFieldNames: false,
      request: {},
    });
  });

  it('asks nobody while the server takes no provider, or AI is switched off', async () => {
    const noKeys = service({ keys: null });
    const noOwn = service();
    noOwn.switches['ai.byok_enabled'] = false;
    const noAi = service();
    noAi.switches['ai.enabled'] = false;

    for (const [of, code] of [
      [noKeys, 'ai.own_provider_unavailable'],
      [noOwn, 'ai.own_provider_unavailable'],
      [noAi, 'ai.disabled'],
    ] as const) {
      await expect(of.test()).rejects.toMatchObject({ status: 503, response: { code } });
      expect(of.record).not.toHaveBeenCalled();
      expect(of.run).not.toHaveBeenCalled();
    }
  });

  it('asks nobody when the journal does not take the record', async () => {
    const { test, record, run } = service();
    record.mockRejectedValue(new Error('no journal'));

    await expect(test()).rejects.toThrow('no journal');
    expect(run).not.toHaveBeenCalled();
  });

  it('answers 409 when the settings were removed meanwhile', async () => {
    const { test, db } = service();
    db.row = null;

    await expect(test()).rejects.toMatchObject({ response: { code: 'request.conflict' } });
  });

  it.each([
    ['the role', { update: false }, 'workspace.update_forbidden'],
    ['the workspace', { read: false, update: false }, 'workspace.not_found'],
  ])('keeps the outcome from somebody who lost %s during the check', async (_w, lost, code) => {
    const { test, run, may } = service();
    run.mockImplementation(() => {
      Object.assign(may, lost);
      return Promise.resolve(null);
    });

    await expect(test()).rejects.toMatchObject({ response: { code } });
  });
});
