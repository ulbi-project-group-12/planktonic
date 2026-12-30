'use client';

import { type RefObject, useId, useImperativeHandle } from 'react';
import { ScrollText } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';
import { Button, DropdownItem, Tooltip } from '@/shared/ui';
import { catchUp, useCatchUpState } from '../model/catch-up';
import type { DialogOpener } from './use-external-open';

interface CatchUpButtonProps {
  workspaceSlug: string;
  channelId: string;
  /** For the narrow header's `⋯` menu. */
  openRef: RefObject<DialogOpener | null>;
  className?: string;
}

/**
 * "Catch me up" of a project channel (UL-947). Always in its place, so that nothing in the header
 * moves when the unread state arrives (UL-836). While there is nothing to summarize it is
 * `aria-disabled` and not `disabled`: it keeps the focus and says why.
 */
export function CatchUpButton({
  workspaceSlug,
  channelId,
  openRef,
  className,
}: CatchUpButtonProps) {
  const t = useTranslations('channel.catchUp');
  const state = useCatchUpState(channelId);
  const hintId = useId();
  useImperativeHandle(
    openRef,
    () => (returnTo) => {
      catchUp(workspaceSlug, channelId, returnTo);
    },
    [workspaceSlug, channelId],
  );

  return (
    <>
      <Tooltip
        content={
          <>
            <span className="block font-bold">{t('button')}</span>
            {t(state)}
          </>
        }
      >
        <Button
          type="button"
          variant="secondary"
          size="icon"
          className={cn('aria-disabled:cursor-default aria-disabled:opacity-45', className)}
          aria-label={t('button')}
          aria-describedby={hintId}
          aria-disabled={state !== 'available' || undefined}
          onClick={(event) => {
            catchUp(workspaceSlug, channelId, event.currentTarget);
          }}
        >
          <ScrollText className="size-5" aria-hidden />
        </Button>
      </Tooltip>
      <span id={hintId} hidden>
        {t(state)}
      </span>
    </>
  );
}

/** The same in the `⋯` menu. The second line is there in every state, so no item below it moves. */
export function CatchUpItem({
  channelId,
  className,
  onSelect,
}: {
  channelId: string;
  className?: string;
  onSelect: () => void;
}) {
  const t = useTranslations('channel.catchUp');
  const state = useCatchUpState(channelId);
  const hintId = useId();
  const unavailable = state !== 'available';

  return (
    <DropdownItem
      className={cn(className, 'h-14 aria-disabled:cursor-default')}
      aria-label={t('button')}
      aria-describedby={hintId}
      aria-disabled={unavailable || undefined}
      onSelect={(event) => {
        // The menu stays, and the focus with it.
        if (unavailable) event.preventDefault();
        else onSelect();
      }}
    >
      <ScrollText className={cn('size-4', unavailable && 'opacity-45')} aria-hidden />
      <span className="flex min-w-0 flex-col">
        <span className={cn('truncate', unavailable && 'opacity-45')}>{t('button')}</span>
        <span id={hintId} className="truncate text-caption text-fg-muted">
          {t(state)}
        </span>
      </span>
    </DropdownItem>
  );
}
