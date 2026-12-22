'use client';

import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import {
  getSessionStamp,
  type AdminAuditParams,
  adminAudit,
  getAdminAuditQueryKey,
  isApiError,
  useAdminAuditExport,
  useApiErrorText,
} from '@/shared/api';
import { Alert, Button, LoadMore, Typography } from '@/shared/ui';
import type { AuditEntry } from '../model/audit-groups';
import { groupAuditEntries } from '../model/audit-groups';
import { AuditFiltersBar } from './audit-filters-bar';
import { AuditTable } from './audit-table';
import { RestoreModal } from './restore-modal';

/** One answer carries up to 10 000 journal rows. */
const EXPORT_TIMEOUT_MS = 120_000;

/**
 * Saves the export body the api returned under its suggested name (UL-546). The BOM makes Excel
 * read the file as UTF-8 (Cyrillic reasons); the URL is revoked after the click has started the
 * download, not synchronously.
 */
function downloadCsv(csv: string, filename: string) {
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

/**
 * The audit journal screen (UL-546): filters, a keyset-paged table (Load more =
 * `before: nextCursor`), impersonation sessions grouped, CSV export and
 * "restore value" on restorable settings rows. A closed mode's 403 is caught by
 * AdminAccess's cache subscription — this page only shows it as a retryable error.
 */
export function AdminJournalPage() {
  const t = useTranslations('admin.journal');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();

  const [params, setParams] = useState<AdminAuditParams>({});
  const [restoreTarget, setRestoreTarget] = useState<AuditEntry | null>(null);
  const [exportError, setExportError] = useState<string>();

  const journal = useInfiniteQuery({
    queryKey: getAdminAuditQueryKey(params),
    queryFn: ({ pageParam }) => adminAudit({ ...params, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const exportJournal = useAdminAuditExport({ request: { timeoutMs: EXPORT_TIMEOUT_MS } });

  const entries = useMemo(
    () => journal.data?.pages.flatMap((page) => page.entries) ?? [],
    [journal.data],
  );
  const rows = useMemo(() => groupAuditEntries(entries), [entries]);

  const onExport = async () => {
    setExportError(undefined);
    const session = getSessionStamp();
    try {
      const { csv, filename } = await exportJournal.mutateAsync({ data: params });
      // Signed out meanwhile: the file is not saved for whoever uses the browser now.
      if (session !== getSessionStamp()) return;
      downloadCsv(csv, filename);
      // The export itself is journaled (audit.export): refresh so it appears.
      void queryClient.invalidateQueries({ queryKey: getAdminAuditQueryKey() });
    } catch (error) {
      setExportError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    }
  };

  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <Typography as="h1" size="h3">
            {t('title')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('subtitle')}
          </Typography>
        </div>
        <Button
          variant="secondary"
          onClick={() => void onExport()}
          disabled={exportJournal.isPending}
        >
          {exportJournal.isPending ? t('exporting') : t('export')}
        </Button>
      </div>

      <AuditFiltersBar onApply={setParams} disabled={journal.isPending} />
      {exportError ? (
        <Alert palette="danger" title={t('exportFailed')} description={exportError} />
      ) : null}

      {journal.isPending ? (
        <AuditTable rows={[]} loading />
      ) : journal.error ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={
            isApiError(journal.error) ? apiErrorText(journal.error) : tCommon('errors.network')
          }
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void journal.refetch();
            },
          }}
        />
      ) : (
        <>
          <AuditTable
            rows={rows}
            onRestore={(entry) => {
              setRestoreTarget(entry);
            }}
          />
          {journal.hasNextPage ? (
            <LoadMore
              onLoadMore={() => void journal.fetchNextPage()}
              loading={journal.isFetchingNextPage}
            />
          ) : null}
        </>
      )}

      <RestoreModal
        entry={restoreTarget}
        onClose={() => {
          setRestoreTarget(null);
        }}
      />
    </main>
  );
}
