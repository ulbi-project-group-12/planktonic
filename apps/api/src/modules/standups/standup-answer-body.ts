/** A line that opens or closes a fenced code block (CommonMark: up to three spaces before it). */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Closes a fence the answer left open: otherwise the questions and answers after it would all be
 * shown as code.
 */
function closeFence(text: string): string {
  let open: string | undefined;
  for (const line of text.split('\n')) {
    const match = FENCE.exec(line);
    if (!match) continue;
    const [, fence = '', rest = ''] = match;
    if (open === undefined) {
      // Backticks after a backtick fence make it inline code, not a fence.
      if (!(fence.startsWith('`') && rest.includes('`'))) open = fence;
    } else if (fence.startsWith(open) && rest.trim() === '') {
      open = undefined;
    }
  }
  return open === undefined ? text : `${text}\n${open}`;
}

/** A question is the team's plain text: on one line, its Markdown characters taken literally. */
function plainLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_~[\]<]/g, '\\$&');
}

/**
 * The Markdown of an answer's message: each answered question in bold with its answer under it,
 * in the order of the run's questions; a question without an answer is left out. Task keys and
 * links in the answers stay as written, so they render as in any message.
 */
export function standupAnswerBody(
  questions: readonly { id: string; text: string }[],
  answers: readonly { questionId: string; text: string }[],
): string {
  const texts = new Map(answers.map((answer) => [answer.questionId, answer.text]));
  return questions
    .flatMap((question) => {
      const text = texts.get(question.id);
      return text === undefined ? [] : [`**${plainLine(question.text)}**\n${closeFence(text)}`];
    })
    .join('\n\n');
}
