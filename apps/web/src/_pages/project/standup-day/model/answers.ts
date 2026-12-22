import { STANDUP_ANSWER_MAX_LENGTH } from '@app/contracts';

type Texts = Readonly<Record<string, string>>;

/** Field values of a saved answer. */
export function textsOf(answers: readonly { questionId: string; text: string }[]): Texts {
  return Object.fromEntries(answers.map((answer) => [answer.questionId, answer.text]));
}

/** What the request carries: the filled fields, trimmed, in the order of the questions. */
export function filledAnswers(questions: readonly { id: string }[], texts: Texts) {
  return questions.flatMap(({ id }) => {
    const text = (texts[id] ?? '').trim();
    return text === '' ? [] : [{ questionId: id, text }];
  });
}

/** Whether two sets of fields would send the same answer. */
export function sameAnswer(questions: readonly { id: string }[], a: Texts, b: Texts): boolean {
  return (
    JSON.stringify(filledAnswers(questions, a)) === JSON.stringify(filledAnswers(questions, b))
  );
}

/** The questions whose field holds text of its own, not what the saved answer said or says. */
export function unsentIds(
  questions: readonly { id: string }[],
  texts: Texts,
  ...saved: readonly Texts[]
): string[] {
  return filledAnswers(questions, texts)
    .filter(({ questionId, text }) => saved.every((one) => (one[questionId] ?? '').trim() !== text))
    .map((answer) => answer.questionId);
}

/** Ids of the fields longer than one answer may be. */
export function tooLong(questions: readonly { id: string }[], texts: Texts): string[] {
  return filledAnswers(questions, texts)
    .filter((answer) => answer.text.length > STANDUP_ANSWER_MAX_LENGTH)
    .map((answer) => answer.questionId);
}
