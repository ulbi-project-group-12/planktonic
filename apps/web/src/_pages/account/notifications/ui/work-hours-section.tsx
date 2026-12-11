'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkHours } from '@app/contracts';
import { getApiIssues, useApiErrorText, useAuthMe } from '@/shared/api';
import { Alert, Button, Checkbox, Field, Input, Skeleton, Switch, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useSaveWorkHours, useWorkHours } from '../api/work-hours';
import {
  toForm,
  toggleDay,
  toRequest,
  validate,
  WEEKDAYS,
  type WorkHoursForm,
} from '../model/work-hours-form';

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "Working hours" (UL-352): days and wall times read in the profile's zone. */
export function WorkHoursSection() {
  const t = useTranslations('account.notifications.workHours');
  const tCommon = useTranslations('common');
  const stored = useWorkHours();
  const me = useAuthMe();
  const tz = me.data?.tz ?? browserZone();

  return (
    <section className="flex flex-col gap-4" aria-labelledby="work-hours-title">
      <div className="flex flex-col gap-1">
        <Typography as="h2" size="h5" id="work-hours-title">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('hint', { tz })}
        </Typography>
      </div>
      {stored.isPending ? (
        <div className="flex flex-col gap-3" aria-label={t('loading')}>
          <Skeleton className="h-6 w-64" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : stored.data ? (
        // Mounted once per page: saving with the switch off keeps the hours on screen, so turning
        // it on again restores them, and a background refetch does not drop unsaved edits.
        <WorkHoursEditor initial={stored.data.workHours} />
      ) : (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void stored.refetch();
            },
          }}
        />
      )}
    </section>
  );
}

function WorkHoursEditor({ initial }: { initial: WorkHours | null }) {
  const t = useTranslations('account.notifications.workHours');
  const errorText = useApiErrorText();
  const save = useSaveWorkHours();
  const [form, setForm] = useState<WorkHoursForm>(() => toForm(initial));
  const [error, setError] = useState<string>();

  const update = (patch: Partial<WorkHoursForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setError(undefined);
  };

  const submit = () => {
    const invalid = validate(form);
    if (invalid) {
      setError(t(invalid));
      return;
    }
    save.mutate(
      { data: toRequest(form) },
      {
        onSuccess: () => {
          toast({ palette: 'success', title: t('saved') });
        },
        onError: (cause) => {
          const issue = getApiIssues(cause)[0];
          if (issue) setError(errorText(issue));
          else toast({ palette: 'danger', title: t('saveFailed') });
        },
      },
    );
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Switch
        label={t('enabled')}
        checked={form.enabled}
        onCheckedChange={(enabled) => {
          update({ enabled });
        }}
      />
      <fieldset className="flex flex-col gap-2" disabled={!form.enabled}>
        <legend className="mb-2 text-body-s font-medium text-fg-primary">{t('days')}</legend>
        <div className="flex flex-wrap gap-4">
          {WEEKDAYS.map((day) => (
            <Checkbox
              key={day}
              label={t(`weekday.${String(day)}` as 'weekday.1')}
              checked={form.days.includes(day)}
              disabled={!form.enabled}
              onCheckedChange={() => {
                update({ days: toggleDay(form.days, day) });
              }}
            />
          ))}
        </div>
      </fieldset>
      <div className="flex gap-4">
        <Field label={t('start')} disabled={!form.enabled} className="flex-1">
          <Input
            type="time"
            required
            value={form.start}
            onChange={(event) => {
              update({ start: event.target.value });
            }}
          />
        </Field>
        <Field label={t('end')} disabled={!form.enabled} className="flex-1">
          <Input
            type="time"
            required
            value={form.end}
            onChange={(event) => {
              update({ end: event.target.value });
            }}
          />
        </Field>
      </div>
      {error ? (
        <Typography as="p" size="caption" color="danger" role="alert">
          {error}
        </Typography>
      ) : null}
      <div>
        <Button type="submit" disabled={save.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
