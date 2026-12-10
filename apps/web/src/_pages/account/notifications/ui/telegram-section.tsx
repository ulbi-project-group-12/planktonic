'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { TELEGRAM_LINK_TTL_SECONDS } from '@app/contracts';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Link, Skeleton, Typography } from '@/shared/ui';
import { useStartTelegramLink, useTelegramLinkStatus, useUnlinkTelegram } from '../api/telegram';

interface OpenLink {
  url: string;
  /**
   * When the link stops working, by this browser's clock: counted from the answer's arrival, not
   * from the server's expiresAt, so a client clock that is off cannot hide or keep a link.
   */
  expiresAtMs: number;
  /** linkedAt when the link was created: a change means this link was used. */
  linkedAtBefore: string | null;
}

/**
 * Linking Telegram (UL-354). "Link Telegram" asks the api for a one-time t.me address; the person
 * opens it, presses Start in the bot, and the status, polled meanwhile, turns to "linked".
 */
export function TelegramSection() {
  const t = useTranslations('account.notifications.telegram');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const format = useFormatter();
  const [openLink, setOpenLink] = useState<OpenLink | null>(null);
  const [error, setError] = useState<{ title: string; text: string }>();
  const status = useTelegramLinkStatus(openLink?.linkedAtBefore);
  const startLink = useStartTelegramLink();
  const unlink = useUnlinkTelegram();
  const busy = startLink.isPending || unlink.isPending;
  const linkedAt = status.data?.linkedAt ?? null;
  // A new link time means the open link was used: it is not shown any more.
  const shownLink = openLink?.linkedAtBefore === linkedAt ? openLink : null;
  // The link this page opened was used just now: say so, also to screen readers.
  const justLinked = openLink !== null && shownLink === null && linkedAt !== null;

  // Past its expiry the link is useless; the timer drops it (a state update in a callback).
  useEffect(() => {
    if (!openLink) return;
    const timer = window.setTimeout(
      () => {
        setOpenLink(null);
      },
      Math.max(openLink.expiresAtMs - Date.now(), 0),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [openLink]);

  const failureText = (caught: unknown) =>
    isApiError(caught) ? apiErrorText(caught) : tCommon('errors.network');

  const onLink = async () => {
    setError(undefined);
    try {
      const { url } = await startLink.mutateAsync();
      const expiresAtMs = Date.now() + TELEGRAM_LINK_TTL_SECONDS * 1000;
      // The link time as the server has it now, not as this tab cached it: another tab may have
      // linked or unlinked meanwhile, and a stale value would hide the fresh link at once.
      const fresh = await status.refetch();
      setOpenLink({ url, expiresAtMs, linkedAtBefore: fresh.data?.linkedAt ?? null });
    } catch (caught) {
      setError({ title: t('linkFailed'), text: failureText(caught) });
    }
  };

  const onUnlink = async () => {
    setError(undefined);
    try {
      await unlink.mutateAsync();
      setOpenLink(null);
    } catch (caught) {
      setError({ title: t('unlinkFailed'), text: failureText(caught) });
    }
  };

  if (status.isPending) {
    return (
      <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  if (status.error) {
    return (
      <Alert
        palette="danger"
        title={t('loadFailed')}
        description={tCommon('errors.connection')}
        action={{
          label: tCommon('actions.retry'),
          onClick: () => {
            void status.refetch();
          },
        }}
      />
    );
  }

  const available = status.data?.available ?? false;
  const description = !available
    ? t('unavailable')
    : linkedAt
      ? t('linkedAt', { date: format.dateTime(new Date(linkedAt), { dateStyle: 'medium' }) })
      : t('notLinked', { product: PRODUCT_DISPLAY_NAME });

  return (
    <section className="flex flex-col gap-4" aria-labelledby="telegram-section-title">
      <div role="status" aria-live="polite">
        {justLinked ? <Alert palette="success" title={t('linkedNow')} /> : null}
      </div>
      {error ? <Alert palette="danger" title={error.title} description={error.text} /> : null}
      <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4">
        <span className="flex min-w-0 flex-col">
          <Typography as="h2" size="body" weight="700" id="telegram-section-title">
            {t('name')}
          </Typography>
          <Typography as="span" size="body-s" color="text-secondary">
            {description}
          </Typography>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {linkedAt ? (
            <Button
              variant="subtle"
              palette="danger"
              size="s"
              loading={unlink.isPending}
              disabled={busy}
              onClick={() => {
                void onUnlink();
              }}
            >
              {t('unlink')}
            </Button>
          ) : null}
          {available && !shownLink ? (
            <Button
              variant="secondary"
              size="s"
              loading={startLink.isPending}
              disabled={busy}
              onClick={() => {
                void onLink();
              }}
            >
              {linkedAt ? t('relink') : t('link')}
            </Button>
          ) : null}
        </span>
      </div>
      {shownLink ? (
        <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <Typography as="p" size="body" weight="700">
            {t('openTitle')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('openHint', {
              time: format.dateTime(new Date(shownLink.expiresAtMs), { timeStyle: 'short' }),
            })}
          </Typography>
          <Link
            variant="external"
            href={shownLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start"
          >
            {t('open')}
          </Link>
        </div>
      ) : null}
    </section>
  );
}
