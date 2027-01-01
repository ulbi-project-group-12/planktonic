// What the service decides around the database (UL-407); the rest is tested on a real one in
// standup-summary.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AiTokenBudgetStub } from '../ai/ai-token-budget.testing.js';
import { StandupSummaryService } from './standup-summary.service.js';

const MESSAGES = [
  '019a8f00-0000-7000-8000-000000000001',
  '019a8f00-0000-7000-8000-000000000002',
] as const;

function setup() {
  /** What `access.can` says, by permission; a list is used up from its start. */
  const rights: Record<string, boolean | boolean[]> = {};
  const can = vi.fn((_user: unknown, permission: string) => {
    const right = rights[permission] ?? true;
    return Promise.resolve(Array.isArray(right) ? right.shift()! : right);
  });
  const row = {
    ...{ runId: 'run', runToken: 'token', status: 'READY', errorCode: null },
    ...{ requestedAt: new Date(), generatedAt: new Date() },
    sections: { progress: [{ text: 'Done', sources: [1] }], blockers: [], helpNeeded: [] },
    sources: [
      { messageId: MESSAGES[0], messageVersion: 1, n: 1 },
      // It did not fit into the prompt.
      { messageId: MESSAGES[1], messageVersion: 1, n: null },
    ],
  };
  const facts = {
    channel: { projectId: 'project', archivedAt: null },
    projectRole: 'MEMBER',
  } as unknown as MessageSendFacts;
  const repository = {
    find: vi.fn(() => Promise.resolve(row)),
    answerVersions: vi.fn(() => Promise.resolve(new Map(MESSAGES.map((id) => [id, 1])))),
    endOverdue: () => Promise.resolve([]),
    findOwnProvider: () => Promise.resolve(null),
    start: vi.fn((_input: unknown, _read: unknown, judge: (f: MessageSendFacts) => string | null) =>
      Promise.resolve({ status: judge(facts) ?? 'started' }),
    ),
  };
  const load = vi.fn(() => Promise.resolve(() => []));
  const canSendMessageFacts = vi.fn(() => true);
  const add = vi.fn(() => Promise.resolve());
  const service = new StandupSummaryService(
    {
      requireReadableProject: () =>
        Promise.resolve({
          user: { id: 'ada' },
          scope: { workspaceId: 'workspace', projectId: 'project' },
        }),
    } as never,
    {
      findRun: () =>
        Promise.resolve({
          ...{ id: 'run', localDate: '2026-12-10' },
          threadRoot: { channelId: 'channel', channel: { archivedAt: null } },
        }),
    } as never,
    repository as never,
    {} as never,
    { can, canReadChannelFacts: () => true, canSendMessageFacts } as never,
    { load } as never,
    settingsStub({ 'ai.enabled': true }),
    {
      consumeAttempt: () => Promise.resolve({ allowed: true, receipt: {} }),
      release: () => Promise.resolve(),
    } as never,
    { peek: () => Promise.resolve({ allowed: true }) } as never,
    new AiTokenBudgetStub(),
    { publishToPeople: () => Promise.resolve() } as never,
    { add } as never,
  );
  const get = () => service.getSummary('team', 'WEB', '2026-12-10', 'ada');
  const press = () => service.generate('team', 'WEB', '2026-12-10', 'ada');
  return { rights, repository, load, canSendMessageFacts, add, get, press };
}

const NONE = { status: 'NONE', sections: null, coverage: null, canGenerate: false };

describe('StandupSummaryService (UL-407)', () => {
  it('says how many answers of the day are in the summary', async () => {
    await expect(setup().get()).resolves.toMatchObject({
      status: 'READY',
      coverage: { answers: 2, covered: 1 },
    });
  });

  it('looks nothing up for a reader without the channel', async () => {
    const t = setup();
    t.rights['channel.read'] = false;
    await expect(t.get()).resolves.toMatchObject(NONE);
    expect(t.repository.find).not.toHaveBeenCalled();
    expect(t.repository.answerVersions).not.toHaveBeenCalled();
    expect(t.load).not.toHaveBeenCalled();
  });

  it('shows nothing once the channel was closed while the summary was read', async () => {
    const t = setup();
    t.rights['channel.read'] = [true, false];
    await expect(t.get()).resolves.toMatchObject(NONE);
    expect(t.repository.find).toHaveBeenCalled();
  });

  it('refuses a start of a reader who may not write, also when that changed meanwhile', async () => {
    const refusal = { status: 403, response: { code: 'access.forbidden' } };
    const before = setup();
    before.rights['channel.message.send'] = false;
    await expect(before.press()).rejects.toMatchObject(refusal);
    expect(before.repository.start).not.toHaveBeenCalled();

    const meanwhile = setup();
    meanwhile.canSendMessageFacts.mockReturnValue(false);
    await expect(meanwhile.press()).rejects.toMatchObject(refusal);
    expect(meanwhile.repository.start).toHaveBeenCalledTimes(1);
    expect(meanwhile.add).not.toHaveBeenCalled();
  });
});
