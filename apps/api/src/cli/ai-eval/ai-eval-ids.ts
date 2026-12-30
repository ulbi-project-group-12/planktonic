// Fixed ids of the eval workspace (UL-400): a second seed addresses the same rows.

export const EVAL_SLUG = 'ai-eval';

/** A: everything. B: no private channel. C: the first project only. D: everything, never asks. */
export const EVAL_USERS = { A: 'Анна', B: 'Борис', C: 'Вика', D: 'Дима' } as const;
export type EvalUser = keyof typeof EVAL_USERS;

const KINDS = {
  workspace: 1,
  user: 2,
  project: 3,
  channel: 4,
  message: 5,
  column: 6,
  task: 7,
  decision: 8,
  standup: 9,
} as const;

export function evalId(kind: keyof typeof KINDS, n = 0): string {
  return `e7a10400-0000-7000-8000-${KINDS[kind].toString(16).padStart(2, '0')}${n.toString(16).padStart(10, '0')}`;
}

export const EVAL_WORKSPACE_ID = evalId('workspace');
export const evalUserId = (user: EvalUser): string =>
  evalId('user', Object.keys(EVAL_USERS).indexOf(user) + 1);

/** The run writes requests and spends the provider's limits, so production refuses it. */
export const aiEvalRefused = (nodeEnv: string | undefined): boolean => nodeEnv === 'production';
