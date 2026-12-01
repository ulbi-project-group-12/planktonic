'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  useForm,
  type FieldError,
  type UseFormGetValues,
  type UseFormSetError,
} from 'react-hook-form';
import { CHANNEL_DESCRIPTION_MAX_LENGTH, CHANNEL_NAME_MAX_LENGTH } from '@app/contracts';
import { useCreateChannel } from '@/entities/channel';
import { useProject } from '@/entities/project';
import {
  getApiIssues,
  hasApiStatus,
  isApiError,
  type ApiIssue,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Textarea, Typography } from '@/shared/ui';
import {
  channelFormSchema,
  type ChannelFormValues,
  type ChannelValidationKey,
} from '../model/form-schema';

interface CreateChannelFormProps {
  workspaceSlug: string;
  projectKey: string;
}

/**
 * Create-channel form (UL-178): name + description for a public channel of the project.
 * The create right is known upfront from the project details (`canCreateChannel`): without
 * it the submit is blocked — and the server 403 is still handled, since rights can change
 * between load and submit. Mirrors the create-project form's request bookkeeping.
 */
export function CreateChannelForm({ workspaceSlug, projectKey }: CreateChannelFormProps) {
  const router = useRouter();
  const t = useTranslations('channel');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const project = useProject(workspaceSlug, projectKey);
  const createChannel = useCreateChannel(workspaceSlug, projectKey);
  const [submitError, setSubmitError] = useState<string>();
  const [forbidden, setForbidden] = useState<string>();
  const {
    register,
    handleSubmit,
    setError,
    getValues,
    formState: { errors },
  } = useForm<ChannelFormValues>({
    resolver: zodResolver(channelFormSchema),
    defaultValues: { name: '', description: '' },
  });

  // Cancel during a create request: the channel may still be created, but the user has
  // already left — the late answer must not navigate to the new channel's page.
  const attemptRef = useRef(0);
  const leaveAttempt = () => {
    attemptRef.current += 1;
  };
  // Leaving by any other way (the header, the browser's back) is the same: the form is gone.
  useEffect(
    () => () => {
      attemptRef.current += 1;
    },
    [],
  );

  // The button is disabled only after the render that follows the first submit; a second
  // submit before it (double click, Enter held down) would send the same channel twice.
  const inFlightRef = useRef(false);

  // canCreateChannel arrives with the project details; while they load, nothing is blocked.
  const mayNotCreate = project.data?.canCreateChannel === false;

  const onSubmit = handleSubmit(
    async (values) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      // A banner left by a failed attempt with other values is not about this submit.
      setSubmitError(undefined);
      setForbidden(undefined);
      const attempt = ++attemptRef.current;
      try {
        const channel = await createChannel.mutateAsync({
          slug: workspaceSlug,
          key: projectKey,
          data: values,
        });
        if (attempt !== attemptRef.current) return;
        router.push(routes.channel(workspaceSlug, channel.id));
      } catch (error) {
        if (attempt !== attemptRef.current) return;
        if (hasApiStatus(error, 409)) {
          // The field stays editable during the request: "taken" is about the name that
          // was sent, so it is not shown next to one the user has typed since. The schema
          // trims what is sent, the field keeps its spaces: compare trimmed.
          if (getValues('name').trim() === values.name) {
            setError(
              'name',
              { type: 'server', message: errorText(error, 'channel.name_taken') },
              { shouldFocus: true },
            );
          }
          return;
        }
        if (hasApiStatus(error, 403)) {
          setForbidden(errorText(error, 'channel.create_forbidden'));
          return;
        }
        if (isApiError(error)) {
          if (mapIssuesToFields(error, values, getValues, setError, errorText)) return;
          // The api answered, so the connection is fine: do not send the user to check it.
          setSubmitError(errorText({ code: 'server.internal' }));
          return;
        }
        setSubmitError(tCommon('errors.network'));
      } finally {
        inFlightRef.current = false;
      }
    },
    () => {
      // Invalid fields: the banner of the previous attempt no longer describes what is wrong.
      setSubmitError(undefined);
      setForbidden(undefined);
    },
  );

  const fieldError = useChannelFieldError();

  return (
    <>
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          {t('create.title')}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('create.inProject', { project: project.data?.name ?? projectKey })}
        </Typography>
      </div>

      {mayNotCreate ? (
        <Alert
          palette="danger"
          title={t('create.forbidden')}
          description={errorText({ code: 'channel.create_forbidden' })}
        />
      ) : null}
      {forbidden ? (
        <Alert palette="danger" title={t('create.forbidden')} description={forbidden} />
      ) : null}
      {submitError ? (
        <Alert palette="danger" title={t('create.failed')} description={submitError} />
      ) : null}

      <form onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
        <Field label={t('form.name')} error={fieldError(errors.name)}>
          <Input placeholder={t('create.namePlaceholder')} autoFocus {...register('name')} />
        </Field>
        <Field label={t('form.description')} error={fieldError(errors.description)}>
          <Textarea
            placeholder={t('create.descriptionPlaceholder')}
            rows={3}
            {...register('description')}
          />
        </Field>
        <div className="flex justify-end gap-3 pt-1">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              leaveAttempt();
              router.push(routes.project(workspaceSlug, projectKey));
            }}
          >
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={createChannel.isPending} disabled={mayNotCreate}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </>
  );
}

/**
 * Maps `{ issues: [{ path, code, message }] }` from a 400 onto the matching fields, as text in
 * the interface language (`errors.api.*`).
 * An issue is about the value that was sent: when the user has changed the field during the
 * request, it is recognised but not shown. Returns false when the error carries no
 * recognisable field issues — the caller shows the general banner then.
 */
function mapIssuesToFields(
  error: unknown,
  sent: ChannelFormValues,
  getValues: UseFormGetValues<ChannelFormValues>,
  setError: UseFormSetError<ChannelFormValues>,
  errorText: (issue: ApiIssue) => string,
): boolean {
  let recognised = false;
  for (const issue of getApiIssues(error)) {
    if (issue.path !== 'name' && issue.path !== 'description') continue;
    recognised = true;
    // Every sent value is trimmed by the schema, the fields are not.
    const field = issue.path;
    const current = getValues(field)?.trim();
    if (current === sent[field]) setError(field, { type: 'server', message: errorText(issue) });
  }
  return recognised;
}

/**
 * The text of a field error in the interface language. A server message (`type: 'server'`) is
 * already text; a schema message is a `channel.form.validation` key.
 */
function useChannelFieldError(): (error: FieldError | undefined) => string | undefined {
  const t = useTranslations('channel.form.validation');
  return (error) => {
    if (!error?.message) return undefined;
    if (error.type === 'server') return error.message;
    const key = error.message as ChannelValidationKey;
    if (key === 'nameTooLong') return t(key, { max: CHANNEL_NAME_MAX_LENGTH });
    if (key === 'descriptionTooLong') return t(key, { max: CHANNEL_DESCRIPTION_MAX_LENGTH });
    return t(key);
  };
}
