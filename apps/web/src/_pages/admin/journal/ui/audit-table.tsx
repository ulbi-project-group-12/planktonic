'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { type ReactNode, useState } from 'react';
import { ChevronDown, Ellipsis, UserRoundSearch } from 'lucide-react';
import { cn } from '@/shared/lib';
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  Skeleton,
  Typography,
} from '@/shared/ui';
import { type AuditEntry, type AuditRow, isRestorable } from '../model/audit-groups';

const shortId = (uuid: string | null) => (uuid === null ? '—' : uuid.slice(0, 8));

const json = (value: unknown): string => JSON.stringify(value, null, 2);

interface AuditTableProps {
  rows: AuditRow[];
  loading?: boolean;
  onRestore?: (entry: AuditEntry) => void;
}

/**
 * The journal's table (UL-546): rows of `AuditRow` — plain records and impersonation
 * sessions (a header row plus its member rows). A dedicated component instead of the
 * shared Table: session grouping and expandable detail rows do not fit its flat grid.
 * Narrow screens scroll the fixed column plan horizontally.
 */
export function AuditTable({ rows, loading = false, onRestore }: AuditTableProps) {
  const t = useTranslations('admin.journal');
  const [expandedId, setExpandedId] = useState<string>();

  const headerCell = (text: string, index: number) => (
    <th key={index} className="px-2 py-2 text-left text-micro-s font-bold text-fg-muted">
      {text}
    </th>
  );

  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full min-w-[880px] border-collapse text-caption">
        <thead>
          <tr className="border-b border-line">
            {[
              '',
              t('columns.time'),
              t('columns.actor'),
              t('columns.action'),
              t('columns.target'),
              t('columns.reason'),
              '',
            ].map((text, index) => headerCell(text, index))}
          </tr>
        </thead>
        {loading ? (
          <tbody>
            <tr>
              <td colSpan={7} className="p-4">
                <div className="flex flex-col gap-2" role="status" aria-label={t('loading')}>
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-full" />
                </div>
              </td>
            </tr>
          </tbody>
        ) : rows.length === 0 ? (
          <tbody>
            <tr>
              <td colSpan={7} className="px-4 py-8 text-center text-fg-muted">
                {t('empty')}
              </td>
            </tr>
          </tbody>
        ) : (
          rows.map((row) =>
            row.kind === 'entry' ? (
              <tbody key={row.entry.id}>
                <EntryRow
                  entry={row.entry}
                  expanded={expandedId === row.entry.id}
                  onToggle={(expanded) => {
                    setExpandedId(expanded ? row.entry.id : undefined);
                  }}
                  onRestore={onRestore}
                />
              </tbody>
            ) : (
              <SessionRows
                // The same session can form two runs (s1, s2, s1): its newest row keys the run.
                key={`${row.impersonationId}:${row.entries[0]?.id ?? ''}`}
                impersonationId={row.impersonationId}
                entries={row.entries}
                expandedId={expandedId}
                onToggle={(id, expanded) => {
                  setExpandedId(expanded ? id : undefined);
                }}
                onRestore={onRestore}
              />
            ),
          )
        )}
      </table>
    </div>
  );
}

function SessionRows({
  impersonationId,
  entries,
  expandedId,
  onToggle,
  onRestore,
}: {
  impersonationId: string;
  entries: AuditEntry[];
  expandedId: string | undefined;
  onToggle: (id: string, expanded: boolean) => void;
  onRestore?: (entry: AuditEntry) => void;
}) {
  const t = useTranslations('admin.journal');
  const format = useFormatter();
  // Only `impersonation.start` dates the session: with a filter or a page cut, the oldest
  // loaded row may be any later record, so its time is shown as such. The admin is a row's
  // `actorUserId` (null on a system end), the user its `subjectUserId`.
  const start = entries.find((entry) => entry.action === 'impersonation.start');
  const oldest = start ?? entries[entries.length - 1];
  const actor = entries.find((entry) => entry.actorUserId !== null)?.actorUserId ?? null;
  const subject = entries.find((entry) => entry.subjectUserId !== null)?.subjectUserId ?? null;
  return (
    <tbody>
      <tr className="border-t border-line bg-sunken">
        <td colSpan={7} className="px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <UserRoundSearch className="size-4 shrink-0 text-fg-muted" aria-hidden />
            <Typography size="body-s" weight="700">
              {t('session.title', { id: shortId(impersonationId) })}
            </Typography>
            <Typography size="micro-s" color="text-muted">
              {t('session.meta', {
                actor: shortId(actor),
                subject: shortId(subject),
                count: entries.length,
                known: start === undefined ? 'false' : 'true',
                started: format.dateTime(new Date(oldest?.createdAt ?? ''), 'dateTime'),
              })}
            </Typography>
          </div>
        </td>
      </tr>
      {entries.map((entry) => (
        <EntryRow
          key={entry.id}
          entry={entry}
          grouped
          expanded={expandedId === entry.id}
          onToggle={(expanded) => {
            onToggle(entry.id, expanded);
          }}
          onRestore={onRestore}
        />
      ))}
    </tbody>
  );
}

function EntryRow({
  entry,
  grouped = false,
  expanded,
  onToggle,
  onRestore,
}: {
  entry: AuditEntry;
  grouped?: boolean;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
  onRestore?: (entry: AuditEntry) => void;
}) {
  const t = useTranslations('admin.journal');
  const format = useFormatter();
  const restorable = isRestorable(entry);
  const cell = cn('px-2 py-2.5 align-top');
  const detailsRow = expanded ? (
    <tr className="bg-sunken">
      <td colSpan={7} className="px-4 py-3">
        <EntryDetails entry={entry} />
      </td>
    </tr>
  ) : null;

  return (
    <>
      <tr className={cn('border-t border-line', grouped && 'bg-info-subtle/30')}>
        <td className={cn(cell, 'w-6')}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? t('details.collapse') : t('details.expand')}
            onClick={() => {
              onToggle(!expanded);
            }}
            className="flex size-5 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring focus-visible:outline-none"
          >
            <ChevronDown
              className={cn('size-4 transition-transform', expanded && 'rotate-180')}
              aria-hidden
            />
          </button>
        </td>
        <td className={cn(cell, 'whitespace-nowrap text-fg-secondary')}>
          {format.dateTime(new Date(entry.createdAt), 'dateTime')}
        </td>
        <td className={cell}>
          <span className="flex items-center gap-1.5">
            <span
              className={cn(
                'inline-block rounded-md px-1.5 py-0.5 text-micro-s font-bold',
                entry.actorKind === 'SYSTEM'
                  ? 'bg-sunken text-fg-muted'
                  : entry.actorKind === 'CLI'
                    ? 'bg-info-subtle text-info'
                    : 'bg-brand-subtle text-brand-text',
              )}
            >
              {entry.actorKind}
            </span>
            <span className="font-mono text-micro-s text-fg-muted">
              {shortId(entry.actorUserId)}
            </span>
          </span>
        </td>
        <td className={cn(cell, 'font-mono text-micro-s break-all')}>{entry.action}</td>
        <td className={cn(cell, 'font-mono text-micro-s break-all text-fg-secondary')}>
          {entry.targetType === null
            ? '—'
            : `${entry.targetType}${entry.targetId === null ? '' : `:${entry.targetId}`}`}
        </td>
        <td className={cn(cell, 'text-fg-secondary')}>
          <span className="line-clamp-2">{entry.reason ?? '—'}</span>
        </td>
        <td className={cell}>
          {restorable ? (
            <Dropdown>
              <DropdownTrigger>
                <button
                  type="button"
                  aria-label={t('columns.actions')}
                  className="flex size-7 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring focus-visible:outline-none"
                >
                  <Ellipsis className="size-4" aria-hidden />
                </button>
              </DropdownTrigger>
              <DropdownContent align="end">
                <DropdownItem
                  onSelect={() => {
                    onRestore?.(entry);
                  }}
                >
                  {t('restore.action')}
                </DropdownItem>
              </DropdownContent>
            </Dropdown>
          ) : null}
        </td>
      </tr>
      {detailsRow}
    </>
  );
}

function DetailLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <Typography size="micro-s" weight="700" color="text-muted">
        {label}
      </Typography>
      {children}
    </div>
  );
}

function EntryDetails({ entry }: { entry: AuditEntry }) {
  const t = useTranslations('admin.journal');
  const pre = (value: unknown) =>
    value === null || value === undefined ? null : (
      <pre className="max-h-48 overflow-auto rounded-lg border border-line bg-surface p-2 font-mono text-micro-s whitespace-pre-wrap break-all">
        {json(value)}
      </pre>
    );
  return (
    <dl className="grid grid-cols-1 gap-3 desktop-s:grid-cols-2">
      <DetailLine label={t('details.before')}>{pre(entry.before) ?? '—'}</DetailLine>
      <DetailLine label={t('details.after')}>{pre(entry.after) ?? '—'}</DetailLine>
      {entry.meta !== null ? (
        <DetailLine label={t('details.meta')}>{pre(entry.meta)}</DetailLine>
      ) : null}
      <DetailLine label={t('details.request')}>
        <Typography size="micro-s" className="font-mono break-all">
          {entry.requestId ?? '—'}
        </Typography>
      </DetailLine>
      <DetailLine label={t('details.ip')}>
        <Typography size="micro-s" className="font-mono">
          {entry.ip ?? '—'}
        </Typography>
      </DetailLine>
      <DetailLine label={t('details.userAgent')}>
        <Typography size="micro-s" className="break-all">
          {entry.userAgent ?? '—'}
        </Typography>
      </DetailLine>
      {entry.subjectUserId !== null ? (
        <DetailLine label={t('details.subject')}>
          <Typography size="micro-s" className="font-mono">
            {entry.subjectUserId}
          </Typography>
        </DetailLine>
      ) : null}
      {entry.sessionId !== null ? (
        <DetailLine label={t('details.session')}>
          <Typography size="micro-s" className="font-mono">
            {entry.sessionId}
          </Typography>
        </DetailLine>
      ) : null}
    </dl>
  );
}
