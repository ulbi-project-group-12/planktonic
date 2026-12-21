import { describe, expect, it } from 'vitest';
import { standupAnswerBody } from './standup-answer-body.js';

const questions = [
  { id: 'a', text: 'What did you do?' },
  { id: 'b', text: 'What is next?' },
  { id: 'c', text: 'What is *blocking*\nyou?' },
];

describe('standupAnswerBody (UL-373)', () => {
  it('lists the answered questions in the order asked and leaves the others out', () => {
    const body = standupAnswerBody(questions, [
      { questionId: 'c', text: 'Nothing' },
      { questionId: 'a', text: 'Closed WEB-123\nhttps://github.com/o/r/pull/1' },
    ]);

    expect(body).toBe(
      '**What did you do?**\n\nClosed WEB-123\nhttps://github.com/o/r/pull/1\n\n' +
        '**What is \\*blocking\\* you?**\n\nNothing',
    );
  });

  it.each([
    ['```\ncode', '```\ncode\n```'],
    ['~~~~ts\ncode\n~~~', '~~~~ts\ncode\n~~~\n~~~~'],
    ['```\ncode\n```', '```\ncode\n```'],
    ['``` inline ``` text', '``` inline ``` text'],
  ])('keeps a code fence inside its own answer: %j', (text, shown) => {
    const body = standupAnswerBody(questions, [
      { questionId: 'a', text },
      { questionId: 'b', text: 'WEB-1' },
    ]);

    expect(body).toBe(`**What did you do?**\n\n${shown}\n\n**What is next?**\n\nWEB-1`);
  });

  it.each([
    ['-', '\\-'],
    ['---', '\\-\\-\\-'],
    ['=', '\\='],
    ['- - -', '\\- \\- \\-'],
    ['- done', '- done'],
    ['2. next', '2. next'],
  ])('shows %j as an answer, never as part of the question', (text, shown) => {
    const body = standupAnswerBody(questions, [{ questionId: 'a', text }]);

    expect(body).toBe(`**What did you do?**\n\n${shown}`);
  });
});
