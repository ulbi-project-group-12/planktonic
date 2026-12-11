import type { BoardColumn, TaskStatus } from '@app/contracts';

/**
 * The names the api seeds for the four base columns of every project. They are data in English,
 * so a base column is shown under its category's translated name; a column a team named itself
 * (UL-306) is shown exactly as named.
 */
const SEEDED_NAMES: Record<TaskStatus, string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  REVIEW: 'Review',
  DONE: 'Done',
};

export const statusTranslationKey: Record<TaskStatus, 'todo' | 'inProgress' | 'review' | 'done'> = {
  TODO: 'todo',
  IN_PROGRESS: 'inProgress',
  REVIEW: 'review',
  DONE: 'done',
};

/**
 * What the reader sees for a column: `translate` turns a status translation key (`todo`, ...)
 * into text in the interface language.
 */
export function columnLabel(
  column: BoardColumn,
  translate: (key: (typeof statusTranslationKey)[TaskStatus]) => string,
): string {
  return column.name === SEEDED_NAMES[column.category]
    ? translate(statusTranslationKey[column.category])
    : column.name;
}
