import type { ReactNode } from 'react';
import { cn } from '@/shared/lib';
import { Skeleton } from '@/shared/ui';

export const adminCell = 'px-3 py-2.5 align-top';

interface AdminTableProps {
  caption: string;
  columns: string[];
  /** A new page is on its way: the old rows stay, dimmed. */
  busy?: boolean;
  /** The `tbody` of the table. */
  children: ReactNode;
}

/**
 * A server-ordered table of the admin (UL-564), built like the journal's: the kit `Table` sorts
 * the rows it gets, which would reorder a server page. Narrow screens scroll it sideways.
 */
export function AdminTable({
  caption,
  columns,
  busy = false,
  children,
}: Readonly<AdminTableProps>) {
  return (
    // A container: the one-cell rows take its visible width, not the table's.
    <div className="@container relative overflow-x-auto rounded-xl border border-line bg-surface has-[>table:focus-visible]:ring-3 has-[>table:focus-visible]:ring-brand-ring">
      <table
        // Takes the focus when the control that had it is gone (`useKeepFocus`).
        tabIndex={-1}
        aria-busy={busy}
        className={cn(
          'w-full min-w-[640px] border-collapse text-caption outline-none',
          busy && 'opacity-60',
        )}
      >
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-line">
            {columns.map((column) => (
              <th
                key={column}
                scope="col"
                className="px-3 py-2 text-left text-micro-s font-bold text-fg-muted"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        {children}
      </table>
    </div>
  );
}

export function AdminTableSkeleton({
  columns,
  label,
}: Readonly<{ columns: number; label: string }>) {
  return (
    <tbody>
      <tr>
        <td colSpan={columns} className="p-0">
          <div
            className="sticky left-0 flex w-[100cqw] flex-col gap-3 p-3"
            role="status"
            aria-label={label}
          >
            {Array.from({ length: 5 }, (_, row) => (
              <Skeleton key={row} className="h-10 w-full" />
            ))}
          </div>
        </td>
      </tr>
    </tbody>
  );
}

/** The one row of an empty table. */
export function AdminTableMessage({
  columns,
  children,
}: Readonly<{ columns: number; children: ReactNode }>) {
  return (
    <tbody>
      <tr>
        <td colSpan={columns} className="p-0 text-center text-fg-muted">
          <div className="sticky left-0 flex w-[100cqw] flex-col items-center gap-3 px-4 py-8">
            {children}
          </div>
        </td>
      </tr>
    </tbody>
  );
}
