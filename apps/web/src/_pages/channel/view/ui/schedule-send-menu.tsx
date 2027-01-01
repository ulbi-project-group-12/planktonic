'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { CalendarClock, ChevronDown } from 'lucide-react';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
  Tooltip,
} from '@/shared/ui';
import {
  browserTimeZone,
  type SchedulePreset,
  schedulePresetTime,
} from '../model/scheduled-messages';
import { ScheduleTimeDialog } from './schedule-time-dialog';

const PRESETS: SchedulePreset[] = ['in1Hour', 'tomorrowMorning', 'mondayMorning'];

interface ScheduleSendMenuProps {
  disabled: boolean;
  /** Why it is off, shown on hover and focus; only for a reason the author can act on. */
  disabledReason?: string;
  pending: boolean;
  /** The channel is not confirmed since a reconnect: an open dialog stays and says so. */
  isWaiting: boolean;
  error?: string;
  /** Resolves once the message is scheduled; the custom-time dialog then closes. */
  onSchedule: (sendAt: Date) => Promise<boolean>;
}

/** The menu at the send button (UL-201): ready-made times, or a custom one. */
export function ScheduleSendMenu({
  disabled,
  disabledReason,
  pending,
  isWaiting,
  error,
  onSchedule,
}: ScheduleSendMenuProps) {
  const t = useTranslations('chat.schedule');
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  // The presets are computed when the menu opens, so "in 1 hour" means an hour from that moment.
  const [now, setNow] = useState<Date | null>(null);
  // For good: it must not open by itself when the channel is back, with the times of before.
  if (isWaiting && open) setOpen(false);

  if (disabled && disabledReason !== undefined) {
    // A disabled button gets no pointer or focus events, so the tooltip hangs on a focusable wrapper.
    return (
      <Tooltip content={disabledReason}>
        <span tabIndex={0} className="inline-flex rounded-m" aria-label={disabledReason}>
          <Button
            type="button"
            size="l"
            variant="secondary"
            className="w-10 px-0"
            disabled
            aria-label={t('menu')}
          >
            <ChevronDown />
          </Button>
        </span>
      </Tooltip>
    );
  }

  return (
    <>
      <Dropdown
        open={open}
        onOpenChange={(next) => {
          if (next) setNow(new Date());
          setOpen(next);
        }}
      >
        <DropdownTrigger>
          <Button
            type="button"
            size="l"
            variant="secondary"
            className="w-10 px-0"
            disabled={disabled}
            aria-label={t('menu')}
          >
            <ChevronDown />
          </Button>
        </DropdownTrigger>
        <DropdownContent align="end">
          <DropdownLabel>{t('title')}</DropdownLabel>
          {(now === null ? [] : PRESETS).map((preset) => {
            const at = schedulePresetTime(preset, now ?? new Date(0));
            return (
              <DropdownItem
                key={preset}
                onSelect={() => {
                  void onSchedule(at);
                }}
              >
                <span>{t(`presets.${preset}`)}</span>
                <span className="ml-auto pl-4 text-fg-muted">
                  {format.dateTime(at, preset === 'in1Hour' ? 'time' : 'dateTime', {
                    timeZone: browserTimeZone(),
                  })}
                </span>
              </DropdownItem>
            );
          })}
          <DropdownSeparator />
          <DropdownItem
            onSelect={() => {
              setCustom(true);
            }}
          >
            <CalendarClock className="size-3.5 text-fg-muted" />
            {t('custom')}
          </DropdownItem>
        </DropdownContent>
      </Dropdown>
      <ScheduleTimeDialog
        isShown={custom}
        title={t('customTitle')}
        confirmLabel={pending ? t('scheduling') : t('confirm')}
        pending={pending}
        isWaiting={isWaiting}
        error={error}
        onConfirm={(sendAt) => {
          void onSchedule(sendAt).then((scheduled) => {
            if (scheduled) setCustom(false);
          });
        }}
        onClose={() => {
          setCustom(false);
        }}
      />
    </>
  );
}
