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

/**
 * Which notifications this channel sends the current user (UL-348): all, mentions only or
 * nothing. Key it by `channelId`, so a save of one channel never disables another's menu.
 */
export function NotificationLevelMenu({
  channelId,
  channelName,
}: {
  channelId: string;
  /** Names the channel in the error, which may arrive after another one was opened. */
  channelName: string;
}) {
  const t = useTranslations('channel.notificationLevel');
  const errorText = useApiErrorText();
  const hintId = useId();
  const query = useChannelNotificationLevel(channelId);
  const save = useSetChannelNotificationLevel(channelId, (error) => {
    toast({
      palette: 'danger',
      title: t('saveFailed', { channel: channelName }),
      description: errorText(error),
    });
  });
  const level = query.data?.level;
  const { changing, isChanging } = useIsChangingNotificationLevel(channelId);

  // Not the user's to see (an impersonation session) or gone: there is nothing to offer.
  if (hasApiStatus(query.error, 403) || hasApiStatus(query.error, 404)) return null;

  const choose = (next: NotificationLevel) => {
    if (next === level || isChanging()) return;
    save.mutate({ level: next });
  };

  const Icon = level === 'NONE' ? BellOff : Bell;

  return (
    <Dropdown>
      <DropdownTrigger>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          aria-label={level ? t('trigger', { level: t(LEVEL_KEYS[level]) }) : t('title')}
          disabled={query.isPending}
        >
          <Icon className="size-5" aria-hidden />
        </Button>
      </DropdownTrigger>
      <DropdownContent align="end" className="w-56">
        <DropdownLabel>{t('title')}</DropdownLabel>
        {level ? (
          <>
            {NOTIFICATION_LEVELS.map((option) => (
              <DropdownItem
                key={option}
                role="menuitemradio"
                aria-checked={option === level}
                // What "nothing" still leaves on; a menu reads out its items only.
                aria-describedby={option === 'NONE' ? hintId : undefined}
                disabled={changing}
                onSelect={() => {
                  choose(option);
                }}
              >
                <span className="flex size-3.5 items-center justify-center" aria-hidden>
                  {option === level ? <Check className="size-3.5" /> : null}
                </span>
                {t(LEVEL_KEYS[option])}
              </DropdownItem>
            ))}
            <Typography
              id={hintId}
              as="p"
              size="caption"
              color="text-muted"
              className="px-2 py-1.5"
            >
              {t('hint')}
            </Typography>
          </>
        ) : (
          <>
            <Typography as="p" size="caption" color="text-muted" className="px-2 py-1.5">
              {t('loadFailed')}
            </Typography>
            <DropdownItem
              onSelect={() => {
                void query.refetch();
              }}
            >
              {t('retry')}
            </DropdownItem>
          </>
        )}
      </DropdownContent>
    </Dropdown>
  );
}
