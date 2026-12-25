'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  Controller,
  type FieldError,
  type FieldPath,
  useFieldArray,
  useForm,
} from 'react-hook-form';
import {
  isDaylightSavingRiskTime,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
  STANDUP_WEEKDAYS,
} from '@app/contracts';
import { useStandupSettings, useUpdateStandupSettings } from '@/entities/standup';
import {
  getApiIssues,
  hasApiStatus,
  type StandupGetSettings200,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { getBrowserTimeZone, observesDaylightSaving, TIMEZONE_OPTIONS } from '@/shared/i18n';
import {
  Alert,
  Button,
  Checkbox,
  Field,
  Input,
  Select,
  Spinner,
  Switch,
  Typography,
} from '@/shared/ui';
import {
  type StandupFormValues,
  standupFormSchema,
  type StandupValidationKey,
  toFormValues,
  toRequest,
} from '../model/form-schema';

/** A field path of the form, as the api names it in `issues[].path` (`questions.0.text`). */
function isFormPath(path: string): path is FieldPath<StandupFormValues> {
  return /^(?:channelId|localTime|days|tz|enabled|questions(?:\.\d+\.text)?)$/.test(path);
}

interface StandupSettingsProps {
  workspaceSlug: string;
  projectKey: string;
  /** Shown under the form once the settings are loaded: the day history (UL-375). */
  children?: ReactNode;
}

const columnClass = 'mx-auto flex w-full max-w-2xl flex-col gap-6 p-8';

/**
 * Standup page of a project (UL-370): schedule, time zone, channel and questions. Everybody in
 * the project sees the settings; only project and workspace admins change them (ADR-0002 §3).
 */
export function StandupSettings({ workspaceSlug, projectKey, children }: StandupSettingsProps) {
  const t = useTranslations('project.standups');
  const settings = useStandupSettings(workspaceSlug, projectKey);
  // Kept here, not in the form: the form remounts on every saved state.
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const back = routes.project(workspaceSlug, projectKey);

  if (settings.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </main>
    );
  }

  // A failed read in the background keeps the form and the typed text; a refusal closes it.
  if (
    settings.isError &&
    (settings.data === undefined ||
      hasApiStatus(settings.error, 403) ||
      hasApiStatus(settings.error, 404))
  ) {
    return (
      <main className={columnClass}>
        <Alert
          palette="danger"
          title={hasApiStatus(settings.error, 404) ? t('notFound') : t('loadFailed')}
        />
        <Link href={back}>{t('backToProject')}</Link>
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography color="text-secondary">{t('description')}</Typography>
      </div>
      {!settings.data.canManage && <Alert palette="info" title={t('readOnly')} />}
      {savedAt !== null && savedAt === settings.data.config?.updatedAt && (
        <Alert palette="success" title={t('saved')} role="status" />
      )}
      {/* Remounted on a new server state, so the form starts from what was saved. */}
      <StandupForm
        key={settings.data.config?.updatedAt ?? 'new'}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        settings={settings.data}
        onSaved={setSavedAt}
      />
      {children}
    </main>
  );
}

function StandupForm({
  workspaceSlug,
  projectKey,
  settings,
  onSaved,
}: StandupSettingsProps & {
  settings: StandupGetSettings200;
  onSaved: (updatedAt: string | null) => void;
}) {
  const t = useTranslations('project.standups');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const update = useUpdateStandupSettings(workspaceSlug, projectKey);
  // A 403 on save means the role went since the page loaded: the settings stay on screen, read-only,
  // with the refusal over them (the refetched settings say canManage: false as well).
  const forbidden = hasApiStatus(update.error, 403);
  const readOnly = !settings.canManage || forbidden;
  // While a save is in flight nothing can be edited: its answer remounts the form from what was
  // sent, and an edit made meanwhile would be dropped without a word.
  const locked = readOnly || update.isPending;

  // The api lists the project's active public channels (the only ones every member can read) and
  // the configured one, even once archived, so the field can still name it. A configured channel
  // the caller may not know is not listed and its id is null (UL-856).
  const channelOptions = useMemo(
    () =>
      settings.channels.map((channel) => ({
        value: channel.id,
        label:
          channel.archivedAt === null
            ? `# ${channel.name}`
            : t('channelArchived', { name: channel.name }),
      })),
    [settings.channels, t],
  );
  const configuredChannelArchived = settings.channels.some(
    (channel) => channel.id === settings.config?.channelId && channel.archivedAt !== null,
  );

  const configuredChannelId = settings.config?.channelId ?? '';
  const channelHidden = settings.config !== null && settings.config.channelId === null;

  // Read once per mount: the form is remounted on every saved state.
  const [defaultValues] = useState(() =>
    toFormValues(settings.config, {
      questions: [
        t('defaultQuestions.done'),
        t('defaultQuestions.plan'),
        t('defaultQuestions.blockers'),
      ],
      tz: getBrowserTimeZone(),
      channelId: '',
    }),
  );

  const {
    control,
    register,
    handleSubmit,
    watch,
    setError,
    resetField,
    setValue,
    formState: { errors, dirtyFields },
  } = useForm<StandupFormValues>({
    resolver: zodResolver(standupFormSchema),
    defaultValues,
  });
  // A later read may hide the channel, or show it, with nothing saved in between: the form is not
  // remounted then, and the field must not keep a channel the caller may no longer know.
  const channelChosen = dirtyFields.channelId === true;
  useEffect(() => {
    if (!channelChosen) resetField('channelId', { defaultValue: configuredChannelId });
  }, [channelChosen, configuredChannelId, resetField]);
  // The same for a channel chosen here and not saved yet: once it is off the list (archived,
  // closed), the choice is emptied, not swapped for the saved channel without a word.
  const [chosenId, setChosenId] = useState<string | null>(null);
  const choiceGone = chosenId !== null && !settings.channels.some(({ id }) => id === chosenId);
  useEffect(() => {
    if (choiceGone) setValue('channelId', '', { shouldDirty: true });
  }, [choiceGone, setValue]);
  const questions = useFieldArray({ control, name: 'questions' });
  const localTime = watch('localTime');
  const timeZone = watch('tz');

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    // The api's own refusal, already translated from its code.
    if (error.type === 'server') return error.message;
    const key = error.message as StandupValidationKey;
    if (key === 'questionTooLong') {
      return t('validation.questionTooLong', { max: STANDUP_QUESTION_MAX_LENGTH });
    }
    if (key === 'questionsTooMany') {
      return t('validation.questionsTooMany', { max: STANDUP_QUESTIONS_MAX });
    }
    return t(`validation.${key}`);
  };

  const onChange = () => {
    onSaved(null);
    if (update.isError) update.reset();
  };

  const channelHint = () => {
    if (choiceGone && channelOptions.length > 0) return t('channelGoneHint');
    if (configuredChannelArchived) return t('channelArchivedHint');
    if (channelOptions.length === 0) return t('noChannels');
    return channelHidden && !readOnly ? t('channelHiddenHint') : t('channelHint');
  };

  // A refusal the form shows next to its fields needs no banner on top.
  const saveFailed =
    update.isError &&
    !forbidden &&
    !getApiIssues(update.error).some((issue) => isFormPath(issue.path));

  return (
    <form
      className="flex w-full flex-col gap-6"
      noValidate
      onChange={onChange}
      onSubmit={handleSubmit((values) => {
        if (update.isPending || readOnly) return;
        update.mutate(
          { slug: workspaceSlug, key: projectKey, data: toRequest(values) },
          {
            onSuccess: (response) => {
              onSaved(response.config?.updatedAt ?? null);
            },
            onError: (error) => {
              for (const issue of getApiIssues(error)) {
                if (isFormPath(issue.path)) {
                  setError(issue.path, { type: 'server', message: errorText(issue) });
                }
              }
            },
          },
        );
      })}
    >
      {forbidden && (
        <Alert palette="danger" title={errorText({ code: 'standup.manage_forbidden' })} />
      )}
      {saveFailed && <Alert palette="danger" title={t('saveFailed')} />}

      <Controller
        name="enabled"
        control={control}
        render={({ field }) => (
          <Switch
            label={t('enabled')}
            checked={field.value}
            disabled={locked}
            onCheckedChange={(checked) => {
              field.onChange(checked);
              onChange();
            }}
          />
        )}
      />

      <Controller
        name="channelId"
        control={control}
        render={({ field }) => (
          <Field label={t('channel')} hint={channelHint()} error={fieldError(errors.channelId)}>
            <Select
              options={channelOptions}
              aria-label={t('channel')}
              placeholder={channelHidden && readOnly ? t('channelHidden') : t('channelPlaceholder')}
              disabled={locked}
              value={field.value ? [field.value] : []}
              onValueChange={(values) => {
                field.onChange(values[0] ?? '');
                setChosenId(values[0] ?? null);
                onChange();
              }}
            />
          </Field>
        )}
      />

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-caption font-medium">{t('days')}</legend>
        <Controller
          name="days"
          control={control}
          render={({ field }) => (
            <div className="flex flex-wrap gap-4">
              {STANDUP_WEEKDAYS.map((day) => (
                <Checkbox
                  key={day}
                  label={t(`weekdays.${String(day)}` as 'weekdays.1')}
                  checked={field.value.includes(day)}
                  disabled={locked}
                  onCheckedChange={(checked) => {
                    field.onChange(
                      checked
                        ? [...field.value, day].sort((a, b) => a - b)
                        : field.value.filter((value) => value !== day),
                    );
                    onChange();
                  }}
                />
              ))}
            </div>
          )}
        />
        {errors.days && (
          <Typography size="caption" color="danger" role="alert">
            {fieldError(errors.days as FieldError)}
          </Typography>
        )}
      </fieldset>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[160px_1fr]">
        <Field
          label={t('time')}
          hint={
            isDaylightSavingRiskTime(localTime) && observesDaylightSaving(timeZone)
              ? t('timeDaylightSaving')
              : undefined
          }
          error={fieldError(errors.localTime)}
        >
          <Input type="time" step={60} disabled={locked} {...register('localTime')} />
        </Field>
        <Controller
          name="tz"
          control={control}
          render={({ field }) => (
            <Field label={t('timeZone')} hint={t('timeZoneHint')} error={fieldError(errors.tz)}>
              <Select
                searchable
                options={TIMEZONE_OPTIONS}
                aria-label={t('timeZone')}
                disabled={locked}
                value={field.value ? [field.value] : []}
                onValueChange={(values) => {
                  field.onChange(values[0] ?? '');
                  onChange();
                }}
              />
            </Field>
          )}
        />
      </div>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-caption font-medium">{t('questions')}</legend>
        {questions.fields.map((question, index) => (
          <div key={question.id} className="flex items-start gap-2">
            <Field
              className="flex-1"
              label={<span className="sr-only">{t('questionLabel', { n: index + 1 })}</span>}
              error={fieldError(errors.questions?.[index]?.text)}
            >
              <Input
                disabled={locked}
                {...register(`questions.${String(index)}.text` as `questions.${number}.text`)}
              />
            </Field>
            {!readOnly && (
              <div className="flex gap-1">
                <Button
                  type="button"
                  variant="subtle"
                  size="icon"
                  aria-label={t('moveUp', { n: index + 1 })}
                  disabled={locked || index === 0}
                  onClick={() => {
                    questions.move(index, index - 1);
                    onChange();
                  }}
                >
                  <ArrowUp aria-hidden size={16} />
                </Button>
                <Button
                  type="button"
                  variant="subtle"
                  size="icon"
                  aria-label={t('moveDown', { n: index + 1 })}
                  disabled={locked || index === questions.fields.length - 1}
                  onClick={() => {
                    questions.move(index, index + 1);
                    onChange();
                  }}
                >
                  <ArrowDown aria-hidden size={16} />
                </Button>
                <Button
                  type="button"
                  variant="subtle"
                  size="icon"
                  aria-label={t('remove', { n: index + 1 })}
                  disabled={locked || questions.fields.length === 1}
                  onClick={() => {
                    questions.remove(index);
                    onChange();
                  }}
                >
                  <Trash2 aria-hidden size={16} />
                </Button>
              </div>
            )}
          </div>
        ))}
        {errors.questions?.root && (
          <Typography size="caption" color="danger" role="alert">
            {fieldError(errors.questions.root)}
          </Typography>
        )}
        {!readOnly && (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            disabled={locked || questions.fields.length >= STANDUP_QUESTIONS_MAX}
            onClick={() => {
              questions.append({ text: '' });
              onChange();
            }}
          >
            <Plus aria-hidden size={16} />
            {t('addQuestion')}
          </Button>
        )}
      </fieldset>

      {!readOnly && (
        <div className="flex justify-end">
          <Button type="submit" loading={update.isPending} disabled={update.isPending}>
            {tCommon('actions.save')}
          </Button>
        </div>
      )}
    </form>
  );
}
