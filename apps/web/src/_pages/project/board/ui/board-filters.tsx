'use client';

import { useId } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { TaskPrioritySchema } from '@app/contracts';
import { priorityTranslationKey } from '@/entities/task';
import { useTaskListAssignees } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Button, Select, type SelectOption } from '@/shared/ui';
import {
  Dropdown,
  DropdownCheckboxItem,
  DropdownContent,
  DropdownTrigger,
} from '@/shared/ui/dropdown';
import {
  type BoardFilters,
  DUE_FILTERS,
  hasBoardFilters,
  inPriorityOrder,
  NO_ASSIGNEE,
  NO_FILTERS,
} from '../model/board-filters';
import type { BoardFiltersChange } from '../model/use-board-filters';

interface BoardFilterPanelProps {
  workspaceSlug: string;
  projectKey: string;
  filters: BoardFilters;
  onChange: (change: BoardFiltersChange) => void;
}

/** The option value of «no filter». */
const ANY = 'any';

// One under another on a phone: half of 320 px cuts the values and the lists. Fixed widths beside
// each other: a longer chosen value must not wrap the row and push the board down.
const controlClass = 'min-w-0 mobile-l:w-48';

/**
 * The filters above the board (UL-302): assignee, priority and due date. It keeps its size
 * whatever is chosen, «Reset» included, so nothing below it moves (UL-836).
 */
export function BoardFilterPanel({
  workspaceSlug,
  projectKey,
  filters,
  onChange,
}: BoardFilterPanelProps) {
  const t = useTranslations('task.board.filters');
  const tPriority = useTranslations('task.priority');
  const assigneeId = useId();
  const priorityId = useId();
  const dueId = useId();
  const members = useTaskListAssignees(workspaceSlug, projectKey);
  const { assignee, priorities, due } = filters;

  const people: SelectOption[] = (members.data ?? []).map(({ id, name }) => ({
    value: id,
    label: name,
  }));
  const assigneeOptions = [
    { value: ANY, label: t('everyone') },
    { value: NO_ASSIGNEE, label: t('noAssignee') },
    ...people,
  ];
  // Somebody the list does not name: the filter stays on and says so, the address is not rewritten.
  if (assignee !== undefined && !assigneeOptions.some(({ value }) => value === assignee)) {
    assigneeOptions.push({
      value: assignee,
      label: members.data ? t('notInProject') : t('unnamed'),
    });
  }

  const [first] = priorities;
  let priorityText = t('anyPriority');
  if (priorities.length > 1) priorityText = t('priorityCount', { count: priorities.length });
  else if (first) priorityText = tPriority(priorityTranslationKey[first]);

  return (
    <div
      role="group"
      aria-label={t('label')}
      className="grid grid-cols-1 gap-2 mobile-l:flex mobile-l:flex-wrap"
    >
      <div className={controlClass}>
        <span id={`${assigneeId}-label`} className="sr-only">
          {t('assignee')}
        </span>
        <Select
          id={assigneeId}
          aria-labelledby={`${assigneeId}-label ${assigneeId}`}
          options={assigneeOptions}
          value={members.isPending ? [] : [assignee ?? ANY]}
          placeholder={t('loading')}
          disabled={members.isPending}
          searchable={people.length > 7}
          onValueChange={([value]) => {
            onChange((latest) => ({ ...latest, assignee: value === ANY ? undefined : value }));
          }}
        />
      </div>
      <Dropdown>
        <DropdownTrigger>
          <button
            id={priorityId}
            type="button"
            aria-label={t('priority', {
              value:
                priorities.map((value) => tPriority(priorityTranslationKey[value])).join(', ') ||
                priorityText,
            })}
            className={cn(
              controlClass,
              'flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-line-input bg-surface px-3 text-caption text-fg-primary outline-none',
              'focus-visible:border-brand-primary focus-visible:ring-3 focus-visible:ring-brand-ring',
            )}
          >
            <span className="flex-1 truncate text-left">{priorityText}</span>
            <ChevronDown aria-hidden className="size-4 shrink-0 text-fg-muted" />
          </button>
        </DropdownTrigger>
        <DropdownContent align="start">
          {TaskPrioritySchema.options.map((priority) => (
            <DropdownCheckboxItem
              key={priority}
              checked={priorities.includes(priority)}
              // The menu stays open for the next one.
              onSelect={(event) => {
                event.preventDefault();
              }}
              onCheckedChange={(checked) => {
                onChange((latest) => {
                  const rest = latest.priorities.filter((other) => other !== priority);
                  return {
                    ...latest,
                    priorities: inPriorityOrder(checked ? [...rest, priority] : rest),
                  };
                });
              }}
            >
              {tPriority(priorityTranslationKey[priority])}
            </DropdownCheckboxItem>
          ))}
        </DropdownContent>
      </Dropdown>
      <div className={controlClass}>
        <span id={`${dueId}-label`} className="sr-only">
          {t('due')}
        </span>
        <Select
          id={dueId}
          aria-labelledby={`${dueId}-label ${dueId}`}
          options={[
            { value: ANY, label: t('anyDue') },
            ...DUE_FILTERS.map((value) => ({ value, label: t(`dueOptions.${value}`) })),
          ]}
          value={[due ?? ANY]}
          onValueChange={([value]) => {
            const chosen = DUE_FILTERS.find((option) => option === value);
            onChange((latest) => ({ ...latest, due: chosen }));
          }}
        />
      </div>
      <Button
        type="button"
        variant="secondary"
        size="m"
        className={cn('h-10 justify-self-start', !hasBoardFilters(filters) && 'invisible')}
        onClick={() => {
          onChange(() => NO_FILTERS);
          // The button is about to hide: the focus goes to the first field, not to <body>.
          document.getElementById(members.isPending ? priorityId : assigneeId)?.focus();
        }}
      >
        {t('reset')}
      </Button>
    </div>
  );
}
