import { describe, expect, it, vi } from 'vitest';
import { StandupAnswersRepository, type SubmitAnswerInput } from './standup-answers.repository.js';

const userId = 'user';
const stored = {
  runId: 'run',
  messageId: '019a8f00-0000-7000-8000-000000000601',
  answers: [],
  messageVersion: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  message: { version: 1, body: 'stored', deletedAt: null as Date | null },
};
const other = '019a8f00-0000-7000-8000-000000000602';

function setup(existing: typeof stored | null) {
  const write = vi.fn();
  const remove = vi.fn();
  const beforeWrite = vi.fn(() => Promise.resolve());
  const insertReplyIn = vi.fn(() => ({ status: 'refused' }));
  const tx = {
    standupAnswer: {
      findUnique: vi.fn(() => existing),
      create: write,
      update: write,
      delete: remove,
    },
    message: { update: write, findUniqueOrThrow: vi.fn(() => ({})) },
  };
  const repository = new StandupAnswersRepository(
    {
      $transaction: (run: (client: unknown) => unknown) => run(tx),
      standupAnswer: tx.standupAnswer,
    } as never,
    { readSendFacts: () => ({}) } as never,
    { insertReplyIn } as never,
  );
  const submit = (change: Partial<SubmitAnswerInput> = {}) =>
    repository.submit({
      runId: 'run',
      channelId: 'channel',
      rootId: 'root',
      userId,
      answers: [],
      body: 'new',
      base: null,
      judge: () => null,
      beforeWrite,
      ...change,
    });
  return { repository, submit, write, remove, beforeWrite, insertReplyIn };
}

describe('StandupAnswersRepository (UL-373)', () => {
  it.each([
    ['another message at the same version', stored, { messageId: other, version: 1 }],
    ['the same message at another version', stored, { messageId: stored.messageId, version: 2 }],
    ['nothing, while there is an answer', stored, null],
    ['an answer, while there is none', null, { messageId: stored.messageId, version: 1 }],
  ])('writes and counts nothing when the sender saw %s', async (_name, existing, base) => {
    const { submit, write, beforeWrite, insertReplyIn } = setup(existing);

    await expect(submit({ base })).resolves.toEqual({ status: 'answer_changed' });
    expect(write).not.toHaveBeenCalled();
    expect(insertReplyIn).not.toHaveBeenCalled();
    expect(beforeWrite).not.toHaveBeenCalled();
  });

  it('counts nothing for the stored answer sent again', async () => {
    const answers = [{ questionId: '019a8f00-0000-7000-8000-000000000201', text: 'a' }];
    const { submit, beforeWrite } = setup({ ...stored, runId: other, answers } as never);

    await expect(submit({ body: 'stored', answers })).resolves.toMatchObject({
      status: 'unchanged',
    });
    expect(beforeWrite).not.toHaveBeenCalled();
  });

  it('writes nothing when the send limit refuses', async () => {
    const { submit, write, insertReplyIn } = setup(null);

    await expect(
      submit({ beforeWrite: () => Promise.reject(new Error('limited')) }),
    ).rejects.toThrow('limited');
    expect(write).not.toHaveBeenCalled();
    expect(insertReplyIn).not.toHaveBeenCalled();
  });

  const deleted = { ...stored, message: { ...stored.message, deletedAt: new Date() } };

  it('reads a row left by a deleted message as no answer', async () => {
    await expect(setup(deleted).repository.findAnswer('run', userId)).resolves.toBeNull();
  });

  it('replaces a row left by a deleted message', async () => {
    const { submit, write, remove, insertReplyIn } = setup(deleted);

    await submit();

    expect(remove).toHaveBeenCalledOnce();
    expect(insertReplyIn).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });
});
