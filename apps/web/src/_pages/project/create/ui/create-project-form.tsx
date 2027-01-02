'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  useForm,
  type FieldError,
  type UseFormGetValues,
  type UseFormSetError,
} from 'react-hook-form';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { PROJECT_DESCRIPTION_MAX_LENGTH, PROJECT_NAME_MAX_LENGTH } from '@app/contracts';
import { useCreateProject } from '@/entities/project';
import { useWorkspace } from '@/entities/workspace';
import {
  getSessionStamp,
  getApiIssues,
  hasApiStatus,
  isApiError,
  type ApiIssue,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Textarea, Typography } from '@/shared/ui';
import {
  projectFormSchema,
  type ProjectFormValues,
  type ProjectValidationKey,
} from '../model/form-schema';
import { keyify } from '../model/keyify';

interface CreateProjectFormProps {
  workspaceSlug: string;
}

/**
 * Create-project form (mockup screen.proj.create): name + key + description under an info
 * banner about the key's role in task numbers. The "Members" and "GitHub repository"
 * sections of the mockup belong to later tickets. The create right is known upfront from
 * the workspace details (`canCreateProject`): without it the submit is blocked — and the
 * server 403 is still handled, since rights can change between load and submit.
 */
export function CreateProjectForm({ workspaceSlug }: CreateProjectFormProps) {
  const router = useRouter();
  const t = useTranslations('project');
  const tCommon = useTranslations('common');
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

  // "Cancel" during a create request: the project may still be created, but the user has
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
      const session = getSessionStamp();
      try {
        const project = await createProject.mutateAsync({ slug: workspaceSlug, data: values });
        if (attempt !== attemptRef.current || session !== getSessionStamp()) return;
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
              { type: 'server', message: errorText(error, 'project.key_taken') },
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
          // Over a frequency limit (UL-920) it is no server fault either: say to wait.
          setSubmitError(errorText(hasApiStatus(error, 429) ? error : { code: 'server.internal' }));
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

  const fieldError = useProjectFieldError();

  return (
    <>
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          {t('create.title')}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('create.inWorkspace', { workspace: workspace.data?.name ?? workspaceSlug })}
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
          {t('create.tip')}
        </Typography>
      </div>

      {mayNotCreate ? (
        <Alert
          palette="danger"
          title={t('create.forbidden')}
          description={errorText({ code: 'project.create_forbidden' })}
        />
      ) : null}
      {forbidden ? (
        <Alert palette="danger" title={t('create.forbidden')} description={forbidden} />
      ) : null}
      {submitError ? (
        <Alert palette="danger" title={t('create.failed')} description={submitError} />
      ) : null}

      <form onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[324px_120px]">
          <Field label={t('form.name')} error={fieldError(errors.name)}>
            <Input
              placeholder={t('create.namePlaceholder', { product: PRODUCT_DISPLAY_NAME })}
              autoFocus
              {...register('name')}
            />
          </Field>
          <Field label={t('form.key')} error={fieldError(errors.key)}>
            <Input
              placeholder={t('create.keyPlaceholder')}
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
              router.push(routes.workspace(workspaceSlug));
            }}
          >
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={createProject.isPending} disabled={mayNotCreate}>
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
    if (current === sent[field]) setError(field, { type: 'server', message: errorText(issue) });
  }
  return recognised;
}

/**
 * The text of a field error in the interface language (the edit form has its own copy: slices
 * do not import each other). A server message (`type: 'server'`) is already text; a schema
 * message is a `project.form.validation` key.
 */
function useProjectFieldError(): (error: FieldError | undefined) => string | undefined {
  const t = useTranslations('project.form.validation');
  return (error) => {
    if (!error?.message) return undefined;
    if (error.type === 'server') return error.message;
    const key = error.message as ProjectValidationKey;
    if (key === 'nameTooLong') return t(key, { max: PROJECT_NAME_MAX_LENGTH });
    if (key === 'descriptionTooLong') return t(key, { max: PROJECT_DESCRIPTION_MAX_LENGTH });
    return t(key);
  };
}
