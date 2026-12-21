import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService, type MessageSendFacts } from '../../core/access/access.service.js';
import { standupAnswerBody } from './standup-answer-body.js';
import type {
  StandupAnswerRow,
  StandupAnswersRepository,
  SubmitAnswerInput,
} from './standup-answers.repository.js';
import { StandupAnswersService } from './standup-answers.service.js';

// The real builder, watched: it parses, so a refused send must not reach it.
vi.mock('./standup-answer-body.js', { spy: true });

const projectId = 'project';
const question = '019a8f00-0000-7000-8000-000000000201';

const facts: MessageSendFacts = {
  channel: {
    id: 'channel',
    type: 'PUBLIC',
    workspaceId: 'workspace',
    projectId,
    archivedAt: null,
  },
  workspaceRole: 'MEMBER',
  projectRole: 'MEMBER',
  channelRole: null,
};

/** The service with every check before the transaction passing. */
function setup() {
  const access = new AccessService({} as never);
  vi.spyOn(access, 'can').mockResolvedValue(true);
  const limits = { enforce: vi.fn() };
  const threads = { announceReply: vi.fn() };
  const realtime = { publishToChannel: vi.fn() };
  const submit = vi.fn<StandupAnswersRepository['submit']>();
  const findAnswer = vi.fn<StandupAnswersRepository['findAnswer']>().mockResolvedValue(null);
  const service = new StandupAnswersService(
    {
      requireReadableProject: () => ({ user: { id: 'user' }, scope: { projectId } }),
    } as never,
    {
      findRun: () => ({
        id: 'run',
        questions: [{ id: question, text: 'Done?' }],
        threadRootId: 'root',
        threadRoot: { channelId: 'channel', channel: { archivedAt: null } },
      }),
    } as never,
    { submit, findAnswer } as never,
    threads as never,
    access,
    realtime as never,
    limits as never,
  );
  const send = () =>
    service.submit(
      'team',
      'WEB',
      '2026-12-10',
      { answers: [{ questionId: question, text: 'yes' }], base: null },
      'user',
    );
  return { send, submit, findAnswer, limits, threads, realtime };
}

describe('StandupAnswersService (UL-373)', () => {
  it.each([
    ['left the workspace', { workspaceRole: null }, 404, 'project.not_found'],
    ['left the project', { projectRole: null }, 404, 'project.not_found'],
    [
      'left the project, still an admin of the workspace',
      { projectRole: null, workspaceRole: 'ADMIN' },
      403,
      'standup.answer_forbidden',
    ],
    [
      'the channel was archived',
      { channel: { ...facts.channel, archivedAt: new Date() } },
      409,
      'standup.answer_unavailable',
    ],
    [
      'the channel turned private',
      { channel: { ...facts.channel, type: 'PRIVATE' } },
      409,
      'standup.answer_unavailable',
    ],
  ] as const)(
    'refuses on the facts read under the locks: %s',
    async (_name, change, status, code) => {
      const { send, submit, threads, realtime } = setup();
      submit.mockImplementation((input: SubmitAnswerInput) => {
        const refusal = input.judge({ ...facts, ...change });
        expect(refusal).not.toBeNull();
        return Promise.resolve({ status: refusal! });
      });

      await expect(send()).rejects.toMatchObject({ status, response: { code } });
      expect(threads.announceReply).not.toHaveBeenCalled();
      expect(realtime.publishToChannel).not.toHaveBeenCalled();
    },
  );

  beforeEach(() => {
    vi.mocked(standupAnswerBody).mockClear();
  });

  const row = (over: Partial<StandupAnswerRow> = {}): StandupAnswerRow => ({
    runId: '019a8f00-0000-7000-8000-000000000310',
    messageId: '019a8f00-0000-7000-8000-000000000601',
    answers: [{ questionId: question, text: 'yes' }],
    messageVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    message: { version: 1, body: 'stored', deletedAt: null },
    ...over,
  });

  it('counts the send before the body is built and the transaction opened', async () => {
    const { send, submit, limits } = setup();
    submit.mockResolvedValue({ status: 'unavailable' });

    await expect(send()).rejects.toThrow();

    expect(limits.enforce).toHaveBeenCalledExactlyOnceWith('message.send', 'user');
    const counted = limits.enforce.mock.invocationCallOrder[0]!;
    expect(counted).toBeLessThan(vi.mocked(standupAnswerBody).mock.invocationCallOrder[0]!);
    expect(counted).toBeLessThan(submit.mock.invocationCallOrder[0]!);
  });

  it('neither parses nor opens a transaction for a send over the limit', async () => {
    const { send, submit, limits } = setup();
    limits.enforce.mockRejectedValue(new Error('limited'));

    await expect(send()).rejects.toThrow('limited');

    expect(standupAnswerBody).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('returns the stored answer sent again, even with the limit used up', async () => {
    const { send, submit, findAnswer, limits } = setup();
    findAnswer.mockResolvedValue(row());
    limits.enforce.mockRejectedValue(new Error('limited'));

    await expect(send()).resolves.toMatchObject({ version: 1, editedInThread: false });

    expect(limits.enforce).not.toHaveBeenCalled();
    expect(standupAnswerBody).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['other words', row({ answers: [{ questionId: question, text: 'no' }] })],
    [
      'a message edited in the thread',
      row({ message: { version: 2, body: 'x', deletedAt: null } }),
    ],
  ])('goes on to write over %s', async (_name, stored) => {
    const { send, submit, findAnswer, limits } = setup();
    findAnswer.mockResolvedValue(stored);
    submit.mockResolvedValue({ status: 'unavailable' });

    await expect(send()).rejects.toThrow();

    expect(limits.enforce).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });
});
