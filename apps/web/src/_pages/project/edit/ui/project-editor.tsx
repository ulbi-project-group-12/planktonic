'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useForm, type FieldError } from 'react-hook-form';
import { PROJECT_DESCRIPTION_MAX_LENGTH, PROJECT_NAME_MAX_LENGTH } from '@app/contracts';
import { useProject, useUpdateProject } from '@/entities/project';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Spinner, Textarea, Typography } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';
import { projectEditFormSchema, type ProjectEditFormValues } from '../model/form-schema';

interface ProjectEditorProps {
  workspaceSlug: string;
  projectKey: string;
}

export function ProjectEditor({ workspaceSlug, projectKey }: ProjectEditorProps) {
  const t = useTranslations('project.edit');
  const project = useProject(workspaceSlug, projectKey, 'always');
  const back = routes.project(workspaceSlug, projectKey);

  return (
    <main className="flex min-h-full w-full flex-col items-center justify-center bg-app p-4">
      <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
        {project.isPending || (!project.isFetchedAfterMount && !project.isError) ? (
          <div role="status" aria-label={t('checkingAccess')}>
            <Spinner size="m" />
          </div>
        ) : project.isError &&
          (project.data === undefined ||
            hasApiStatus(project.error, 403) ||
            hasApiStatus(project.error, 404)) ? (
          // A failed read in the background keeps the form and the typed text.
          <>
            <Alert
              palette="danger"
              title={hasApiStatus(project.error, 404) ? t('notFound') : t('loadFailed')}
            />
            <Link href={back}>{t('backToProject')}</Link>
          </>
        ) : !project.data.canEditProject ? (
          <>
            <Alert palette="danger" title={t('forbidden')} />
            <Link href={back}>{t('backToProject')}</Link>
          </>
        ) : (
          <ProjectEditForm
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
            initialValues={project.data}
          />
        )}
      </div>
    </main>
  );
}

function ProjectEditForm({
  workspaceSlug,
  projectKey,
  initialValues,
}: ProjectEditorProps & { initialValues: ProjectEditFormValues }) {
  const router = useRouter();
  const t = useTranslations('project');
  const tCommon = useTranslations('common');
  const update = useUpdateProject(workspaceSlug, projectKey);
  const back = routes.project(workspaceSlug, projectKey);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ProjectEditFormValues>({
    resolver: zodResolver(projectEditFormSchema),
    defaultValues: { name: initialValues.name, description: initialValues.description },
  });

  // Schema messages are `project.form.validation` keys (the create form does the same).
  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    const key = error.message as 'nameRequired' | 'nameTooLong' | 'descriptionTooLong';
    if (key === 'nameTooLong')
      return t('form.validation.nameTooLong', { max: PROJECT_NAME_MAX_LENGTH });
    if (key === 'descriptionTooLong') {
      return t('form.validation.descriptionTooLong', { max: PROJECT_DESCRIPTION_MAX_LENGTH });
    }
    return t(`form.validation.${key}`);
  };

  // A failed save's banner belongs to the values that were sent: editing a field clears it.
  const clearSaveError = () => {
    if (update.isError) update.reset();
  };

  if (hasApiStatus(update.error, 403)) {
    return (
      <>
        <Alert palette="danger" title={t('edit.forbidden')} />
        <Link href={back}>{t('edit.backToProject')}</Link>
      </>
    );
  }

  return (
    <>
      <Typography as="h1" size="h3">
        {t('edit.title')}
      </Typography>
      {update.isError && <Alert palette="danger" title={t('edit.saveFailed')} />}
      <form
        className="flex w-full flex-col gap-5"
        noValidate
        onSubmit={handleSubmit((data) => {
          if (update.isPending) return;
          update.mutate(
            { slug: workspaceSlug, key: projectKey, data },
            {
              onSuccess: () => {
                router.replace(back);
              },
            },
          );
        })}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_120px]">
          <Field label={t('form.name')} error={fieldError(errors.name)}>
            <Input {...register('name', { onChange: clearSaveError })} />
          </Field>
          <Field label={t('form.key')}>
            <Input value={projectKey} readOnly />
          </Field>
        </div>
        <Field label={t('form.description')} error={fieldError(errors.description)}>
          <Textarea rows={3} {...register('description', { onChange: clearSaveError })} />
        </Field>
        <div className="flex justify-end gap-3">
          <Link href={back} className={buttonClassName({ variant: 'secondary' })}>
            {tCommon('actions.cancel')}
          </Link>
          <Button type="submit" loading={update.isPending} disabled={update.isPending}>
            {tCommon('actions.save')}
          </Button>
        </div>
      </form>
    </>
  );
}
