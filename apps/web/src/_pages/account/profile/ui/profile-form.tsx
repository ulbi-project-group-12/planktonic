'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { Controller, useForm, type FieldError } from 'react-hook-form';
import { z } from 'zod';
import { useApplyProfileLocale } from '@/features/locale-switch';
import { getApiIssues, getSessionGeneration, isApiError, useApiErrorText } from '@/shared/api';
import { DEFAULT_LOCALE, isLocale, LOCALES } from '@/shared/i18n';
import { Alert, Avatar, Button, Field, Input, Select } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useUpdateProfile, type ProfileMe } from '../api/profile';
import { TIMEZONE_OPTIONS, getBrowserTimeZone } from '../model/timezones';

type ValidationKey = 'nameRequired' | 'nameLength' | 'nameTooLong' | 'timeZoneRequired';

// Client-side validation only; the API re-checks against the contract. Each message is a key of
// `account.profile.form.validation`, translated when shown. The name limits repeat
// RegisterRequestSchema (2–15 after trimming): a name the registration form refuses must not be
// reachable through the profile.
const ProfileFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'nameRequired' satisfies ValidationKey)
    .min(2, 'nameLength' satisfies ValidationKey)
    .max(15, 'nameTooLong' satisfies ValidationKey),
  tz: z.string().min(1, 'timeZoneRequired' satisfies ValidationKey),
  locale: z.enum(LOCALES),
});
type ProfileFormValues = z.infer<typeof ProfileFormSchema>;

const FIELDS: readonly (keyof ProfileFormValues)[] = ['name', 'tz', 'locale'];

export function ProfileForm({ initial }: { initial: ProfileMe }) {
  const t = useTranslations('account.profile.form');
  const tCommon = useTranslations('common');
  const tLanguage = useTranslations('common.localeSwitcher.names');
  const currentLocale = useLocale();
  const applyLocale = useApplyProfileLocale();
  const updateProfile = useUpdateProfile();
  const [submitError, setSubmitError] = useState<string>();
  const {
    register,
    control,
    handleSubmit,
    setError,
    watch,
    reset,
    formState: { errors, isDirty },
  } = useForm<ProfileFormValues>({
    resolver: zodResolver(ProfileFormSchema),
    // Mounted only once the profile is loaded (the page gates on isPending), so these are real
    // server values. `values` (not `defaultValues`) keeps the form in step with the me cache: a
    // refetch that brings a name changed elsewhere updates the untouched fields, so a later save
    // does not send the stale one back. Fields the user has edited keep their input.
    // An account without a saved language (UL-451) starts from the one on screen.
    values: {
      name: initial.name,
      tz: initial.tz ?? getBrowserTimeZone(),
      locale: initial.locale ?? (isLocale(currentLocale) ? currentLocale : DEFAULT_LOCALE),
    },
    resetOptions: { keepDirtyValues: true },
  });

  const apiErrorText = useApiErrorText();

  const onSubmit = handleSubmit(async (values) => {
    setSubmitError(undefined);
    try {
      // The saved answer becomes the new baseline: the submit goes disabled again. A plain
      // reset() inherits resetOptions and would leave the saved fields marked as edited, so
      // the next refetch could no longer update them.
      const generation = getSessionGeneration();
      const saved = await updateProfile.mutateAsync({ data: values });
      // Signed out (or in as someone else) while saving: this was the previous account's profile.
      if (generation !== getSessionGeneration()) return;
      reset(
        { name: saved.name, tz: saved.tz, locale: saved.locale ?? values.locale },
        { keepDirtyValues: false },
      );
      // A new language takes effect at once: the page re-renders in it.
      applyLocale(saved.locale);
      toast({ title: t('saved') });
    } catch (error) {
      if (isApiError(error)) {
        let recognised = false;
        for (const issue of getApiIssues(error)) {
          const field = FIELDS.find((name) => name === issue.path);
          if (!field) continue;
          setError(
            field,
            { type: 'server', message: apiErrorText(issue) },
            { shouldFocus: !recognised },
          );
          recognised = true;
        }
        if (!recognised) {
          setSubmitError(apiErrorText({ code: 'server.internal' }));
        }
        return;
      }
      setSubmitError(tCommon('errors.network'));
    }
  });

  // A server issue arrives translated; a client one carries its key.
  const errorText = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    return error.type === 'server'
      ? error.message
      : t(`validation.${error.message as ValidationKey}`);
  };

  return (
    <form method="post" onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
      {submitError ? (
        <Alert palette="danger" title={t('saveFailed')} description={submitError} />
      ) : null}

      {/* Live preview: empty input would render blank initials, so fall back to the name. */}
      <Avatar name={watch('name') || initial.name} size="l" />

      {/* Fields lock while saving so the post-submit reset cannot clobber in-flight edits. */}
      <Field
        label={<span className="text-fg-secondary">{t('name')}</span>}
        error={errorText(errors.name)}
      >
        <Input
          type="text"
          autoComplete="name"
          aria-required
          autoFocus
          className="px-3.5"
          disabled={updateProfile.isPending}
          {...register('name')}
        />
      </Field>

      <Controller
        name="tz"
        control={control}
        render={({ field }) => (
          <Field
            label={<span className="text-fg-secondary">{t('timeZone')}</span>}
            error={errorText(errors.tz)}
          >
            <Select
              searchable
              options={TIMEZONE_OPTIONS}
              aria-label={t('timeZone')}
              disabled={updateProfile.isPending}
              value={field.value ? [field.value] : []}
              onValueChange={(values) => {
                field.onChange(values[0]);
              }}
            />
          </Field>
        )}
      />

      <Controller
        name="locale"
        control={control}
        render={({ field }) => (
          <Field
            label={<span className="text-fg-secondary">{t('language')}</span>}
            hint={t('languageHint')}
            error={errorText(errors.locale)}
          >
            <Select
              options={LOCALES.map((locale) => ({ value: locale, label: tLanguage(locale) }))}
              aria-label={t('language')}
              disabled={updateProfile.isPending}
              value={[field.value]}
              onValueChange={(values) => {
                const [locale] = values;
                if (isLocale(locale)) field.onChange(locale);
              }}
            />
          </Field>
        )}
      />

      <Button
        type="submit"
        size="l"
        loading={updateProfile.isPending}
        disabled={!isDirty}
        fullWidth
      >
        {tCommon('actions.save')}
      </Button>
    </form>
  );
}
