import { describe, expect, it, vi } from 'vitest';
import { AccessService, type MessageSendFacts } from '../../core/access/access.service.js';
import type { StandupAnswersRepository, SubmitAnswerInput } from './standup-answers.repository.js';
import { StandupAnswersService } from './standup-answers.service.js';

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
    { submit } as never,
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
  return { send, submit, limits, threads, realtime };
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

  it('counts a send against the message limit only when the repository is about to write', async () => {
    const { send, submit, limits } = setup();
    submit.mockResolvedValue({ status: 'unavailable' });
    await expect(send()).rejects.toThrow();
    expect(limits.enforce).not.toHaveBeenCalled();

    submit.mockImplementation(async (input: SubmitAnswerInput) => {
      await input.beforeWrite();
      return { status: 'unavailable' };
    });
    await expect(send()).rejects.toThrow();
    expect(limits.enforce).toHaveBeenCalledExactlyOnceWith('message.send', 'user');
  });
});
