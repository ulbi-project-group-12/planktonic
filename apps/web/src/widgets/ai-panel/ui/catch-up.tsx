'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import type { AiCatchup } from '@app/contracts';
import { useListedChannelName } from '@/entities/channel';
import { hasApiStatus } from '@/shared/api';
import { Button, Spinner } from '@/shared/ui';
import { focusIfLost } from '../model/focus-if-lost';
import type { RateLimitWait } from '../model/rate-limit-wait';
import { PanelScroll } from './panel-scroll';
import { useSendFailure } from './use-send-failure';

interface CatchUpHeadingProps {
  workspaceSlug: string;
  channelId: string;
  /** The api has just refused the channel: its name goes before the lists have heard of it. */
  refused: boolean;
}

/** Stands where a question would. It names the channel only while the reader's lists have it. */
export function CatchUpHeading({ workspaceSlug, channelId, refused }: CatchUpHeadingProps) {
  const t = useTranslations('ai.catchUp');
  const channel = useListedChannelName(workspaceSlug, channelId);
  return (
    <h3 className="font-bold break-words text-fg-primary">
      {channel === undefined || refused ? t('title') : t('titleIn', { channel })}
    </h3>
  );
}

/** Says when the summary is not of everything that was missed. */
export function CatchUpCoverage({ missed, covered }: AiCatchup) {
  const t = useTranslations('ai.catchUp');
  if (covered >= missed) return null;
  return <p>{covered === 0 ? t('noText', { missed }) : t('partial', { covered, missed })}</p>;
}

interface CatchUpSendProps {
  workspaceSlug: string;
  channelId: string;
  sending: boolean;
  /** Why it was refused. */
  error: unknown;
  /** Set while the rate limit lasts. */
  wait: RateLimitWait | null;
  onRetry: () => void;
  onDismiss: () => void;
}

/** A catch-up the server has not taken yet: on its way, or refused. */
export function CatchUpSend({
  workspaceSlug,
  channelId,
  sending,
  error,
  wait,
  onRetry,
  onDismiss,
}: CatchUpSendProps) {
  const t = useTranslations('ai');
  const { errorMessage, waitMessage, waiting } = useSendFailure(error, wait);

  // The form goes as this comes, and "Retry" goes with its press: each takes the focus with it. It
  // goes to the state and never to a button, which a held or second Enter would press.
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    focusIfLost(statusRef.current);
  }, [sending]);

  return (
    <>
      <PanelScroll>
        <CatchUpHeading
          workspaceSlug={workspaceSlug}
          channelId={channelId}
          refused={hasApiStatus(error, 404)}
        />
        <div ref={statusRef} tabIndex={-1} className="flex flex-col gap-1 outline-none">
          <div role="status">
            {sending ? (
              <p className="flex items-center gap-2">
                <Spinner size="s" aria-hidden />
                {t('catchUp.sending')}
              </p>
            ) : null}
          </div>
          {errorMessage ? (
            <p role="alert" className="text-danger">
              {errorMessage}
            </p>
          ) : null}
          <p role="status">{waitMessage}</p>
        </div>
      </PanelScroll>
      <div className="flex justify-end gap-2">
        {sending ? null : (
          <Button variant="secondary" disabled={waiting} onClick={onRetry}>
            {t('request.retry')}
          </Button>
        )}
        {/* Not while it is on its way: its answer takes the screen over. */}
        <Button variant="secondary" disabled={sending} onClick={onDismiss}>
          {t('request.newQuestion')}
        </Button>
      </div>
    </>
  );
}
