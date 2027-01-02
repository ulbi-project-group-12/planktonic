// UL-950: who answers the requests of a workspace with its own AI provider. Two local servers stand in
// for the shared provider and the workspace's own one; the chain, the client and the connection are real.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  FakeChat,
  type FakeAnswer,
  fails,
  key429,
  moderated,
  says,
} from '../../../test/fixtures/fake-chat.js';
import { aiKeyRingFromEnv } from '../../core/config/env.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AiDayFullError, AiOwnProviderError } from './ai-errors.js';
import { classifyAiFailure } from './ai-failure.js';
import { sealProviderKey } from './ai-key-secrets.js';
import type { AiModelBreaker } from './ai-model-breaker.js';
import { type AiChainRequest, AiModelChain } from './ai-model-chain.js';
import { AiOwnProviders } from './ai-own-provider.js';
import { AI_PRIORITY } from './ai-priority.js';
import { AiProvider } from './ai-provider.js';
import { AiDisabledError } from './ai-switch.js';
import type { ProviderGate } from './provider-gate.js';
import type {
  StoredAiSettings,
  WorkspaceAiSettingsRepository,
} from './workspace-ai-settings.repository.js';

const KEY = 'unit-test-key-ul950';
const PROMPT = 'unit-prompt-ul950';
const WORKSPACE = '00000000-0000-4000-8000-000000000950';
const RING = `v1:${randomBytes(32).toString('base64')}`;
const ring = aiKeyRingFromEnv({ AI_KEYS_ENCRYPTION_KEYS: RING })!;

const shared = new FakeChat(says('{"text":"shared"}'));
const own = new FakeChat(says('{"text":"own"}'));
let logged: unknown[][];

beforeEach(async () => {
  await Promise.all([shared.start(), own.start()]);
  logged = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const)
    vi.spyOn(Logger.prototype, level).mockImplementation((...line: unknown[]) => {
      logged.push(line);
    });
});

afterEach(async () => {
  vi.restoreAllMocks();
  shared.reset();
  own.reset();
  await Promise.all([shared.stop(), own.stop()]);
});

function settingsOf(change: Partial<StoredAiSettings> = {}): StoredAiSettings {
  const baseUrl = change.baseUrl ?? own.baseURL;
  return {
    baseUrl,
    apiKeyCiphertext: sealProviderKey(KEY, { workspaceId: WORKSPACE, baseUrl }, ring),
    apiKeyLast4: 'l950',
    chatModel: 'own-model',
    enabled: true,
    dailyTokenBudget: null,
    rpmLimit: 7,
    version: 'v1',
    lastCheckedAt: null,
    lastCheckError: null,
    ...change,
  };
}

/** `reads`: what the settings are at each look at them; the last one stays. */
function setup(
  reads: (StoredAiSettings | null)[],
  options: {
    byok?: boolean;
    enabled?: boolean;
    keys?: string | null;
    models?: string[];
    allow?: boolean;
  } = {},
) {
  const { byok = true, enabled = true, keys = RING, models = [], allow = true } = options;
  const switches = { 'ai.byok_enabled': byok, 'ai.enabled': enabled };
  const settings = settingsStub(switches);
  const noteCheck = vi.fn<WorkspaceAiSettingsRepository['noteCheck']>().mockResolvedValue();
  const find = vi.fn(() => Promise.resolve(reads.length > 1 ? reads.shift()! : reads[0]!));
  const gate = {
    acquire: vi.fn<ProviderGate['acquire']>().mockResolvedValue({ allowed: true } as never),
    settle: vi.fn().mockResolvedValue(undefined),
    throttled: vi.fn<ProviderGate['throttled']>().mockResolvedValue(9_000),
    succeeded: vi.fn<ProviderGate['succeeded']>().mockResolvedValue(undefined),
    hung: vi.fn<ProviderGate['hung']>().mockResolvedValue(undefined),
  };
  const providers = new AiOwnProviders(
    { find, noteCheck } as unknown as WorkspaceAiSettingsRepository,
    gate as unknown as ProviderGate,
    settings,
    {
      AI_KEYS_ENCRYPTION_KEYS: keys ?? undefined,
      AI_BYOK_ALLOWED_HOSTS: allow ? new URL(own.baseURL).host : undefined,
    },
  );
  const breaker = {
    enter: vi.fn().mockResolvedValue({ state: 'closed' }),
    failed: vi.fn().mockResolvedValue('closed'),
    succeeded: vi.fn().mockResolvedValue('closed'),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const chain = new AiModelChain(
    new AiProvider(
      { baseURL: shared.baseURL, apiKey: 'shared-key', defaultModel: 'shared-model' },
      gate,
    ),
    {
      list: () => Promise.resolve(models.map((modelId) => ({ provider: 'openrouter', modelId }))),
    } as never,
    breaker as unknown as AiModelBreaker,
    providers,
  );
  const beforeSend = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const countIn = vi.fn<AiChainRequest<unknown>['countIn']>().mockResolvedValue(undefined);
  const ask = (deadlineInMs = 180_000) =>
    chain.chat({
      workspaceId: WORKSPACE,
      messages: [{ role: 'user', content: PROMPT }],
      schema: z.object({ text: z.string() }),
      schemaName: 'answer',
      priority: AI_PRIORITY.INTERACTIVE,
      askedAt: new Date(),
      deadlineAt: performance.now() + deadlineInMs,
      countIn,
      beforeSend,
    });
  const failure = async (deadlineInMs?: number) => {
    const error: unknown = await ask(deadlineInMs).then(
      () => 'answered',
      (caught: unknown) => caught,
    );
    return { error, ...classifyAiFailure(error) };
  };
  return { ask, failure, find, noteCheck, gate, providers, beforeSend, countIn, breaker, switches };
}

describe('a workspace with an own provider', () => {
  it('is answered by it, at its own gate and with its own limit', async () => {
    const { ask, gate, noteCheck } = setup([settingsOf()], { models: ['one'] });

    expect(await ask()).toMatchObject({ data: { text: 'own' }, model: 'own-model' });

    expect(own.asked).toEqual(['own-model']);
    expect(shared.asked).toEqual([]);
    expect(gate.acquire).toHaveBeenCalledExactlyOnceWith(
      `chat:ws:${WORKSPACE}:v1`,
      AI_PRIORITY.INTERACTIVE,
      expect.objectContaining({ limits: expect.objectContaining({ rpm: 7 }) as unknown }),
    );
    expect(noteCheck).toHaveBeenCalledExactlyOnceWith(WORKSPACE, 'v1', expect.any(Date), null);
  });

  it.each([
    ['none is stored', null],
    ['it is switched off', { enabled: false }],
  ])('is answered by the shared one when %s', async (_what, change) => {
    const { ask } = setup([change && settingsOf(change)]);

    expect(await ask()).toMatchObject({ data: { text: 'shared' } });
    expect(own.asked).toEqual([]);
  });

  const wrongRing = `v1:${randomBytes(32).toString('base64')}`;
  it.each([
    ['the key ring is missing', { keys: null }, {}, 'ai.provider_unauthorized'],
    ['the key cannot be read', { keys: wrongRing }, {}, 'ai.provider_unauthorized'],
    ['own providers are switched off', { byok: false }, {}, 'ai.disabled'],
    ['its host is no longer allowed', { allow: false }, {}, 'ai.provider_unreachable'],
  ] as const)(
    'fails, and the shared one gets nothing, when %s',
    async (_what, env, change, code) => {
      const { failure, gate, noteCheck } = setup([settingsOf(change)], env);

      expect(await failure()).toMatchObject({ code, retryable: false });
      // The owner is told of a key that has to be entered again, and of nothing that is ours.
      expect(noteCheck.mock.calls.map(([, , , noted]) => noted)).toEqual(
        code === 'ai.provider_unauthorized' ? [code] : [],
      );
      expect(gate.acquire).not.toHaveBeenCalled();
      expect([...own.asked, ...shared.asked]).toEqual([]);
    },
  );

  it.each<[string, FakeAnswer, string]>([
    ['401', fails(401), 'ai.provider_unauthorized'],
    ['403', fails(403), 'ai.provider_unauthorized'],
    ['402', fails(402), 'ai.provider_refused'],
    ['400, as without JSON schemas', fails(400, 'response_format'), 'ai.provider_refused'],
    ['422', fails(422), 'ai.provider_refused'],
    ['a moderation', moderated(PROMPT), 'ai.provider_refused'],
    ['404', fails(404, `no model for ${KEY}: ${PROMPT}`), 'ai.provider_model_not_found'],
  ])('a refusal with %s ends with a code and asks nobody else', async (_what, answer, code) => {
    own.script('own-model', answer);
    const { failure, noteCheck } = setup([settingsOf()], { models: ['one', 'two'] });

    const { error, ...outcome } = await failure();

    expect(outcome).toEqual({ code, retryable: false });
    expect(shared.asked).toEqual([]);
    expect(own.asked).toHaveLength(1);
    expect(noteCheck.mock.calls.map(([, version, , stored]) => [version, stored])).toEqual(
      code === 'ai.provider_unauthorized' ? [['v1', code]] : [],
    );
    const seen = inspect([error, logged], { depth: 10, showHidden: true });
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain(PROMPT);
  });

  it.each([
    [500, 'ai.generation_failed', true],
    [408, 'ai.provider_timeout', true],
    [409, 'ai.generation_failed', false],
  ])('a failure with %i keeps its meaning and not its text', async (status, code, retryable) => {
    own.script('own-model', fails(status, `${KEY}: ${PROMPT}`));
    const { failure } = setup([settingsOf()]);

    const { error, ...outcome } = await failure();

    expect(outcome).toEqual({ code, retryable });
    const seen = inspect([error, logged], { depth: 10, showHidden: true });
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain(PROMPT);
  });

  it.each<[string, FakeAnswer]>([
    ['is down', fails(503)],
    ['breaks off', { ...says('{}'), ends: 'cut' }],
    ['redirects', { status: 307, headers: { location: 'https://example.com' }, body: {} }],
  ])('that %s is not replaced by the shared one', async (_what, answer) => {
    own.script('own-model', answer);
    const { failure } = setup([settingsOf()], { models: ['one', 'two'] });

    expect((await failure()).error).toBeInstanceOf(Error);
    expect(shared.asked).toEqual([]);
  });

  it('that never ends its answer is given up within the time of the run', async () => {
    own.script('own-model', { ...says('{}'), ends: 'stalls' });
    const { failure, gate } = setup([settingsOf()]);

    // 10 s are kept to store the outcome.
    expect(await failure(10_200)).toMatchObject({ code: 'ai.provider_timeout' });
    expect(shared.asked).toEqual([]);
    // Only its own gate has a pause.
    expect(gate.hung.mock.calls).toEqual([[`chat:ws:${WORKSPACE}:v1`]]);
  });

  it('has no pause after a call that was never sent, or that failed at once', async () => {
    const late = setup([settingsOf()]);
    late.beforeSend.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 150)));
    // 10 s are kept, and the last checks take the rest.
    expect(await late.failure(10_100)).toMatchObject({ code: 'ai.provider_timeout' });
    expect(own.asked).toEqual([]);
    own.script('own-model', fails(503));
    const down = setup([settingsOf()]);
    await down.failure();

    expect(late.gate.hung).not.toHaveBeenCalled();
    expect(down.gate.hung).not.toHaveBeenCalled();
  });

  it('closes only its own gate with a 429', async () => {
    own.script('own-model', key429(9));
    const { failure, gate } = setup([settingsOf()]);

    expect((await failure()).error).toMatchObject({ reason: 'cooldown', retryInMs: 9_000 });
    expect(gate.throttled.mock.calls.map(([key]) => key)).toEqual([`chat:ws:${WORKSPACE}:v1`]);
  });

  it('clears a failure once it answers, also one stored since it was asked', async () => {
    const { ask, noteCheck } = setup([settingsOf({ lastCheckError: null })]);
    const from = Date.now();

    await ask();

    expect(noteCheck).toHaveBeenCalledExactlyOnceWith(WORKSPACE, 'v1', expect.any(Date), null);
    // The time it was asked at: a call asked later knows better.
    expect(noteCheck.mock.calls[0]![2].getTime()).toBeGreaterThanOrEqual(from);
  });

  it.each<[string, FakeAnswer | null, string]>([
    ['its answer', null, 'answered'],
    ['a refusal', fails(401), 'ai.provider_unauthorized'],
  ])(
    'gives %s while the state for the owner is still being stored',
    async (_what, answer, end) => {
      if (answer) own.script('own-model', answer);
      const { failure, noteCheck } = setup([settingsOf()]);
      noteCheck.mockReturnValue(new Promise(() => undefined));

      const { error, code } = await failure();

      expect(error === 'answered' ? error : code).toBe(end);
      expect(noteCheck).toHaveBeenCalledOnce();
    },
    3_000,
  );

  it('gives its answer when that state cannot be stored', async () => {
    const { ask, noteCheck } = setup([settingsOf()]);
    noteCheck.mockRejectedValue(new Error('no database'));

    expect(await ask()).toMatchObject({ data: { text: 'own' } });
  });

  it('shows its key in no log, error or printed object', async () => {
    own.script('own-model', fails(401, `bad key ${KEY}`));
    const { failure, providers } = setup([settingsOf()]);
    const chat = vi.spyOn(AiProvider.prototype, 'chat');

    const { error } = await failure();

    const provider = await providers.find(WORKSPACE);
    const seen = [logged, providers, provider, chat.mock.contexts, (error as Error).stack];
    expect(chat.mock.contexts).toHaveLength(1);
    expect(inspect(seen, { depth: 10, showHidden: true })).not.toContain(KEY);
    expect(JSON.stringify(logged)).not.toContain(PROMPT);
  });
});

describe('the day a call is counted in', () => {
  const budgetOf = (own: { dailyTokenBudget: number | null } | null) => own?.dailyTokenBudget;

  it('is that of the provider that answers, before it is asked', async () => {
    const { ask, countIn, gate } = setup([settingsOf({ dailyTokenBudget: 5 }), null]);

    expect(await ask()).toMatchObject({ data: { text: 'shared' } });

    expect(countIn.mock.calls.map(([own]) => budgetOf(own))).toEqual([5, undefined]);
    expect(countIn.mock.invocationCallOrder[1]).toBeLessThan(
      gate.acquire.mock.invocationCallOrder[1]!,
    );
  });

  it('sends nothing to anybody when it is full', async () => {
    const { failure, countIn, gate } = setup([null], { models: ['one', 'two'] });
    countIn.mockRejectedValue(new AiDayFullError('ai.daily_requests_exhausted'));

    expect(await failure()).toMatchObject({
      code: 'ai.daily_requests_exhausted',
      retryable: false,
    });
    expect(gate.acquire).not.toHaveBeenCalled();
    expect([...own.asked, ...shared.asked]).toEqual([]);
  });

  it('is the right one however the settings change', async () => {
    let seed = 950;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    let answered = 0;
    for (let round = 0; round < 60; round += 1) {
      const reads = Array.from({ length: 8 }, () =>
        random(3) === 0
          ? null
          : settingsOf({ version: `v${String(random(2))}`, enabled: random(3) > 0 }),
      );
      const { ask, countIn } = setup(reads, { models: random(2) === 0 ? [] : ['one'] });
      const [ownBefore, sharedBefore] = [own.asked.length, shared.asked.length];
      await ask().catch(() => undefined);
      const [toOwn, toShared] = [own.asked.length - ownBefore, shared.asked.length - sharedBefore];

      expect(toOwn + toShared).toBeLessThanOrEqual(1);
      if (toOwn + toShared === 0) continue;
      answered += 1;
      expect(countIn.mock.lastCall![0] === null).toBe(toShared === 1);
    }
    expect(answered).toBeGreaterThan(20);
  });
});

describe('a change of the settings while a call is prepared', () => {
  it.each([
    ['switched on', [null, settingsOf], 'own'],
    ['switched off', [settingsOf, { enabled: false }], 'shared'],
    ['removed', [settingsOf, null], 'shared'],
  ] as const)('%s: the one stored at the last look answers', async (_what, [before, after], by) => {
    const of = (value: typeof before | typeof after) =>
      value === null ? null : settingsOf(typeof value === 'function' ? {} : value);
    const { ask, beforeSend } = setup([of(before), of(after)], { models: ['one'] });

    expect(await ask()).toMatchObject({ data: { text: by } });

    expect((by === 'own' ? shared : own).bodies).toEqual([]);
    // The access is checked again for the second try.
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });

  it('between two models of the shared chain goes to the own provider', async () => {
    shared.script('one', fails(503));
    const { ask } = setup([null, null, settingsOf()], { models: ['one', 'two'] });

    expect(await ask()).toMatchObject({ data: { text: 'own' } });
    expect(shared.asked).toEqual(['one']);
  });

  it('saved anew: the call goes with the new settings', async () => {
    const next = settingsOf({ version: 'v2', chatModel: 'next-model' });
    const { ask } = setup([settingsOf(), next]);

    expect(await ask()).toMatchObject({ model: 'next-model' });
    expect(own.asked).toEqual(['next-model']);
  });

  it('that never ends fails for a retry, with nothing sent', async () => {
    const reads = Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? null : settingsOf()));
    const { failure } = setup(reads);
    // Each look finds the other state.
    expect(await failure()).toMatchObject({ code: 'ai.generation_failed', retryable: true });
    expect([...own.asked, ...shared.asked]).toEqual([]);
  });

  it.each([
    ['AI as a whole', 'ai.enabled', AiDisabledError],
    ['own providers', 'ai.byok_enabled', AiOwnProviderError],
  ] as const)('%s switched off meanwhile: nothing is sent', async (_what, key, kind) => {
    const { failure, beforeSend, switches } = setup([settingsOf()]);
    beforeSend.mockImplementation(() => {
      switches[key] = false;
      return Promise.resolve();
    });

    expect((await failure()).error).toBeInstanceOf(kind);
    expect([...own.asked, ...shared.asked]).toEqual([]);
  });
});

describe('the one way to a chat model', () => {
  const root = join(import.meta.dirname, '../..');
  const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => /(?<!\.(spec|testing))\.ts$/.test(path) && !path.startsWith('generated'))
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }));
  const filesWith = (pattern: RegExp) =>
    sources
      .filter(({ text }) => pattern.test(text))
      .map(({ path }) => path.replace('modules/ai/', ''));

  it('is AiModelChain: nothing else gets the client of the provider', () => {
    expect(filesWith(/import (?!type)[^;]*\bAiProvider\b[^;]*ai-provider\.js/).sort()).toEqual([
      'ai-model-chain.ts',
      'ai-own-provider.ts',
      'ai.module.ts',
      // `ai attacks` (UL-416): invented texts of no workspace, before one named model.
      'cli/ai-attacks/ai-attacks.ts',
    ]);
    expect(filesWith(/new OpenAI\(/).sort()).toEqual(['ai-embedder.ts', 'ai-provider.ts']);
    expect(filesWith(/chat\.completions|\/chat\/completions/)).toEqual(['ai-provider.ts']);
  });
});
