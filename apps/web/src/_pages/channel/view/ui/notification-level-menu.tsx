'use client';

import { useId } from 'react';
import { Bell, BellOff, Check } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NOTIFICATION_LEVELS, type NotificationLevel } from '@app/contracts';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownTrigger,
  Typography,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  useChannelNotificationLevel,
  useIsChangingNotificationLevel,
  useSetChannelNotificationLevel,
} from '../model/notification-level';

const LEVEL_KEYS = { ALL: 'all', MENTIONS: 'mentions', NONE: 'none' } as const;

/** False when the level is not the user's to see (an impersonation session), or is gone. */
function isLevelAvailable(error: unknown): boolean {
  return !hasApiStatus(error, 403) && !hasApiStatus(error, 404);
}

/**
 * The level of one channel and the change of it, shared by the bell menu and the narrow header's
 * `⋯` menu (UL-853). Both use one query and one mutation key, so one change runs at a time.
 */
export function useNotificationLevelControl(
  channelId: string,
  /** Names the channel in the error, which may arrive after another one was opened. */
  channelName: string,
) {
  const t = useTranslations('channel.notificationLevel');
  const errorText = useApiErrorText();
  const query = useChannelNotificationLevel(channelId);
  const save = useSetChannelNotificationLevel(channelId, (error) => {
    toast({
      palette: 'danger',
      title: t('saveFailed', { channel: channelName }),
      description: errorText(error),
    });
  });
  const level = query.data?.level;
  const source = query.data?.source;
  const { changing, isChanging } = useIsChangingNotificationLevel(channelId);

  return {
    level,
    source,
    changing,
    isPending: query.isPending,
    available: isLevelAvailable(query.error),
    retry: () => {
      void query.refetch();
    },
    /** `null`: no level of the channel's own, as in its project. */
    choose: (next: NotificationLevel | null) => {
      if (next === (source === 'CHANNEL' ? level : null) || isChanging()) return;
      save.mutate({ level: next });
    },
  };
}

const SOURCE_KEYS = {
  CHANNEL: 'fromChannel',
  PROJECT: 'fromProject',
  DEFAULT: 'fromDefault',
} as const;

/**
 * The menu items of the level: "as in the project" (UL-349) and the three choices (disabled while
 * the level is loading), or the failed load with Retry. The mark is on what the user chose for the
 * channel; the line under the items says which level that gives. It is under them so that its
 * arrival moves no item (UL-836).
 */
export function NotificationLevelItems({
  control,
  itemClassName,
}: {
  control: ReturnType<typeof useNotificationLevelControl>;
  itemClassName?: string;
}) {
  const t = useTranslations('channel.notificationLevel');
  const hintId = useId();
  const sourceId = useId();
  const { level, source, changing, isPending, choose, retry } = control;
  const chosen = source === 'CHANNEL' ? level : null;

  const describedBy = (option: NotificationLevel | null) => {
    if (option === 'NONE') return hintId;
    return option === null && source && source !== 'CHANNEL' ? sourceId : undefined;
  };

  return level || isPending ? (
    <>
      {[null, ...NOTIFICATION_LEVELS].map((option) => (
        <DropdownItem
          key={option ?? 'project'}
          className={itemClassName}
          role="menuitemradio"
          aria-checked={level !== undefined && option === chosen}
          // What "nothing" still leaves on, and what the project gives; a menu reads out its items only.
          aria-describedby={describedBy(option)}
          disabled={changing || isPending}
          onSelect={() => {
            choose(option);
          }}
        >
          <span className="flex size-3.5 items-center justify-center" aria-hidden>
            {level !== undefined && option === chosen ? <Check className="size-3.5" /> : null}
          </span>
          {option === null ? t('asProject') : t(LEVEL_KEYS[option])}
        </DropdownItem>
      ))}
      {level && source ? (
        <Typography
          id={sourceId}
          as="p"
          size="caption"
          color="text-secondary"
          className="px-2 pt-1.5"
        >
          {t(SOURCE_KEYS[source], { level: t(LEVEL_KEYS[level]) })}
        </Typography>
      ) : null}
      <Typography id={hintId} as="p" size="caption" color="text-muted" className="px-2 py-1.5">
        {t('hint')}
      </Typography>
    </>
  ) : (
    <>
      <Typography as="p" size="caption" color="text-muted" className="px-2 py-1.5">
        {t('loadFailed')}
      </Typography>
      <DropdownItem className={itemClassName} onSelect={retry}>
        {t('retry')}
      </DropdownItem>
    </>
  );
}

/**
 * The narrow header's mark of a muted channel (UL-853): there the bell is inside `⋯`, and
 * "Nothing" must still be seen.
 */
export function MutedChannelMark({ channelId }: { channelId: string }) {
  const t = useTranslations('channel.notificationLevel');
  const query = useChannelNotificationLevel(channelId);

  // A refused refetch leaves the old level in the cache.
  if (query.data?.level !== 'NONE' || !isLevelAvailable(query.error)) return null;

  return (
    <span
      role="img"
      aria-label={t('trigger', { level: t('none') })}
      className="shrink-0 desktop-s:hidden"
    >
      <BellOff className="size-4 text-fg-muted" aria-hidden />
    </span>
  );
}

/**
 * Which notifications this channel sends the current user (UL-348): all, mentions only, nothing,
 * or as its project (UL-349). Key it by `channelId`, so a save of one channel never disables another's menu.
 */
export function NotificationLevelMenu({
  channelId,
  channelName,
  triggerClassName,
}: {
  channelId: string;
  channelName: string;
  triggerClassName?: string;
}) {
  const t = useTranslations('channel.notificationLevel');
  const control = useNotificationLevelControl(channelId, channelName);
  const { level } = control;

  if (!control.available) return null;

  const Icon = level === 'NONE' ? BellOff : Bell;

  return (
    <Dropdown>
      <DropdownTrigger>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          className={triggerClassName}
          aria-label={level ? t('trigger', { level: t(LEVEL_KEYS[level]) }) : t('title')}
          disabled={control.isPending}
        >
          <Icon className="size-5" aria-hidden />
        </Button>
      </DropdownTrigger>
      <DropdownContent align="end" className="w-56">
        <DropdownLabel>{t('title')}</DropdownLabel>
        <NotificationLevelItems control={control} />
      </DropdownContent>
    </Dropdown>
  );
}
