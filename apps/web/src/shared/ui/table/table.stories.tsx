import { useCallback, useMemo, useRef, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Button } from '@/shared/ui/button';
import { Checkbox } from '@/shared/ui/checkbox';
import { Chip } from '@/shared/ui/chip';
import { Dropdown, DropdownContent, DropdownTrigger } from '@/shared/ui/dropdown';
import { Pagination } from '@/shared/ui/pagination';
import { Select } from '@/shared/ui/select';
import { Table, TableRow } from './table';
import type { TableSort } from './table';
import { TASKS, buildColumns, rowActions } from './table.demo';
import type { Task, TaskStatus } from './table.demo';

interface FilterChip {
  id: number;
  field: 'status' | 'assignee';
  value: string;
}

const filterFieldOptions = [
  { value: 'status', label: 'Status' },
  { value: 'assignee', label: 'Assignee' },
];

const filterConditionOptions = [{ value: 'is', label: 'is' }];

const statusValues: TaskStatus[] = ['To do', 'In progress', 'In review', 'Done'];

/** Filter builder — demo-only: filtering logic lives outside the Table atom. */
function FilterBuilder({
  portalContainer,
  onApply,
}: {
  portalContainer: HTMLElement | null;
  onApply: (filter: Omit<FilterChip, 'id'>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<'status' | 'assignee'>('status');
  const [values, setValues] = useState<string[]>([]);

  return (
    <Dropdown open={open} onOpenChange={setOpen}>
      <DropdownTrigger>
        <Button variant="subtle" size="s">
          + Filter
        </Button>
      </DropdownTrigger>
      <DropdownContent portalContainer={portalContainer} align="start" className="w-72 p-3">
        <div className="mb-3 text-body-s font-bold text-fg-primary">New filter</div>
        <div className="flex flex-col gap-2">
          <Select
            options={filterFieldOptions}
            value={[field]}
            onValueChange={(value) => {
              setField(value[0] as 'status' | 'assignee');
              setValues([]);
            }}
            portalContainer={portalContainer}
          />
          <Select
            options={filterConditionOptions}
            value={['is']}
            onValueChange={() => undefined}
            portalContainer={portalContainer}
          />
          {field === 'status' ? (
            <div className="flex flex-col gap-2.5 py-1">
              {statusValues.map((status) => (
                <Checkbox
                  key={status}
                  label={status}
                  checked={values.includes(status)}
                  onCheckedChange={(checked) => {
                    setValues(
                      checked ? [...values, status] : values.filter((item) => item !== status),
                    );
                  }}
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5 py-1">
              {[...new Set(TASKS.map((task) => task.assignee))].map((assignee) => (
                <Checkbox
                  key={assignee}
                  label={assignee}
                  checked={values.includes(assignee)}
                  onCheckedChange={(checked) => {
                    setValues(
                      checked ? [...values, assignee] : values.filter((item) => item !== assignee),
                    );
                  }}
                />
              ))}
            </div>
          )}
          <div className="mt-1 flex justify-end gap-2">
            <Button
              variant="secondary"
              size="s"
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="s"
              onClick={() => {
                values.forEach((value) => {
                  onApply({ field, value });
                });
                setValues([]);
                setOpen(false);
              }}
            >
              Apply
            </Button>
          </div>
        </div>
      </DropdownContent>
    </Dropdown>
  );
}

function EmptyState({ onReset }: { onReset?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2 py-12">
      <div className="flex size-10 items-center justify-center rounded-xl bg-sunken text-fg-muted">
        <SearchIcon />
      </div>
      <div className="text-body-s font-bold text-fg-primary">Nothing found</div>
      <div className="text-caption text-fg-muted">
        Try changing the filters or resetting the search
      </div>
      {onReset ? (
        <Button variant="subtle" size="s" className="mt-1" onClick={onReset}>
          Reset filters
        </Button>
      ) : null}
    </div>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="size-5">
      <path d="M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9Z" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  );
}

/** The mockup's task table: selection, sorting, filters and column settings composed on top of the atom. */
function TaskTableDemo({
  portalContainer,
  instance,
}: {
  portalContainer: HTMLElement | null;
  /** Unique suffix for landmark labels when two themed copies render side by side. */
  instance: string;
}) {
  const [selectedIds, setSelectedIds] = useState<(string | number)[]>([]);
  const [sort, setSort] = useState<TableSort | null>({ columnId: 'updated', direction: 'desc' });
  const [filters, setFilters] = useState<FilterChip[]>([
    { id: 1, field: 'status', value: 'In progress' },
    { id: 2, field: 'assignee', value: 'Maria S.' },
  ]);
  const [page, setPage] = useState(1);
  const filterIdRef = useRef(3);

  const filtered = useMemo(() => {
    if (filters.length === 0) return TASKS;

    const valuesByField = new Map<FilterChip['field'], Set<string>>();
    for (const filter of filters) {
      const set = valuesByField.get(filter.field) ?? new Set<string>();
      set.add(filter.value);
      valuesByField.set(filter.field, set);
    }

    return TASKS.filter((task) =>
      [...valuesByField.entries()].every(([field, values]) =>
        field === 'status' ? values.has(task.status) : values.has(task.assignee),
      ),
    );
  }, [filters]);

  const removeFilter = (id: number) => {
    setFilters(filters.filter((filter) => filter.id !== id));
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {filters.map((filter) => (
          <Chip
            key={filter.id}
            fill="subtle"
            palette="brand"
            onRemove={() => {
              removeFilter(filter.id);
            }}
          >
            {filter.field === 'status' ? 'Status' : 'Assignee'}: {filter.value}
          </Chip>
        ))}
        <FilterBuilder
          portalContainer={portalContainer}
          onApply={(filter) => {
            setFilters((prev) => [...prev, { ...filter, id: filterIdRef.current++ }]);
          }}
        />
      </div>

      <Table<Task>
        data={filtered}
        columns={buildColumns()}
        rowKey={(task) => task.id}
        caption="Project tasks"
        selectable
        selectedIds={selectedIds}
        onSelectedIdsChange={setSelectedIds}
        sort={sort}
        onSortChange={setSort}
        actions={rowActions}
        empty={
          <EmptyState
            onReset={() => {
              setFilters([]);
            }}
          />
        }
        portalContainer={portalContainer}
      />

      <div className="flex items-center justify-between text-caption text-fg-muted">
        <span>
          {selectedIds.length > 0
            ? `Selected: ${String(selectedIds.length)} of ${String(TASKS.length)}`
            : filters.length > 0
              ? `Found: ${String(filtered.length)} of ${String(TASKS.length)}`
              : `${String(TASKS.length)} tasks`}
        </span>
        <span className="flex items-center gap-3">
          Rows per page: 20
          <Pagination
            page={page}
            totalPages={4}
            onPageChange={setPage}
            aria-label={`Task pages, ${instance}`}
          />
        </span>
      </div>
    </div>
  );
}

function TableSpec({
  portalContainer,
  instance,
}: {
  portalContainer: HTMLElement | null;
  instance: string;
}) {
  return (
    <div className="flex flex-col gap-10">
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">
          Table · id, checkboxes, sorting, actions and column settings
        </h4>
        <TaskTableDemo portalContainer={portalContainer} instance={instance} />
      </div>
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">
          Table · with id, no checkboxes and no actions
        </h4>
        <Table<Task>
          data={TASKS}
          columns={buildColumns()}
          rowKey={(task) => task.id}
          caption="Tasks without selection and actions"
        />
      </div>
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">
          Table · no id, information only
        </h4>
        <Table<Task>
          data={TASKS}
          columns={buildColumns().filter((column) =>
            ['title', 'status', 'assignee', 'updated'].includes(column.id),
          )}
          rowKey={(task) => task.id}
          caption="Information table"
        />
      </div>
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">Table · empty state</h4>
        <Table<Task>
          data={[]}
          columns={buildColumns()}
          rowKey={(task) => task.id}
          caption="Empty table"
          empty={<EmptyState />}
        />
      </div>
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">Table · loading</h4>
        <Table<Task>
          data={TASKS}
          columns={buildColumns()}
          rowKey={(task) => task.id}
          caption="Table loading"
          selectable
          loading
        />
        <p className="mt-2 text-caption text-fg-muted">Loading…</p>
      </div>
      <div>
        <h4 className="mb-3 text-body-s font-bold text-fg-primary">TableRow · outside a table</h4>
        <p className="mb-2 text-caption text-fg-muted">
          A row on the shared grid: the same markup in a card, without the Table atom
        </p>
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <TableRow
            presentation
            gridTemplateColumns="90px minmax(160px, 1fr) 140px"
            className="h-11"
          >
            <div className="flex items-center px-3 text-body-s font-bold text-fg-primary">
              PL-42
            </div>
            <div className="flex min-w-0 items-center px-3 text-body-s text-fg-primary">
              <span className="truncate">Double useEffect call in the kanban</span>
            </div>
            <div className="flex items-center px-3">
              <Chip palette="info" fill="subtle">
                In progress
              </Chip>
            </div>
          </TableRow>
        </div>
      </div>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // Menus and the select portal render in body — outside the .dark wrapper, so we pass the
  // themed container explicitly so the popups inherit the block theme tokens.
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const containerRef = useCallback((node: HTMLDivElement | null) => {
    setPortalContainer(node);
  }, []);

  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div ref={containerRef} className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-6 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — table</h3>
        <TableSpec
          portalContainer={portalContainer}
          instance={theme === 'light' ? 'light theme' : 'dark theme'}
        />
        <p className="mt-6 text-[11px] text-fg-muted">
          string/number/date sorting · row selection · actions menu · column settings · column
          resize · horizontal scroll
        </p>
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Table',
  component: Table,
} satisfies Meta<typeof Table>;

export default meta;

export const States: StoryObj = {
  name: 'States',
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="flex flex-col gap-10 bg-app p-8 font-sans">
      <ThemeBlock theme="light" />
      <ThemeBlock theme="dark" />
    </div>
  ),
};

export const Playground: StoryObj = {
  name: 'Playground',
  argTypes: {
    selectable: { control: 'boolean' },
    loading: { control: 'boolean' },
    withActions: { control: 'boolean' },
    sorted: { control: 'boolean' },
  },
  args: {
    selectable: true,
    loading: false,
    withActions: true,
    sorted: true,
  },
  render: (args) => {
    const { selectable, loading, withActions, sorted } = args as {
      selectable: boolean;
      loading: boolean;
      withActions: boolean;
      sorted: boolean;
    };
    return (
      <div className="p-8">
        <Table<Task>
          data={TASKS}
          columns={buildColumns().map((column) =>
            column.id === 'title' || column.id === 'id' || column.id === 'due'
              ? { ...column, sortable: sorted }
              : column,
          )}
          rowKey={(task) => task.id}
          caption="Project tasks"
          selectable={selectable}
          loading={loading}
          actions={withActions ? rowActions : undefined}
        />
      </div>
    );
  },
};
