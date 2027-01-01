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
  const insertReplyIn = vi.fn(() => ({ status: 'refused' }));
  const tx = {
    standupAnswer: {
      findUnique: vi.fn(() => existing),
      create: write,
      update: write,
      delete: remove,
    },
    message: { update: write, findUniqueOrThrow: vi.fn(() => ({})) },
    $executeRaw: vi.fn(),
    standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
  };
  const add = vi.fn();
  const repository = new StandupAnswersRepository(
    {
      $transaction: (run: (client: unknown) => unknown) => run(tx),
      standupAnswer: tx.standupAnswer,
    } as never,
    { readSendFacts: () => ({}) } as never,
    { insertReplyIn } as never,
    { add } as never,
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
      ...change,
    });
  return { repository, submit, write, remove, insertReplyIn, add, tx };
}

describe('StandupAnswersRepository (UL-373)', () => {
  it.each([
    ['another message at the same version', stored, { messageId: other, version: 1 }],
    ['the same message at another version', stored, { messageId: stored.messageId, version: 2 }],
    ['nothing, while there is an answer', stored, null],
    ['an answer, while there is none', null, { messageId: stored.messageId, version: 1 }],
  ])('writes nothing when the sender saw %s', async (_name, existing, base) => {
    const { submit, write, insertReplyIn } = setup(existing);

    await expect(submit({ base })).resolves.toEqual({ status: 'answer_changed' });
    expect(write).not.toHaveBeenCalled();
    expect(insertReplyIn).not.toHaveBeenCalled();
  });

  it('writes nothing for the stored answer that arrives twice at once', async () => {
    const answers = [{ questionId: '019a8f00-0000-7000-8000-000000000201', text: 'a' }];
    const { submit, write } = setup({ ...stored, runId: other, answers } as never);

    await expect(submit({ body: 'stored', answers })).resolves.toMatchObject({
      status: 'unchanged',
    });
    expect(write).not.toHaveBeenCalled();
  });

  const deleted = { ...stored, message: { ...stored.message, deletedAt: new Date() } };

  it('reads a row left by a deleted message as no answer', async () => {
    await expect(setup(deleted).repository.findAnswer('run', userId)).resolves.toBeNull();
  });

  const saved = {
    ...stored,
    runId: '019a8f00-0000-7000-8000-000000000603',
    message: { ...stored.message, version: 2 },
  };
  const event = ['ai.index.standup_answer', { messageId: stored.messageId }];

  it('takes the old text out of the AI index and writes its event when an answer is sent again', async () => {
    const { submit, write, add, tx } = setup(stored);
    write.mockReturnValueOnce({ id: stored.messageId, version: 2 }).mockReturnValueOnce(saved);

    await expect(
      submit({ base: { messageId: stored.messageId, version: 1 } }),
    ).resolves.toMatchObject({ status: 'edited' });

    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe(stored.messageId);
    expect(add.mock.calls).toEqual([[tx, ...event]]);
  });

  it('writes the event of a first answer in its transaction', async () => {
    const { submit, write, insertReplyIn, add, tx } = setup(null);
    insertReplyIn.mockReturnValue({
      status: 'created',
      row: { id: stored.messageId, version: 1 },
    } as never);
    write.mockReturnValue(saved);

    await expect(submit()).resolves.toMatchObject({ status: 'posted' });

    expect(add.mock.calls).toEqual([[tx, ...event]]);
  });

  it('writes no event for an answer that is stored already', async () => {
    const answers = [{ questionId: '019a8f00-0000-7000-8000-000000000201', text: 'a' }];
    const { submit, add } = setup({ ...stored, runId: other, answers } as never);

    await submit({ body: 'stored', answers });

    expect(add).not.toHaveBeenCalled();
  });

  it('replaces a row left by a deleted message', async () => {
    const { submit, write, remove, insertReplyIn } = setup(deleted);

    await submit();

    expect(remove).toHaveBeenCalledOnce();
    expect(insertReplyIn).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });
});
