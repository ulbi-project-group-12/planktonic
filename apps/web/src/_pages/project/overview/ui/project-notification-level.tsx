'use client';

import { useId, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NOTIFICATION_LEVELS, type NotificationLevel } from '@app/contracts';
import { cn } from '@/shared/lib';
import {
  getProjectNotificationLevelGetQueryKey,
  hasApiStatus,
  useApiErrorText,
  useUnconfirmed,
} from '@/shared/api';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  Typography,
  useIsConcealed,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  useIsChangingProjectLevel,
  useProjectNotificationLevel,
  useSetProjectNotificationLevel,
} from '../model/notification-level';

const LEVEL_KEYS = { ALL: 'all', MENTIONS: 'mentions', NONE: 'none' } as const;

const itemClass = 'max-desktop-s:h-11 max-desktop-s:text-body-s';

/**
 * Which notifications the project's channels send the current user when they have no level of
 * their own (UL-349). The page is centred, so the block keeps its height while the level loads,
 * fails or is refused: nothing above it moves (UL-836). A level that no read has confirmed since a
 * reconnect is not shown (UL-1127).
 */
export function ProjectNotificationLevel({
  workspaceSlug,
  projectKey,
  projectName,
}: {
  workspaceSlug: string;
  projectKey: string;
  /** Names the project in the error, which may arrive after another one was opened. */
  projectName: string;
}) {
  const t = useTranslations('project.overview.notificationLevel');
  const errorText = useApiErrorText();
  const hintId = useId();
  const query = useProjectNotificationLevel(workspaceSlug, projectKey);
  const { changing, isChanging, isAwaited } = useIsChangingProjectLevel(workspaceSlug, projectKey);
  const save = useSetProjectNotificationLevel(workspaceSlug, projectKey, (error) => {
    toast({
      palette: 'danger',
      title: t('saveFailed', { project: projectName }),
      description: errorText(error),
    });
  });

  const { isHidden, isFailed } = useUnconfirmed([
    getProjectNotificationLevelGetQueryKey(workspaceSlug, projectKey),
  ]);
  // `null`: nothing is set and the default applies.
  const chosen = isHidden
    ? undefined
    : query.data && (query.data.source === 'PROJECT' ? query.data.level : null);
  const isKnown = chosen !== undefined;
  /** What the open menu is for: the levels, or Retry. */
  const [openFor, setOpenFor] = useState<'levels' | 'retry' | null>(null);
  const menu = isKnown ? 'levels' : 'retry';
  // It closes when that changes: a press meant for Retry must not land on a level.
  if ((useIsConcealed() || openFor !== menu) && openFor !== null) setOpenFor(null);
  const label = (option: NotificationLevel | null) =>
    t(option === null ? 'default' : LEVEL_KEYS[option]);
  // What the control shows; empty while the level loads.
  const failed = !isKnown && !query.isPending && (!isHidden || isFailed);
  const shown = !isKnown ? failed && t('loadFailed') : label(chosen);
  // Not the user's to see (an impersonation session), or the project is gone.
  const refused = hasApiStatus(query.error, 403) || hasApiStatus(query.error, 404);

  return (
    <div className={cn('flex flex-col gap-1.5', refused && 'invisible')}>
      <Typography as="p" size="caption" className="font-medium">
        {t('title')}
      </Typography>
      <Dropdown
        open={openFor !== null}
        onOpenChange={(isOpen) => {
          setOpenFor(isOpen ? menu : null);
        }}
      >
        <DropdownTrigger>
          <Button
            type="button"
            variant="secondary"
            className="w-full max-w-72 justify-between"
            aria-label={shown ? t('trigger', { level: shown }) : t('title')}
            aria-describedby={hintId}
            disabled={query.isPending}
          >
            <span className="truncate">{shown}</span>
            <ChevronDown className="size-4 shrink-0" aria-hidden />
          </Button>
        </DropdownTrigger>
        <DropdownContent align="start" className="w-(--radix-dropdown-menu-trigger-width)">
          {!isKnown ? (
            <DropdownItem
              className={itemClass}
              onSelect={() => {
                if (!isAwaited()) void query.refetch();
              }}
            >
              {t('retry')}
            </DropdownItem>
          ) : (
            [null, ...NOTIFICATION_LEVELS].map((option) => (
              <DropdownItem
                key={option ?? 'default'}
                className={itemClass}
                role="menuitemradio"
                aria-checked={option === chosen}
                disabled={changing}
                onSelect={() => {
                  if (option !== chosen && !isChanging()) save.mutate({ level: option });
                }}
              >
                <span className="flex size-3.5 items-center justify-center" aria-hidden>
                  {option === chosen ? <Check className="size-3.5" /> : null}
                </span>
                {label(option)}
              </DropdownItem>
            ))
          )}
        </DropdownContent>
      </Dropdown>
      <Typography id={hintId} as="p" size="caption" color="text-secondary">
        {t('hint')}
      </Typography>
    </div>
  );
}
