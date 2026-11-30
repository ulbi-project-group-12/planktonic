'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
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
  const project = useProject(workspaceSlug, projectKey, 'always');
  const back = routes.project(workspaceSlug, projectKey);

  return (
    <main className="flex min-h-[calc(100svh-4rem)] w-full flex-col items-center justify-center bg-app p-4">
      <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
        {project.isPending || (!project.isFetchedAfterMount && !project.isError) ? (
          <div role="status" aria-label="Проверяем доступ к проекту">
            <Spinner size="m" />
          </div>
        ) : project.isError ? (
          <>
            <Alert
              palette="danger"
              title={
                hasApiStatus(project.error, 404)
                  ? 'Проект не найден'
                  : 'Не удалось загрузить проект'
              }
            />
            <Link href={back}>К проекту</Link>
          </>
        ) : !project.data.canEditProject ? (
          <>
            <Alert palette="danger" title="Нет права редактировать проект" />
            <Link href={back}>К проекту</Link>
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

  // A failed save's banner belongs to the values that were sent: editing a field clears it.
  const clearSaveError = () => {
    if (update.isError) update.reset();
  };

  if (hasApiStatus(update.error, 403)) {
    return (
      <>
        <Alert palette="danger" title="Нет права редактировать проект" />
        <Link href={back}>К проекту</Link>
      </>
    );
  }

  return (
    <>
      <Typography as="h1" size="h3">
        Редактировать проект
      </Typography>
      {update.isError && <Alert palette="danger" title="Не удалось сохранить проект" />}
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
          <Field label="Название" error={errors.name?.message}>
            <Input {...register('name', { onChange: clearSaveError })} />
          </Field>
          <Field label="Ключ">
            <Input value={projectKey} readOnly />
          </Field>
        </div>
        <Field label="Описание" error={errors.description?.message}>
          <Textarea rows={3} {...register('description', { onChange: clearSaveError })} />
        </Field>
        <div className="flex justify-end gap-3">
          <Link href={back} className={buttonClassName({ variant: 'secondary' })}>
            Отмена
          </Link>
          <Button type="submit" loading={update.isPending} disabled={update.isPending}>
            Сохранить
          </Button>
        </div>
      </form>
    </>
  );
}
