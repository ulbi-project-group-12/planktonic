import type { TaskMention } from '@app/contracts';

/**
 * The linked tasks of a decision. An api of before UL-380 sends none, and the new web may meet it
 * while a deploy is going on.
 */
export function linkedTasksOf(decision: object): TaskMention[] {
  return (decision as { tasks?: TaskMention[] }).tasks ?? [];
}
