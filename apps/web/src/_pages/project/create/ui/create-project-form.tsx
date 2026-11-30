'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type UseFormGetValues, type UseFormSetError } from 'react-hook-form';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useCreateProject } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import {
  getApiIssues,
  hasApiStatus,
  isApiError,
  type ApiIssue,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Textarea, Typography } from '@/shared/ui';
import { projectFormSchema, type ProjectFormValues } from '../model/form-schema';
import { keyify } from '../model/keyify';

interface CreateProjectFormProps {
  workspaceSlug: string;
}

/**
 * Create-project form (mockup screen.proj.create): name + key + description under an info
 * banner about the key's role in task numbers. The «Участники» and «GitHub-репозиторий»
 * sections of the mockup belong to later tickets. The create right is known upfront from
 * the workspace details (`canCreateProject`): without it the submit is blocked — and the
 * server 403 is still handled, since rights can change between load and submit.
 */
export function CreateProjectForm({ workspaceSlug }: CreateProjectFormProps) {
  const router = useRouter();
  const errorText = useApiErrorText();
  const workspace = useWorkspace(workspaceSlug);
  const createProject = useCreateProject(workspaceSlug);
  const [submitError, setSubmitError] = useState<string>();
  const [forbidden, setForbidden] = useState<string>();
  const {
    register,
    handleSubmit,
    setValue,
    setError,
    getValues,
    watch,
    formState: { errors, isSubmitted },
  } = useForm<ProjectFormValues>({
    resolver: zodResolver(projectFormSchema),
    defaultValues: { name: '', key: '', description: '' },
  });

  // dirtyFields would do it wrong: a cleared key equals the default again, so it flips back
  // to "clean" and the suggestion would jump in. Once touched, the field is the user's.
  const keyEditedRef = useRef(false);
  const name = watch('name');
  useEffect(() => {
    if (keyEditedRef.current) return;
    const suggestion = keyify(name);
    // Only a new suggestion is written: the effect also runs when isSubmitted flips, and
    // re-validating the same key then would wipe the "taken" error the server just sent.
    if (getValues('key') === suggestion) return;
    // After the first submit the suggestion is validated like typed input, so an error that
    // belongs to the previous key does not stay next to a new one.
    setValue('key', suggestion, { shouldValidate: isSubmitted });
  }, [name, setValue, getValues, isSubmitted]);

  // «Отмена» during a create request: the project may still be created, but the user has
  // already left — the late answer must not navigate to the new project's page.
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
  // submit before it (double click, Enter held down) would send the same project twice.
  const inFlightRef = useRef(false);

  const keyField = register('key');

  // canCreateProject arrives with the workspace details; while they load, nothing is blocked.
  const mayNotCreate = workspace.data?.canCreateProject === false;

  const onSubmit = handleSubmit(
    async (values) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      // A banner left by a failed attempt with other values is not about this submit.
      setSubmitError(undefined);
      setForbidden(undefined);
      const attempt = ++attemptRef.current;
      try {
        const project = await createProject.mutateAsync({ slug: workspaceSlug, data: values });
        if (attempt !== attemptRef.current) return;
        router.push(routes.project(workspaceSlug, project.key));
      } catch (error) {
        if (attempt !== attemptRef.current) return;
        if (hasApiStatus(error, 409)) {
          // The fields stay editable during the request: "taken" is about the key that
          // was sent, so it is not shown next to one the user has typed since. The schema
          // trims what is sent, the field keeps its spaces: compare trimmed.
          if (getValues('key').trim() === values.key) {
            setError(
              'key',
              { message: errorText(error, 'project.key_taken') },
              { shouldFocus: true },
            );
          }
          return;
        }
        if (hasApiStatus(error, 403)) {
          setForbidden(errorText(error, 'project.create_forbidden'));
          return;
        }
        if (isApiError(error)) {
          if (mapIssuesToFields(error, values, getValues, setError, errorText)) return;
          // The api answered, so the connection is fine: do not send the user to check it.
          setSubmitError(errorText({ code: 'server.internal' }));
          return;
        }
        setSubmitError('Проверьте подключение к сети и попробуйте ещё раз.');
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

  return (
    <>
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          Новый проект
        </Typography>
        <Typography size="caption" color="text-secondary">
          В пространстве {workspace.data?.name ?? workspaceSlug}
        </Typography>
      </div>

      {/* pc.tip of screen.proj.create: badge + text without a title — the shared Alert
          always renders one, so the tip is local markup (brand-subtle, not info: the mockup's
          tint is brand violet). */}
      <div className="flex items-start gap-2.5 rounded-lg bg-brand-subtle p-3">
        <span
          aria-hidden
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-brand-primary text-[12px] leading-5 font-bold text-on-brand"
        >
          i
        </span>
        <Typography size="body-s" className="leading-5">
          Проект объединяет каналы, задачи, канбан и GitHub. Ключ (например, PL) используется в
          номерах задач: PL-42.
        </Typography>
      </div>

      {mayNotCreate ? (
        <Alert
          palette="danger"
          title="Нет права создавать проект"
          description={errorText({ code: 'project.create_forbidden' })}
        />
      ) : null}
      {forbidden ? (
        <Alert palette="danger" title="Нет права создавать проект" description={forbidden} />
      ) : null}
      {submitError ? (
        <Alert palette="danger" title="Не удалось создать проект" description={submitError} />
      ) : null}

      <form onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[324px_120px]">
          <Field label="Название" error={errors.name?.message}>
            <Input placeholder={`${PRODUCT_DISPLAY_NAME} App`} autoFocus {...register('name')} />
          </Field>
          <Field label="Ключ" error={errors.key?.message}>
            <Input
              placeholder="PL"
              {...keyField}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                keyEditedRef.current = true;
                // The key is uppercase by contract: "web" typed or pasted becomes "WEB"
                // instead of a validation error. Writing the value moves the caret to the
                // end, so the selection is put back — an edit in the middle stays there.
                const input = event.target;
                const upper = input.value.toUpperCase();
                if (upper !== input.value) {
                  const { selectionStart, selectionEnd } = input;
                  input.value = upper;
                  input.setSelectionRange(selectionStart, selectionEnd);
                }
                void keyField.onChange(event);
              }}
            />
          </Field>
        </div>
        <Field label="Описание" error={errors.description?.message}>
          <Textarea placeholder="О чём этот проект" rows={3} {...register('description')} />
        </Field>
        <div className="flex justify-end gap-3 pt-1">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              leaveAttempt();
              router.push(routes.workspace(workspaceSlug));
            }}
          >
            Отмена
          </Button>
          <Button type="submit" loading={createProject.isPending} disabled={mayNotCreate}>
            Создать проект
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
  sent: ProjectFormValues,
  getValues: UseFormGetValues<ProjectFormValues>,
  setError: UseFormSetError<ProjectFormValues>,
  errorText: (issue: ApiIssue) => string,
): boolean {
  let recognised = false;
  for (const issue of getApiIssues(error)) {
    if (issue.path !== 'name' && issue.path !== 'key' && issue.path !== 'description') continue;
    recognised = true;
    // Every sent value is trimmed by the schema, the fields are not.
    const field = issue.path;
    const current = getValues(field)?.trim();
    if (current === sent[field]) setError(field, { message: errorText(issue) });
  }
  return recognised;
}
