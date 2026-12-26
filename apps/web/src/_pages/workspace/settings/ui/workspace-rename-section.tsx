'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { useForm, type FieldError } from 'react-hook-form';
import {
  type UpdateWorkspaceRequest,
  UpdateWorkspaceRequestSchema,
  WORKSPACE_NAME_MAX_LENGTH,
} from '@app/contracts';
import { useUpdateWorkspace, useWorkspace } from '@/entities/workspace';
import { getSessionStamp, hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Spinner, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';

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

  return (
    <WorkspaceRenameForm
      key={workspaceSlug}
      workspaceSlug={workspaceSlug}
      initialName={workspace.data.name}
    />
  );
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
    setFocus,
    formState: { errors, isDirty },
  } = useForm<UpdateWorkspaceRequest>({
    resolver: zodResolver(UpdateWorkspaceRequestSchema),
    // `values` (not `defaultValues`) keeps an untouched field in step with a refetch that brings a
    // name changed elsewhere; an edited one keeps its input. Without `keepDirty` Save would
    // be disabled for a moment on such a refetch, and a click right then would be lost.
    values: { name: initialName },
    resetOptions: { keepDirtyValues: true, keepDirty: true },
  });

  // The field locks while saving, which drops its focus: give it back unless it went elsewhere.
  const wasPendingRef = useRef(false);
  useEffect(() => {
    if (wasPendingRef.current && !update.isPending && document.activeElement === document.body) {
      setFocus('name');
    }
    wasPendingRef.current = update.isPending;
  }, [update.isPending, setFocus]);

  const fieldError = (error: FieldError | undefined) => {
    if (!error) return undefined;
    // The messages of the contract are English: `type` is the zod issue code, translated here.
    if (error.type === 'too_small') return t('validation.nameRequired');
    if (error.type === 'too_big') {
      return t('validation.nameTooLong', { max: WORKSPACE_NAME_MAX_LENGTH });
    }
    return errorText({ code: 'validation.null_character' });
  };

  const clearMutationState = () => {
    if (update.isError) update.reset();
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
    <form
      className="flex w-full flex-col gap-5"
      noValidate
      onSubmit={handleSubmit((data) => {
        if (update.isPending) return;
        const session = getSessionStamp();
        update.mutate(
          { slug: workspaceSlug, data: { name: data.name } },
          {
            onSuccess: (saved) => {
              if (session !== getSessionStamp()) return;
              // The saved name is the new baseline. A plain reset() inherits resetOptions and
              // would leave the field marked as edited.
              reset({ name: saved.name }, { keepDirtyValues: false, keepDirty: false });
              toast({ palette: 'success', title: t('saved') });
            },
          },
        );
      })}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_200px]">
        <Field label={t('name')} error={fieldError(errors.name)}>
          {/* Locked while saving so the reset after it cannot clobber in-flight edits. */}
          <Input
            disabled={update.isPending}
            {...register('name', { onChange: clearMutationState })}
          />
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
      {/* Below the button, so it moves neither the field nor the button (UL-836). */}
      {update.isError ? (
        isApiError(update.error) ? (
          <Alert palette="danger" title={errorText(update.error)} />
        ) : (
          // No answer: the api may have saved the name before the connection was lost.
          <Alert palette="danger" title={t('unknown')} description={t('unknownHint')} />
        )
      ) : null}
    </form>
  );
}
