'use client';

import { useTranslations } from 'next-intl';
import { type SyntheticEvent, useState } from 'react';
import type { AdminAuditParams } from '@/shared/api';
import { Alert, Button, Field, Input, Select, Typography } from '@/shared/ui';
import { type AuditFilterDraft, EMPTY_FILTERS, filtersToParams } from '../model/audit-filters';

const ACTOR_KINDS = ['USER', 'CLI', 'SYSTEM'] as const;

interface AuditFiltersBarProps {
  onApply: (params: AdminAuditParams) => void;
  disabled?: boolean;
}

/**
 * The journal's filter form (UL-546): applies explicitly — the api query only changes
 * on Apply, so typing never re-queries half-filled filters. Reset clears everything.
 */
export function AuditFiltersBar({ onApply, disabled = false }: AuditFiltersBarProps) {
  const t = useTranslations('admin.journal');
  const [draft, setDraft] = useState<AuditFilterDraft>(EMPTY_FILTERS);
  const [error, setError] = useState<string>();

  const patch = (part: Partial<AuditFilterDraft>) => {
    setDraft((previous) => ({ ...previous, ...part }));
    setError(undefined);
  };

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = filtersToParams(draft);
    if (!result.ok) {
      setError(result.error === 'actor' ? t('filters.actorInvalid') : t('filters.periodInvalid'));
      return;
    }
    setError(undefined);
    onApply(result.params);
  };

  const reset = () => {
    setDraft(EMPTY_FILTERS);
    setError(undefined);
    onApply({});
  };

  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4"
    >
      <Typography size="body-s" weight="700">
        {t('filters.title')}
      </Typography>
      {error ? <Alert palette="danger" title={t('filters.invalid')} description={error} /> : null}
      <div className="grid grid-cols-1 gap-3 desktop-s:grid-cols-3">
        <Field label={t('filters.actorKind')}>
          <Select
            options={[
              { value: '', label: t('filters.all') },
              ...ACTOR_KINDS.map((kind) => ({ value: kind, label: kind })),
            ]}
            value={[draft.actorKind]}
            onValueChange={([actorKind]) => {
              patch({ actorKind: actorKind ?? '' });
            }}
            disabled={disabled}
          />
        </Field>
        <Field label={t('filters.actor')}>
          <Input
            value={draft.actor}
            onChange={(event) => {
              patch({ actor: event.target.value });
            }}
            placeholder={t('filters.actorPlaceholder')}
            disabled={disabled}
            className="font-mono"
          />
        </Field>
        <Field label={t('filters.action')}>
          <Input
            value={draft.action}
            onChange={(event) => {
              patch({ action: event.target.value });
            }}
            placeholder={t('filters.actionPlaceholder')}
            disabled={disabled}
            className="font-mono"
          />
        </Field>
        <Field label={t('filters.targetType')}>
          <Input
            value={draft.targetType}
            onChange={(event) => {
              patch({ targetType: event.target.value });
            }}
            placeholder={t('filters.targetTypePlaceholder')}
            disabled={disabled}
            className="font-mono"
          />
        </Field>
        <Field label={t('filters.targetId')}>
          <Input
            value={draft.targetId}
            onChange={(event) => {
              patch({ targetId: event.target.value });
            }}
            placeholder={t('filters.targetIdPlaceholder')}
            disabled={disabled || draft.targetType.trim() === ''}
            className="font-mono"
          />
        </Field>
        <div className="grid grid-cols-2 gap-3 desktop-s:col-span-3">
          <Field label={t('filters.from')}>
            <Input
              type="datetime-local"
              value={draft.from}
              onChange={(event) => {
                patch({ from: event.target.value });
              }}
              disabled={disabled}
            />
          </Field>
          <Field label={t('filters.to')}>
            <Input
              type="datetime-local"
              value={draft.to}
              onChange={(event) => {
                patch({ to: event.target.value });
              }}
              disabled={disabled}
            />
          </Field>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" size="s" disabled={disabled}>
          {t('filters.apply')}
        </Button>
        <Button type="button" variant="secondary" size="s" onClick={reset} disabled={disabled}>
          {t('filters.reset')}
        </Button>
      </div>
    </form>
  );
}
