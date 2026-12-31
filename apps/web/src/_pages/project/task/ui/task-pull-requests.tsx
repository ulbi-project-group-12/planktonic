'use client';

import { type MouseEvent, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PullRequestCard } from '@/entities/message';
import { type TaskPullRequest, useTaskPullRequests } from '@/entities/task';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { useManualPullRequestLink } from '../model/use-manual-pull-request-link';
import { LinkPullRequestDialog, UnlinkPullRequestDialog } from './pull-request-dialogs';
import { wrappingButtonClass } from './wrapping-button';

interface TaskPullRequestsProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/** Fills the block when there is no card to show, so its constant height looks meant. */
const placeholderClass =
  'flex size-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line p-4 text-center';

/**
 * The "Pull requests" block of the task card (UL-333). The server answers an empty list both when
 * nothing is linked and to a reader who may not see the repository, so the empty text claims
 * neither. A failed read hides what was loaded: it may be the reader's lost access.
 *
 * It has one height in every state, and a longer list scrolls inside: an answer or somebody else's
 * push must not move the history below it (UL-836).
 *
 * Whoever may link one by hand (UL-334) does it in a dialog, so nothing here moves for that either:
 * the row of the heading is as high without its button.
 */
export function TaskPullRequests({ workspaceSlug, projectKey, taskKey }: TaskPullRequestsProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const pullRequests = useTaskPullRequests(workspaceSlug, projectKey, taskKey);
  const byHand = useManualPullRequestLink(workspaceSlug, projectKey, taskKey);
  const [isLinking, setIsLinking] = useState(false);
  // Kept while its window fades out.
  const [unlinking, setUnlinking] = useState<{ pullRequest: TaskPullRequest; isShown: boolean }>();
  const sectionRef = useRef<HTMLElement>(null);
  const linkRef = useRef<HTMLButtonElement>(null);
  // Where the focus goes once a dialog is gone: Radix returns it only to its own trigger.
  const openerRef = useRef<HTMLElement | null>(null);

  const { data } = pullRequests;
  // An older api does not say it, and has no route for it.
  const canLink = pullRequests.isSuccess && data?.canLink === true;
  const isStillByHand = (id: string) =>
    canLink && data.pullRequests.some((one) => one.id === id && one.manual);

  const returnFocus = (event: Event) => {
    event.preventDefault();
    const target = [openerRef.current, linkRef.current].find((one) => one?.isConnected);
    (target ?? sectionRef.current)?.focus();
    setUnlinking(undefined);
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={t('title')}
      className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      <div className="@container mb-2 max-w-xl">
        <div className="flex h-9 items-center justify-between gap-3 @max-[14rem]:h-auto @max-[14rem]:flex-col @max-[14rem]:items-start">
          <Typography as="h2" size="h5">
            {t('title')}
          </Typography>
          <div className="@max-[14rem]:h-24 @max-[14rem]:max-w-full">
            {canLink ? (
              <Button
                ref={linkRef}
                type="button"
                variant="secondary"
                size="s"
                className={wrappingButtonClass}
                aria-label={t('linkLabel')}
                onClick={() => {
                  openerRef.current = null;
                  setIsLinking(true);
                }}
              >
                <Link2 aria-hidden />
                {t('link')}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
      {/* Taller where the statuses of a card stand one under another. The ring of the focused list is
          here, as the fade of the list would cut it off. */}
      <div className="h-52 max-w-xl rounded-xl has-[>ul:focus-visible]:ring-3 has-[>ul:focus-visible]:ring-brand-ring sm:h-40">
        {pullRequests.isPending ? (
          <div role="status" aria-label={t('loading')} className="h-full">
            <Skeleton className="size-full rounded-xl" />
          </div>
        ) : pullRequests.isError ? (
          <div className={placeholderClass}>
            <Typography as="p" color="text-secondary">
              {t('loadFailed')}
            </Typography>
            <Button
              type="button"
              variant="secondary"
              size="s"
              loading={pullRequests.isFetching}
              onClick={() => {
                void pullRequests.refetch();
              }}
            >
              {tCommon('actions.retry')}
            </Button>
          </div>
        ) : pullRequests.data.pullRequests.length === 0 ? (
          <div className={placeholderClass}>
            <Typography as="p" color="text-secondary">
              {t('empty', { taskKey })}
            </Typography>
          </div>
        ) : (
          <ul
            tabIndex={0}
            aria-label={t('title')}
            className="flex h-full flex-col gap-3 overflow-y-auto rounded-xl mask-b-from-[calc(100%-1rem)] pb-4 outline-none"
          >
            {pullRequests.data.pullRequests.map((pullRequest) => (
              <li key={pullRequest.number} className="flex min-w-0 shrink-0 flex-col gap-1">
                <PullRequestCard pullRequest={pullRequest} />
                {pullRequest.drives && !pullRequest.manual ? null : (
                  <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1 desktop-s:min-h-9">
                    <Typography as="p" size="caption" color="text-secondary">
                      {pullRequest.source === 'MANUAL'
                        ? t('byHandOnly')
                        : pullRequest.drives
                          ? t('byHandToo')
                          : t('mentionOnly')}
                    </Typography>
                    {canLink && pullRequest.manual ? (
                      <Button
                        type="button"
                        variant="subtle"
                        size="s"
                        className={wrappingButtonClass}
                        aria-label={t('unlinkLabel', { number: pullRequest.number })}
                        onClick={(event: MouseEvent<HTMLButtonElement>) => {
                          openerRef.current = event.currentTarget;
                          setUnlinking({ pullRequest, isShown: true });
                        }}
                      >
                        {t('unlink')}
                      </Button>
                    ) : null}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <LinkPullRequestDialog
        taskKey={taskKey}
        isShown={isLinking}
        byHand={byHand}
        onClose={() => {
          setIsLinking(false);
        }}
        onCloseAutoFocus={returnFocus}
      />
      {/* It goes with the link, whoever took that back. */}
      <UnlinkPullRequestDialog
        taskKey={taskKey}
        pullRequest={unlinking?.pullRequest}
        isShown={unlinking?.isShown === true && isStillByHand(unlinking.pullRequest.id)}
        byHand={byHand}
        onClose={() => {
          setUnlinking((now) => now && { ...now, isShown: false });
        }}
        onUnlinked={() => {
          openerRef.current = null;
        }}
        onCloseAutoFocus={returnFocus}
      />
    </section>
  );
}
