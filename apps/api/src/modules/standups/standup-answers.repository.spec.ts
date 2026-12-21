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
  message: { version: 1, body: 'stored' },
};
const other = '019a8f00-0000-7000-8000-000000000602';

describe('StandupAnswersRepository.submit: the answer the sender has seen (UL-373)', () => {
  it.each([
    ['another message at the same version', stored, { messageId: other, version: 1 }],
    ['the same message at another version', stored, { messageId: stored.messageId, version: 2 }],
    ['nothing, while there is an answer', stored, null],
    ['an answer, while there is none', null, { messageId: stored.messageId, version: 1 }],
  ])('writes nothing when the sender saw %s', async (_name, existing, base) => {
    const write = vi.fn();
    const tx = {
      standupAnswer: { findUnique: vi.fn(() => existing), create: write, update: write },
      message: { update: write },
    };
    const repository = new StandupAnswersRepository(
      { $transaction: (run: (client: unknown) => unknown) => run(tx) } as never,
      { readSendFacts: () => ({}) } as never,
      { insertReplyIn: write } as never,
    );
    const input: SubmitAnswerInput = {
      runId: 'run',
      channelId: 'channel',
      rootId: 'root',
      userId,
      answers: [],
      body: 'new',
      base,
      judge: () => null,
    };

    await expect(repository.submit(input)).resolves.toEqual({ status: 'answer_changed' });
    expect(write).not.toHaveBeenCalled();
  });
});
