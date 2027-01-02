'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef } from 'react';
import { useWorkspace } from '@/entities/workspace';
import {
  getWorkspaceAiSettingsGetQueryKey,
  keepRefusedDataOut,
  useApiErrorText,
  useUnconfirmed,
  useWorkspaceAiSettingsGet,
} from '@/shared/api';
import { Alert, Conceal, Spinner, Typography, UnconfirmedNotice } from '@/shared/ui';
import { isRefusal } from './ai-refusal';
import { WorkspaceAiSettings } from './workspace-ai-settings';

/**
 * The own AI model of a workspace (UL-538), for its owner and admins. Others get no section and send
 * no request for it.
 */
export function WorkspaceAiSection({ workspaceSlug }: { workspaceSlug: string }) {
  const role = useWorkspace(workspaceSlug).data?.role;
  if (role !== 'OWNER' && role !== 'ADMIN') return null;
  return <AiModelArea key={workspaceSlug} workspaceSlug={workspaceSlug} />;
}

function AiModelArea({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('workspace.aiModel');
  const tCommon = useTranslations('common.actions');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const queryKey = getWorkspaceAiSettingsGetQueryKey(workspaceSlug);
  const path = queryKey[0];

  // Before the first read is answered: a refused one leaves nothing in the cache.
  useEffect(
    () =>
      keepRefusedDataOut(queryClient, {
        covers: (query) => query.queryKey[0] === path,
        refuses: isRefusal,
      }),
    [queryClient, path],
  );
  // Gone with the section, and read whenever it opens: a lost role leaves nothing behind.
  const settings = useWorkspaceAiSettingsGet(workspaceSlug, {
    query: { gcTime: 0, refetchOnMount: 'always' },
  });
  const unconfirmed = useUnconfirmed([queryKey]);
  const { isHidden } = unconfirmed;
  const waitText = { loading: t('loading'), failed: t('loadFailed') };

  if (settings.data === undefined && isRefusal(settings.error)) return null;

  const focusHeading = () => {
    headingRef.current?.focus({ preventScroll: true });
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <Typography
        as="h2"
        size="h5"
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
      >
        {t('title')}
      </Typography>
      {settings.data !== undefined ? (
        <>
          <p aria-live="polite" className="sr-only">
            {isHidden
              ? unconfirmed.isFailed && !unconfirmed.isReading
                ? waitText.failed
                : waitText.loading
              : null}
          </p>
          <Conceal isConcealed={isHidden} className="relative">
            {isHidden ? (
              <div className="pointer-events-none absolute inset-0 z-10">
                <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col rounded-xl border border-line bg-surface p-2">
                  <UnconfirmedNotice
                    unconfirmed={unconfirmed}
                    {...waitText}
                    className="min-h-0"
                    onFocusLost={focusHeading}
                    retryRef={retryRef}
                  />
                </div>
              </div>
            ) : null}
            <WorkspaceAiSettings
              workspaceSlug={workspaceSlug}
              settings={settings.data}
              onRemoved={focusHeading}
              onClosedHidden={() => retryRef.current?.focus()}
            />
          </Conceal>
        </>
      ) : settings.isError ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={errorText(settings.error)}
          action={{
            label: tCommon('retry'),
            onClick: () => void settings.refetch(),
          }}
        />
      ) : (
        <div role="status" aria-label={t('loading')}>
          <Spinner size="m" />
        </div>
      )}
    </section>
  );
}
