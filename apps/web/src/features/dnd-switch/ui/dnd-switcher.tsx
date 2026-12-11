'use client';

import { useState } from 'react';
import { Bell, BellOff, CalendarClock, Clock, Sunrise } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { DND_MAX_DURATION_MS } from '@app/contracts';
import { cn } from '@/shared/lib';
import { getApiIssues, useApiErrorText, useAuthMe } from '@/shared/api';
import {
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownTrigger,
  Field,
  Input,
  Modal,
  Typography,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useClearDnd, useDndStatus, useSetDnd } from '../api/dnd';
import { activeUntil, isoToWallTime, isSameDayIn, wallTimeToIso } from '../model/dnd-time';
import { useNow } from '../model/use-now';

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * "Do not disturb" in the header (UL-351): switch it on for an hour, until morning or until a
 * time, and off. The end is shown in the profile's zone, the one "until morning" is counted in.
 */
export function DndSwitcher({ className }: { className?: string }) {
  const t = useTranslations('layout.dnd');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const me = useAuthMe();
  const tz = me.data?.tz ?? browserZone();
  const status = useDndStatus();
  const setDnd = useSetDnd();
  const clearDnd = useClearDnd();
  const now = useNow();
  const until = activeUntil(status.data?.until, now);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [wallTime, setWallTime] = useState('');
  const [fieldError, setFieldError] = useState<string>();

  const formatEnd = (end: Date) =>
    isSameDayIn(end, now, tz)
      ? format.dateTime(end, { hour: 'numeric', minute: '2-digit', timeZone: tz })
      : format.dateTime(end, {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          hour: 'numeric',
          minute: '2-digit',
          timeZone: tz,
        });
  const endLabel = until ? formatEnd(until) : undefined;

  const failed = () => {
    toast({ palette: 'danger', title: t('saveFailed') });
  };

  const openDialog = () => {
    // One hour ahead as a starting point, in the zone the field is read in.
    setWallTime(isoToWallTime(new Date(now.getTime() + 60 * 60 * 1000), tz));
    setFieldError(undefined);
    setDialogOpen(true);
  };

  const submitTime = () => {
    const iso = wallTimeToIso(wallTime, tz);
    if (!iso) {
      setFieldError(errorText({ code: 'validation.required' }));
      return;
    }
    setDnd.mutate(
      { data: { preset: 'until', until: iso } },
      {
        onSuccess: () => {
          setDialogOpen(false);
        },
        onError: (error) => {
          const issue = getApiIssues(error).find((item) => item.path === 'until');
          if (issue) setFieldError(errorText(issue));
          else failed();
        },
      },
    );
  };

  const busy = setDnd.isPending || clearDnd.isPending;
  const Icon = until ? BellOff : Bell;

  return (
    <>
      <Dropdown>
        <DropdownTrigger>
          <Button
            variant="secondary"
            size={endLabel ? 'm' : 'icon'}
            className={cn(endLabel && 'gap-1.5 px-2.5', className)}
            aria-label={endLabel ? t('triggerActive', { time: endLabel }) : t('trigger')}
            disabled={status.isPending}
          >
            <Icon className={cn('size-5', until && 'text-brand-primary')} />
            {endLabel ? (
              <span className="hidden text-body-s desktop-s:inline" aria-hidden>
                {t('untilShort', { time: endLabel })}
              </span>
            ) : null}
          </Button>
        </DropdownTrigger>
        <DropdownContent align="end" className="w-64">
          {endLabel ? (
            <>
              <DropdownLabel className="normal-case tracking-normal">
                {t('activeUntil', { time: endLabel })}
              </DropdownLabel>
              <DropdownItem
                disabled={busy}
                onClick={() => {
                  clearDnd.mutate(undefined, { onError: failed });
                }}
              >
                <Bell className="size-4" />
                {t('turnOff')}
              </DropdownItem>
              <DropdownSeparator />
            </>
          ) : null}
          <DropdownLabel>{endLabel ? t('change') : t('title')}</DropdownLabel>
          <DropdownItem
            disabled={busy}
            onClick={() => {
              setDnd.mutate({ data: { preset: 'hour' } }, { onError: failed });
            }}
          >
            <Clock className="size-4" />
            {t('forHour')}
          </DropdownItem>
          <DropdownItem
            disabled={busy}
            onClick={() => {
              setDnd.mutate({ data: { preset: 'morning' } }, { onError: failed });
            }}
          >
            <Sunrise className="size-4" />
            {t('untilMorning')}
          </DropdownItem>
          <DropdownItem disabled={busy} onClick={openDialog}>
            <CalendarClock className="size-4" />
            {t('untilTime')}
          </DropdownItem>
          <DropdownSeparator />
          <Typography as="p" size="caption" color="text-muted" className="px-2 py-1.5">
            {t('hint')}
          </Typography>
        </DropdownContent>
      </Dropdown>

      <Modal
        isShown={dialogOpen}
        size="s"
        title={t('dialogTitle')}
        onClose={() => {
          setDialogOpen(false);
        }}
        primaryAction={{ label: t('turnOn'), disabled: setDnd.isPending, onClick: submitTime }}
        secondaryAction={{
          label: t('cancel'),
          onClick: () => {
            setDialogOpen(false);
          },
        }}
      >
        <Field label={t('timeLabel')} hint={t('timeHint', { tz })} error={fieldError}>
          <Input
            type="datetime-local"
            value={wallTime}
            min={isoToWallTime(now, tz)}
            max={isoToWallTime(new Date(now.getTime() + DND_MAX_DURATION_MS), tz)}
            onChange={(event) => {
              setWallTime(event.target.value);
              setFieldError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submitTime();
              }
            }}
          />
        </Field>
      </Modal>
    </>
  );
}
