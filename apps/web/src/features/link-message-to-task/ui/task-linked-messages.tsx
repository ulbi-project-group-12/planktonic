'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import {
  getTaskLinkedMessagesListQueryKey,
  isApiError,
  useApiErrorText,
  useUnconfirmed,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Conceal, Skeleton, Typography, UnconfirmedNotice } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useLinkedMessages, useUnlinkMessage } from '../model/linked-messages';

interface TaskLinkedMessagesProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/**
 * The «Linked messages» block of the task card (UL-287). Each row looks like the source-message
 * block (UL-283): author, the start of the text, a link into the channel. The server returns only
 * messages the reader may read and never says how many it left out, so the block shows no
 * «N hidden» line either — that number alone would reveal a discussion in a closed channel.
 * Since a reconnect that no read has followed the list keeps its place, out of view (UL-1123).
 */
export function TaskLinkedMessages({
  workspaceSlug,
  projectKey,
  taskKey,
}: TaskLinkedMessagesProps) {
  const t = useTranslations('task.linked');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const links = useLinkedMessages(workspaceSlug, projectKey, taskKey);
  const unlink = useUnlinkMessage();
  const unconfirmed = useUnconfirmed([
    getTaskLinkedMessagesListQueryKey(workspaceSlug, projectKey, taskKey),
  ]);
  const isHidden = unconfirmed.isHidden && links.data !== undefined;
  const sectionRef = useRef<HTMLElement>(null);

  const onUnlink = (messageId: string) => {
    unlink.mutate(
      { slug: workspaceSlug, key: projectKey, taskKey, messageId },
      {
        onSuccess: () => toast({ title: t('unlinked') }),
        onError: (error) =>
          toast({
            title: t('unlinkFailed'),
            description: isApiError(error) ? errorText(error) : tCommon('errors.network'),
            palette: 'danger',
          }),
      },
    );
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={t('title')}
      className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      <Typography as="h2" size="h5" className="pb-2">
        {t('title')}
      </Typography>
      <div className="relative">
        <Conceal isConcealed={isHidden}>
          {links.isPending ? (
            <div role="status" aria-label={t('loading')} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : links.isError && !isHidden ? (
            <div className="flex flex-col items-start gap-2">
              <Typography as="p" color="text-secondary">
                {t('loadFailed')}
              </Typography>
              <Button
                type="button"
                variant="secondary"
                size="s"
                loading={links.isFetching}
                onClick={() => {
                  void links.refetch();
                }}
              >
                {tCommon('actions.retry')}
              </Button>
            </div>
          ) : links.data.length === 0 ? (
            <Typography as="p" color="text-secondary">
              {t('empty')}
            </Typography>
          ) : (
            <ul className="flex flex-col gap-4">
              {links.data.map((link) => {
                const unlinking = unlink.isPending && unlink.variables.messageId === link.messageId;
                return (
                  <li key={link.messageId} className="flex items-start gap-3">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      {link.preview !== null && link.authorName !== null ? (
                        <>
                          <Typography
                            size="caption"
                            color="text-secondary"
                            className="wrap-anywhere"
                          >
                            {link.authorName}
                          </Typography>
                          <Typography
                            as="p"
                            className="wrap-anywhere whitespace-pre-wrap line-clamp-4"
                          >
                            {link.preview}
                          </Typography>
                        </>
                      ) : (
                        <Typography as="p" color="text-secondary">
                          {t('deleted')}
                        </Typography>
                      )}
                      {/* Every row the server returns sits in a channel the reader may read, a deleted
                          message included, so the channel link never lands on a dead end. */}
                      <Link
                        href={routes.channel(workspaceSlug, link.channelId, {
                          message: link.messageId,
                        })}
                        className="mt-1 inline-block w-fit text-brand-text hover:underline"
                      >
                        {t('open')}
                      </Link>
                    </div>
                    <Button
                      type="button"
                      variant="subtle"
                      size="s"
                      loading={unlinking}
                      // One mutation serves every row: a second unlink while the first is in flight
                      // would take over its spinner and drop its toast, so the others wait.
                      disabled={unlink.isPending && !unlinking}
                      aria-label={
                        link.authorName === null
                          ? t('unlinkDeletedLabel')
                          : t('unlinkLabel', { author: link.authorName })
                      }
                      onClick={() => {
                        onUnlink(link.messageId);
                      }}
                    >
                      {t('unlink')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </Conceal>
        {isHidden ? (
          <UnconfirmedNotice
            unconfirmed={unconfirmed}
            loading={t('loading')}
            failed={t('loadFailed')}
            className="absolute inset-x-0 top-0 max-h-full"
            onFocusLost={() => {
              sectionRef.current?.focus({ preventScroll: true });
            }}
          />
        ) : null}
      </div>
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
    </section>
  );
}
