/** Demo data and column builders for Table stories.
    Lives outside *.stories so Storybook does not treat the exports as stories. */
import { Copy, Pencil, Trash2 } from 'lucide-react';
import { Avatar } from '@/shared/ui/avatar';
import { Chip } from '@/shared/ui/chip';
import type { TableAction, TableColumn } from './table';

export type TaskStatus = 'In progress' | 'In review' | 'To do' | 'Done';
export type TaskPriority = 'High' | 'Medium' | 'Low';

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string;
  /** ISO date — the sort value; the cell shows "Nov 14". */
  due: string | null;
  updated: string;
}

export const TASKS: Task[] = [
  {
    id: 'PL-42',
    title: 'Double useEffect call in the kanban',
    status: 'In progress',
    priority: 'High',
    assignee: 'Maria S.',
    due: '2026-11-14',
    updated: '2 h ago',
  },
  {
    id: 'PL-38',
    title: 'GitHub webhook: signature check',
    status: 'In review',
    priority: 'High',
    assignee: 'Daniel L.',
    due: '2026-11-13',
    updated: '5 h ago',
  },
  {
    id: 'PL-45',
    title: 'Empty kanban screen',
    status: 'To do',
    priority: 'Medium',
    assignee: 'Alex K.',
    due: '2026-11-17',
    updated: 'yesterday',
  },
  {
    id: 'PL-31',
    title: 'Typing indicator in a thread',
    status: 'In progress',
    priority: 'Low',
    assignee: 'Alex K.',
    due: '2026-11-15',
    updated: 'yesterday',
  },
  {
    id: 'PL-27',
    title: 'Setting up GitHub → status rules',
    status: 'Done',
    priority: 'Medium',
    assignee: 'Maria S.',
    due: '2026-11-10',
    updated: '2 days ago',
  },
  {
    id: 'PL-58',
    title: 'Skeleton for the message feed',
    status: 'In progress',
    priority: 'Medium',
    assignee: 'Alex K.',
    due: '2026-11-18',
    updated: '3 days ago',
  },
  {
    id: 'PL-52',
    title: 'Auto-status rules for GitHub',
    status: 'To do',
    priority: 'Low',
    assignee: 'Daniel L.',
    due: null,
    updated: '3 days ago',
  },
  {
    id: 'PL-18',
    title: 'Notification delivery diagnostics',
    status: 'Done',
    priority: 'Low',
    assignee: 'Alex K.',
    due: '2026-11-07',
    updated: 'a week ago',
  },
  {
    id: 'PL-61',
    title: 'Move the chat to WebSocket',
    status: 'In progress',
    priority: 'High',
    assignee: 'Daniel L.',
    due: '2026-11-20',
    updated: '3 h ago',
  },
  {
    id: 'PL-60',
    title: 'Tooltip on the header avatar',
    status: 'To do',
    priority: 'Low',
    assignee: 'Maria S.',
    due: '2026-11-24',
    updated: '4 h ago',
  },
  {
    id: 'PL-59',
    title: 'Offline indicator in the channel list',
    status: 'In review',
    priority: 'Medium',
    assignee: 'Alex K.',
    due: '2026-11-19',
    updated: '6 h ago',
  },
  {
    id: 'PL-56',
    title: 'Pagination in message search',
    status: 'In progress',
    priority: 'Medium',
    assignee: 'Maria S.',
    due: '2026-11-21',
    updated: 'yesterday',
  },
  {
    id: 'PL-55',
    title: 'Export channel history to Markdown',
    status: 'To do',
    priority: 'Low',
    assignee: 'Daniel L.',
    due: null,
    updated: '2 days ago',
  },
  {
    id: 'PL-53',
    title: 'Mention highlighting in the feed',
    status: 'In review',
    priority: 'Medium',
    assignee: 'Maria S.',
    due: '2026-11-18',
    updated: '2 days ago',
  },
  {
    id: 'PL-49',
    title: 'Reaction event deduplication',
    status: 'Done',
    priority: 'High',
    assignee: 'Alex K.',
    due: '2026-11-12',
    updated: '4 days ago',
  },
];

const statusChip: Record<
  TaskStatus,
  { palette?: 'info' | 'warning' | 'success'; neutral?: boolean }
> = {
  'In progress': { palette: 'info' },
  'In review': { palette: 'warning' },
  'To do': { neutral: true },
  Done: { palette: 'success' },
};

const priorityClass: Record<TaskPriority, string> = {
  High: 'text-danger',
  Medium: 'text-warning-hover dark:text-warning',
  Low: 'text-fg-secondary',
};

function formatDue(task: Task): string {
  if (!task.due) return '—';
  return new Date(task.due).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

export function buildColumns(): TableColumn<Task>[] {
  return [
    {
      id: 'id',
      header: 'ID',
      accessor: (task) => Number(task.id.replace('PL-', '')),
      sortable: true,
      sortType: 'number',
      width: 90,
    },
    { id: 'title', header: 'Task', accessor: (task) => task.title, sortable: true },
    {
      id: 'status',
      header: 'Status',
      cell: (task) => {
        const chip = statusChip[task.status];
        return chip.neutral ? (
          <Chip fill="neutral">{task.status}</Chip>
        ) : (
          <Chip palette={chip.palette} fill="subtle">
            {task.status}
          </Chip>
        );
      },
    },
    {
      id: 'priority',
      header: 'Priority',
      cell: (task) => <span className={priorityClass[task.priority]}>{task.priority}</span>,
    },
    {
      id: 'assignee',
      header: 'Assignee',
      cell: (task) => (
        <span className="flex items-center gap-2">
          <Avatar name={task.assignee} size="s" />
          {task.assignee}
        </span>
      ),
    },
    {
      id: 'due',
      header: 'Due date',
      accessor: (task) => task.due,
      cell: (task) => formatDue(task),
      sortable: true,
      sortType: 'date',
      width: 110,
    },
    {
      id: 'updated',
      header: 'Updated',
      accessor: (task) => task.updated,
      sortable: true,
      width: 140,
    },
  ];
}

export const rowActions: TableAction<Task>[] = [
  { label: 'Edit', icon: Pencil, onSelect: () => undefined },
  { label: 'Copy link', icon: Copy, onSelect: () => undefined },
  { label: 'Delete', icon: Trash2, danger: true, onSelect: () => undefined },
];
