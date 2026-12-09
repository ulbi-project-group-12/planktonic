export interface TaskPatchData {
  title?: string;
  description?: string;
}

export interface TaskPatchField {
  key: 'title' | 'description';
  eventKind: 'TITLE' | 'DESCRIPTION';
  current(task: { title: string; description: string }): string;
  write(value: string): TaskPatchData;
}

export const TASK_PATCH_FIELDS: readonly TaskPatchField[] = [
  {
    key: 'title',
    eventKind: 'TITLE',
    current: (task) => task.title,
    write: (title) => ({ title }),
  },
  {
    key: 'description',
    eventKind: 'DESCRIPTION',
    current: (task) => task.description,
    write: (description) => ({ description }),
  },
];
