'use client';

import { useTranslations } from 'next-intl';
import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';
import { Checkbox, Input, Select, Switch, Textarea, Typography } from '@/shared/ui';
import { enumOptionsFor, type SettingDraft } from './setting-draft';

interface SettingControlProps {
  setting: SystemSetting;
  draft: SettingDraft;
  onChange: (draft: SettingDraft) => void;
  disabled?: boolean;
  invalid?: boolean;
  /** Wiring that `Field` clones in: the label's target and the hint/error ids. */
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}

/**
 * The editor for one draft kind (UL-546). Scalar types get their own atoms, a flat
 * `{flag: boolean}` object becomes a checkbox group, anything else falls back to a
 * JSON textarea — the api's zod schema is the final validator. `Field`'s id and aria
 * wiring goes to the element that takes the input, so the error is read with it.
 */
export function SettingControl({
  setting,
  draft,
  onChange,
  disabled = false,
  invalid = false,
  ...fieldProps
}: SettingControlProps) {
  const t = useTranslations('admin.settings');
  const status = invalid ? 'error' : 'default';

  switch (draft.kind) {
    case 'boolean':
      return (
        <Switch
          checked={draft.value}
          onCheckedChange={(value) => {
            onChange({ ...draft, value });
          }}
          disabled={disabled}
          aria-label={setting.key}
          {...fieldProps}
        />
      );
    case 'enum': {
      const options = (enumOptionsFor(setting) ?? []).map((value) => {
        const key = `options.${setting.key}.${value}` as Parameters<typeof t>[0];
        return { value, label: t.has(key) ? t(key) : value };
      });
      return (
        <Select
          options={options}
          value={[draft.value]}
          onValueChange={([value]) => {
            if (value !== undefined) onChange({ ...draft, value });
          }}
          disabled={disabled}
          aria-label={setting.key}
          {...fieldProps}
        />
      );
    }
    case 'number':
      return (
        <Input
          type="number"
          inputMode="numeric"
          value={draft.text}
          onChange={(event) => {
            onChange({ ...draft, text: event.target.value });
          }}
          disabled={disabled}
          status={status}
          aria-label={setting.key}
          {...fieldProps}
        />
      );
    case 'nullable-number':
    case 'nullable-string': {
      const isNumber = draft.kind === 'nullable-number';
      return (
        <div className="flex flex-col gap-2">
          <Input
            type={isNumber ? 'number' : 'text'}
            inputMode={isNumber ? 'numeric' : undefined}
            value={draft.text}
            onChange={(event) => {
              onChange({ ...draft, text: event.target.value });
            }}
            disabled={disabled || draft.unset}
            status={status}
            aria-label={setting.key}
            {...fieldProps}
          />
          <Checkbox
            checked={draft.unset}
            onCheckedChange={(unset) => {
              onChange({ ...draft, unset });
            }}
            disabled={disabled}
            label={t('unset')}
          />
        </div>
      );
    }
    case 'string':
      return (
        <Input
          value={draft.text}
          onChange={(event) => {
            onChange({ ...draft, text: event.target.value });
          }}
          disabled={disabled}
          status={status}
          aria-label={setting.key}
          {...fieldProps}
        />
      );
    case 'string-list':
      return (
        <Textarea
          value={draft.text}
          onChange={(event) => {
            onChange({ ...draft, text: event.target.value });
          }}
          disabled={disabled}
          status={status}
          rows={Math.min(6, Math.max(3, draft.text.split('\n').length + 1))}
          aria-label={setting.key}
          {...fieldProps}
        />
      );
    case 'bool-map':
      return (
        <div className="flex flex-col gap-2" role="group" aria-label={setting.key} {...fieldProps}>
          {Object.entries(draft.fields).map(([name, checked]) => (
            <Checkbox
              key={name}
              checked={checked}
              onCheckedChange={(next) => {
                onChange({ ...draft, fields: { ...draft.fields, [name]: next } });
              }}
              disabled={disabled}
              label={name}
            />
          ))}
        </div>
      );
    case 'json':
      return (
        <Textarea
          value={draft.text}
          onChange={(event) => {
            onChange({ ...draft, text: event.target.value });
          }}
          disabled={disabled}
          status={status}
          rows={Math.min(10, Math.max(3, draft.text.split('\n').length))}
          className="font-mono text-micro-s"
          aria-label={setting.key}
          {...fieldProps}
        />
      );
  }
}

/** Read-only rendering for env-locked and ENV-stored keys. */
export function SettingReadOnlyValue({ setting }: { setting: SystemSetting }) {
  const t = useTranslations('admin.settings');
  if (setting.secret) {
    return (
      <Typography size="body-s" color="text-secondary">
        {setting.isSet ? t('secretSet') : t('secretNotSet')}
      </Typography>
    );
  }
  if (setting.value === null || setting.value === undefined) {
    return (
      <Typography size="body-s" color="text-muted">
        —
      </Typography>
    );
  }
  const text = typeof setting.value === 'string' ? setting.value : JSON.stringify(setting.value);
  return (
    <Typography size="body-s" color="text-secondary" className="break-all">
      {text}
    </Typography>
  );
}
