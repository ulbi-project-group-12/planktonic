import type { TaskResponse } from '@app/contracts';

/** At most this many matches are offered: past that the user should type more. */
export const MAX_TASK_MATCHES = 20;

/**
 * Tasks of the project matching the query by key or title, case-insensitively (UL-287). An
 * exact key comes first, so `WEB-1` does not drown under `WEB-10`…`WEB-19`; otherwise the newest
 * tasks lead, as they are the likeliest subject of a fresh discussion.
 */
export function matchTasks(tasks: readonly TaskResponse[], query: string): TaskResponse[] {
  const needle = query.trim().toLocaleLowerCase();
  const matches = tasks.filter(
    (task) =>
      needle === '' ||
      task.key.toLocaleLowerCase().includes(needle) ||
      task.title.toLocaleLowerCase().includes(needle),
  );
  return matches
    .sort((a, b) => {
      const exactA = a.key.toLocaleLowerCase() === needle ? 1 : 0;
      const exactB = b.key.toLocaleLowerCase() === needle ? 1 : 0;
      return exactB - exactA || b.number - a.number;
    })
    .slice(0, MAX_TASK_MATCHES);
}
