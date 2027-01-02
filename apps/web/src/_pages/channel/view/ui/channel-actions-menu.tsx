'use client';

import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Ellipsis, LogOut, Settings, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
} from '@/shared/ui';
import { CatchUpItem } from './catch-up-button';
import { NotificationLevelItems, useNotificationLevelControl } from './notification-level-menu';
import { type DialogOpener, isShown, returnFocus } from './use-external-open';

const ITEM_CLASS = 'h-11 text-body-s';
/** `desktop-s` of the design tokens. */
const WIDE_QUERY = '(min-width: 1024px)';

function subscribeToWidth(onChange: () => void) {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener('change', onChange);
  return () => {
    query.removeEventListener('change', onChange);
  };
}

/**
 * An item the wide header has a button for is left out of the menu there, not hidden by CSS:
 * Radix's typeahead picks a hidden item too, and then moves the focus nowhere. The menu's content
 * is rendered only once it is opened, so the server renders none of it.
 */
function useIsWide(): boolean {
  return useSyncExternalStore(
    subscribeToWidth,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => false,
  );
}

interface ChannelActionsMenuProps {
  channelId: string;
  channelName: string;
  /** A project channel: the notification level is the member's to choose. */
  withNotificationLevel: boolean;
  catchUpRef?: RefObject<DialogOpener | null>;
  /** Whether AI is offered. An open menu keeps what it opened with, so that no item moves. */
  isCatchUpOffered: boolean;
  membersRef?: RefObject<DialogOpener | null>;
  settingsRef?: RefObject<DialogOpener | null>;
  leave?: { openRef: RefObject<DialogOpener | null>; kind: 'channel' | 'group' };
}

/**
 * The channel actions that do not fit the one-row header. On a narrow screen: all but the call and
 * the pins (UL-853). From `desktop-s` up only the rarer ones, Members, Settings and Leave channel
 * (UL-1081), and no `⋯` for a group, which has none of them there. Key it by `channelId`.
 */
export function ChannelActionsMenu({
  channelId,
  channelName,
  withNotificationLevel,
  catchUpRef,
  isCatchUpOffered,
  membersRef,
  settingsRef,
  leave,
}: ChannelActionsMenuProps) {
  const t = useTranslations('channel');
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The dialog chosen in the menu; it opens once the menu has let go of the focus.
  const chosenRef = useRef<RefObject<DialogOpener | null>>(null);
  const [open, setOpen] = useState(false);
  const [hasCatchUp, setHasCatchUp] = useState(false);
  const isWide = useIsWide();

  // From `desktop-s` up: a group keeps its Leave button, so its menu would be empty.
  const hasWideItems = Boolean(membersRef ?? settingsRef);

  // A window that grows past the breakpoint may hide `⋯`: its menu goes with it.
  useEffect(() => {
    if (!open) return undefined;
    const closeIfHidden = () => {
      if (triggerRef.current && !isShown(triggerRef.current)) setOpen(false);
    };
    window.addEventListener('resize', closeIfHidden);
    return () => {
      window.removeEventListener('resize', closeIfHidden);
    };
  }, [open]);

  if (!withNotificationLevel && !membersRef && !settingsRef && !leave) return null;

  const choose = (openRef: RefObject<DialogOpener | null>) => () => {
    chosenRef.current = openRef;
  };

  return (
    <Dropdown
      open={open}
      onOpenChange={(next) => {
        if (next) setHasCatchUp(isCatchUpOffered);
        setOpen(next);
      }}
    >
      <DropdownTrigger>
        <Button
          ref={triggerRef}
          type="button"
          variant="secondary"
          size="icon"
          className={cn('max-desktop-s:size-11', !hasWideItems && 'desktop-s:hidden')}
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
          const trigger = triggerRef.current;
          if (!trigger || (!chosen && isShown(trigger))) return;
          chosenRef.current = null;
          event.preventDefault();
          // The dialog opens with the focus here and returns it here.
          returnFocus(trigger);
          chosen?.current?.(trigger);
        }}
      >
        {catchUpRef && hasCatchUp && !isWide ? (
          <CatchUpItem channelId={channelId} className={ITEM_CLASS} onSelect={choose(catchUpRef)} />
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
        {/* Last: its height follows its request, and nothing below it can move (UL-836). */}
        {withNotificationLevel && !isWide ? (
          <LevelSection channelId={channelId} channelName={channelName} />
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
      <DropdownSeparator />
      <DropdownLabel>{t('title')}</DropdownLabel>
      <NotificationLevelItems control={control} itemClassName={ITEM_CLASS} />
    </>
  );
}
