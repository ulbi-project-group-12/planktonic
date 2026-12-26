'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useForm, type FieldError } from 'react-hook-form';
import { WORKSPACE_NAME_MAX_LENGTH } from '@app/contracts';
import { useUpdateWorkspace, useWorkspace } from '@/entities/workspace';
import { hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Spinner, Typography } from '@/shared/ui';
import { workspaceRenameFormSchema, type WorkspaceRenameFormValues } from '../model/form-schema';

/**
 * The rename section (UL-747). The workspace details are already warm — WorkspaceAccess fetched
 * them for the shell — so the form normally renders on the first paint. Members see only a hint:
 * the api still returns 403 to anyone who cannot `workspace.update`.
 */
export function WorkspaceRenameSection({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('workspace.settings');
  const workspace = useWorkspace(workspaceSlug);

  if (workspace.data === undefined) {
    return (
      <div role="status" aria-label={t('loading')}>
        <Spinner size="m" />
      </div>
    );
  }

  if (workspace.data.role === 'MEMBER') {
    return (
      <Typography as="p" size="body-s" color="text-secondary">
        {t('memberHint')}
      </Typography>
    );
  }

  return <WorkspaceRenameForm workspaceSlug={workspaceSlug} initialName={workspace.data.name} />;
}

function WorkspaceRenameForm({
  workspaceSlug,
  initialName,
}: {
  workspaceSlug: string;
  initialName: string;
}) {
  const t = useTranslations('workspace.settings');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const update = useUpdateWorkspace(workspaceSlug);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<WorkspaceRenameFormValues>({
    resolver: zodResolver(workspaceRenameFormSchema),
    defaultValues: { name: initialName },
  });

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    const key = error.message as 'nameRequired' | 'nameTooLong';
    return key === 'nameTooLong'
      ? t('validation.nameTooLong', { max: WORKSPACE_NAME_MAX_LENGTH })
      : t(`validation.${key}`);
  };

  const clearMutationState = () => {
    if (update.isError || update.isSuccess) update.reset();
  };

  if (hasApiStatus(update.error, 403)) {
    return (
      <>
        <Alert palette="danger" title={errorText(update.error)} />
        <Link
          href={routes.workspace(workspaceSlug)}
          className="text-body-s text-brand-text hover:underline"
        >
          {t('backToWorkspace')}
        </Link>
      </>
    );
  }

  return (
    <>
      {update.isSuccess ? <Alert palette="success" title={t('saved')} /> : null}
      {update.isError ? (
        <Alert
          palette="danger"
          // A body with a code (400, 404, 5xx) reads from the catalogue; a request that never
          // reached the api is a network failure.
          title={isApiError(update.error) ? errorText(update.error) : tCommon('errors.network')}
        />
      ) : null}
      <form
        className="flex w-full flex-col gap-5"
        noValidate
        onSubmit={handleSubmit((data) => {
          if (update.isPending) return;
          update.mutate(
            { slug: workspaceSlug, data: { name: data.name } },
            {
              onSuccess: (saved) => {
                reset({ name: saved.name });
              },
            },
          );
        })}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_200px]">
          <Field label={t('name')} error={fieldError(errors.name)}>
            <Input {...register('name', { onChange: clearMutationState })} />
          </Field>
          <Field label={t('address')}>
            <Input value={workspaceSlug} readOnly />
          </Field>
        </div>
        <div className="flex justify-end gap-3">
          <Button type="submit" loading={update.isPending} disabled={update.isPending || !isDirty}>
            {tCommon('actions.save')}
          </Button>
        </div>
      </form>
    </>
  );
}
