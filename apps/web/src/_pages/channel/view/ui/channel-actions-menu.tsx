'use client';

import { type RefObject, useRef } from 'react';
import { Ellipsis, LogOut, Settings, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
} from '@/shared/ui';
import { NotificationLevelItems, useNotificationLevelControl } from './notification-level-menu';
import type { DialogOpener } from './use-external-open';

const ITEM_CLASS = 'h-11 text-body-s';

interface ChannelActionsMenuProps {
  channelId: string;
  channelName: string;
  /** A project channel: the notification level is the member's to choose. */
  withNotificationLevel: boolean;
  membersRef?: RefObject<DialogOpener | null>;
  settingsRef?: RefObject<DialogOpener | null>;
  leave?: { openRef: RefObject<DialogOpener | null>; kind: 'channel' | 'group' };
}

/**
 * The channel actions that do not fit the one-row header of a narrow screen (UL-853). Hidden from
 * `desktop-s` up, where each action has its own button. Key it by `channelId`.
 */
export function ChannelActionsMenu({
  channelId,
  channelName,
  withNotificationLevel,
  membersRef,
  settingsRef,
  leave,
}: ChannelActionsMenuProps) {
  const t = useTranslations('channel');
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The dialog chosen in the menu; it opens once the menu has let go of the focus.
  const chosenRef = useRef<RefObject<DialogOpener | null>>(null);

  if (!withNotificationLevel && !membersRef && !settingsRef && !leave) return null;

  const choose = (openRef: RefObject<DialogOpener | null>) => () => {
    chosenRef.current = openRef;
  };

  return (
    <Dropdown>
      <DropdownTrigger>
        <Button
          ref={triggerRef}
          type="button"
          variant="secondary"
          size="icon"
          className="size-11 desktop-s:hidden"
          aria-label={t('view.more')}
        >
          <Ellipsis className="size-5" aria-hidden />
        </Button>
      </DropdownTrigger>
      <DropdownContent
        align="end"
        // A phone held sideways is lower than the menu: it scrolls.
        className="max-h-(--radix-dropdown-menu-content-available-height) w-64 overflow-y-auto"
        onCloseAutoFocus={(event) => {
          const chosen = chosenRef.current;
          if (!chosen) return;
          chosenRef.current = null;
          event.preventDefault();
          // The dialog opens with the focus here and returns it here.
          triggerRef.current?.focus();
          chosen.current?.(triggerRef.current);
        }}
      >
        {withNotificationLevel ? (
          <LevelSection channelId={channelId} channelName={channelName} />
        ) : null}
        {membersRef ? (
          <DropdownItem className={ITEM_CLASS} onSelect={choose(membersRef)}>
            <Users className="size-4" aria-hidden />
            {t('members')}
          </DropdownItem>
        ) : null}
        {settingsRef ? (
          <DropdownItem className={ITEM_CLASS} onSelect={choose(settingsRef)}>
            <Settings className="size-4" aria-hidden />
            {t('settings.open')}
          </DropdownItem>
        ) : null}
        {leave ? (
          <>
            {membersRef || settingsRef ? <DropdownSeparator /> : null}
            <DropdownItem danger className={ITEM_CLASS} onSelect={choose(leave.openRef)}>
              <LogOut className="size-4" aria-hidden />
              {t(leave.kind === 'group' ? 'leaveGroup.button' : 'leave.button')}
            </DropdownItem>
          </>
        ) : null}
      </DropdownContent>
    </Dropdown>
  );
}

function LevelSection({ channelId, channelName }: { channelId: string; channelName: string }) {
  const t = useTranslations('channel.notificationLevel');
  const control = useNotificationLevelControl(channelId, channelName);

  if (!control.available) return null;

  return (
    <>
      <DropdownLabel>{t('title')}</DropdownLabel>
      <NotificationLevelItems control={control} itemClassName={ITEM_CLASS} />
      <DropdownSeparator />
    </>
  );
}
