'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useId, useLayoutEffect, useRef, type MouseEvent } from 'react';
import { Controller, type FieldError, type UseFormReturn } from 'react-hook-form';
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type TaskPerson,
} from '@app/contracts';
import { isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import {
  Button,
  Checkbox,
  Conceal,
  Field,
  Input,
  Select,
  Textarea,
  useIsConcealed,
} from '@/shared/ui';
import { draftField, type TaskDraftsFormValues } from '../model/task-drafts-schema';
import type { DraftTaskResult, TypedFields } from '../model/task-drafts-store';

/** The option value of «nobody»: the Select works with strings, and a uuid is never empty. */
const NOBODY = '';

const linkClassName =
  'rounded-sm text-brand-primary underline outline-none hover:opacity-80 focus-visible:ring-3 focus-visible:ring-brand-ring dark:text-brand-text';

/** The members of the project; `failed` when they cannot be read. */
export type DraftAssignees =
  { status: 'loading' | 'failed' } | { status: 'ready'; people: readonly TaskPerson[] };

/** Whom the row really names: a drafted person who has left the project is nobody. */
export function knownAssignee(assigneeId: string | null, assignees: DraftAssignees): string | null {
  if (assignees.status !== 'ready') return null;
  return assignees.people.some(({ id }) => id === assigneeId) ? assigneeId : null;
}

/**
 * How long after a run, or after a row was removed, a press on what is now under the finger is still
 * the second tap of a double one.
 */
export const SETTLED_PRESS_GUARD_MS = 500;

/** For a small button in the list: with large text on a narrow screen its words take two lines. */
export const wrappingButtonClass =
  'h-auto min-h-8 max-w-full py-1 whitespace-normal desktop-s:h-auto desktop-s:min-h-9';

interface DraftTaskRowProps {
  form: UseFormReturn<TaskDraftsFormValues>;
  index: number;
  workspaceSlug: string;
  projectKey: string;
  assignees: DraftAssignees;
  result: DraftTaskResult | null;
  /** The fields the person has changed: the others go out of view with the thread (UL-1128). */
  typed: TypedFields;
  /** Tasks are being created: nothing in the form changes under the requests. */
  locked: boolean;
  /** Nothing can be sent now; the window's status says why. */
  blocked: boolean;
  /** The project takes no tasks from the person any more: another send could only be refused. */
  isRefused: boolean;
  onSendAgain: () => void;
  onRemove: () => void;
}

/**
 * One drafted task. A created one keeps its fields, read-only: nothing below it moves while the
 * tasks appear one by one.
 */
export function DraftTaskRow({
  form,
  index,
  workspaceSlug,
  projectKey,
  assignees,
  result,
  typed,
  locked,
  blocked,
  isRefused,
  onSendAgain,
  onRemove,
}: DraftTaskRowProps) {
  const t = useTranslations('task');
  const number = index + 1;
  const isConcealed = useIsConcealed();
  const { register, control, watch, formState } = form;
  const [isTicked, assigneeId] = watch([
    draftField(index, 'create'),
    draftField(index, 'assigneeId'),
  ]);
  const isCreated = result?.status === 'created';
  const isReadOnly = locked || isCreated;
  const errors = isTicked && !isCreated ? formState.errors.tasks?.[index] : undefined;
  const readOnlyClass = isReadOnly ? 'bg-sunken' : undefined;

  const fieldError = (error: FieldError | undefined) => {
    switch (error?.message) {
      case undefined:
        return undefined;
      case 'titleTooLong':
        return t('form.validation.titleTooLong', { max: TASK_TITLE_MAX_LENGTH });
      case 'descriptionTooLong':
        return t('form.validation.descriptionTooLong', { max: TASK_DESCRIPTION_MAX_LENGTH });
      default:
        return t('form.validation.titleRequired');
    }
  };

  // With an instant answer the button is back under the finger before the second tap of a double
  // one, and every press may create one more task.
  const settledAtRef = useRef(0);
  useLayoutEffect(() => {
    if (!locked) settledAtRef.current = performance.now();
  }, [locked, result]);

  const unlessDoubleTap = (press: () => void) => (event: MouseEvent) => {
    // `detail` is 0 for the keyboard and a screen reader: they have no double tap.
    const isPointer = event.detail > 0;
    if (isPointer && performance.now() - settledAtRef.current < SETTLED_PRESS_GUARD_MS) return;
    press();
  };
  const removeHintId = useId();

  const isAssigneeUnknown = assigneeId !== null && knownAssignee(assigneeId, assignees) === null;
  const assigneeHint =
    result !== null || !isAssigneeUnknown || assignees.status === 'loading'
      ? undefined
      : assignees.status === 'failed'
        ? t('aiDrafts.assigneesFailed')
        : t('aiDrafts.assigneeGone');

  return (
    <li>
      <div
        role="group"
        aria-label={t('aiDrafts.row', { number })}
        // Takes the focus when the row above it is removed.
        tabIndex={-1}
        className="flex flex-col gap-3 rounded-xl border border-line p-3 outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
      >
        <Controller
          control={control}
          name={draftField(index, 'create')}
          render={({ field }) => (
            <Checkbox
              label={t('aiDrafts.create', { number })}
              checked={field.value}
              onCheckedChange={field.onChange}
              onBlur={field.onBlur}
              disabled={isReadOnly}
            />
          )}
        />
        <Conceal isConcealed={isConcealed && !typed.title}>
          <Field
            label={<span className="visible">{t('form.title')}</span>}
            error={fieldError(errors?.title)}
          >
            <Input
              {...register(draftField(index, 'title'))}
              readOnly={isReadOnly}
              className={readOnlyClass}
            />
          </Field>
        </Conceal>
        <Conceal isConcealed={isConcealed && !typed.description}>
          <Field
            label={<span className="visible">{t('form.description')}</span>}
            error={fieldError(errors?.description)}
          >
            <Textarea
              {...register(draftField(index, 'description'))}
              rows={3}
              readOnly={isReadOnly}
              className={readOnlyClass}
            />
          </Field>
        </Conceal>
        <Conceal isConcealed={isConcealed && !typed.assigneeId}>
          <Field label={<span className="visible">{t('view.assignee')}</span>}>
            <Select
              options={[
                { value: NOBODY, label: t('assignee.none') },
                ...(assignees.status === 'ready' ? assignees.people : []).map((person) => ({
                  value: person.id,
                  label: person.name,
                })),
              ]}
              value={
                assignees.status === 'loading'
                  ? []
                  : [knownAssignee(assigneeId, assignees) ?? NOBODY]
              }
              placeholder={t('aiDrafts.assigneesLoading')}
              onValueChange={([value]) => {
                form.setValue(
                  draftField(index, 'assigneeId'),
                  value === NOBODY ? null : (value ?? null),
                );
              }}
              searchable={assignees.status === 'ready' && assignees.people.length > 7}
              disabled={isReadOnly || assignees.status !== 'ready'}
            />
          </Field>
        </Conceal>
        {/* Always there and one line high at least: the rows below stay where they are. */}
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2 text-caption text-fg-secondary">
          <p role="status" className="min-w-0 flex-1 basis-48 wrap-anywhere">
            {assigneeHint}
            {result ? (
              <DraftTaskResultText
                result={result}
                isRefused={isRefused}
                workspaceSlug={workspaceSlug}
                projectKey={projectKey}
              />
            ) : null}
          </p>
          {result?.status === 'unknown' ? (
            <>
              {/* Not on the text it answers to: a second tap on "Create" cannot reach it either. */}
              <div
                className={cn('ml-auto flex flex-wrap justify-end gap-2', locked && 'invisible')}
              >
                {isRefused ? null : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="s"
                    className={wrappingButtonClass}
                    disabled={blocked}
                    onClick={unlessDoubleTap(onSendAgain)}
                  >
                    {t('aiDrafts.result.sendAgain')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="s"
                  className={wrappingButtonClass}
                  aria-describedby={removeHintId}
                  // It sends nothing, so it does not wait for the members or for new suggestions.
                  disabled={isConcealed || locked}
                  onClick={unlessDoubleTap(onRemove)}
                >
                  {t('aiDrafts.result.checkedRemove')}
                </Button>
              </div>
              <p id={removeHintId} className="basis-full wrap-anywhere">
                {t('aiDrafts.result.removeHint')}
              </p>
            </>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function DraftTaskResultText({
  result,
  isRefused,
  workspaceSlug,
  projectKey,
}: {
  result: DraftTaskResult;
  isRefused: boolean;
  workspaceSlug: string;
  projectKey: string;
}) {
  const t = useTranslations('task.aiDrafts.result');
  const errorText = useApiErrorText();
  const reasonOf = (error: unknown) => (error === null ? t('offline') : errorText(error));
  const repeatText = ({ error, isUnanswered }: { error: unknown; isUnanswered: boolean }) => {
    if (!isUnanswered) return t('repeatFailed', { reason: reasonOf(error) });
    // A lost connection has no words of its own to add.
    return isApiError(error)
      ? `${t('repeatUnanswered')} ${errorText(error)}`
      : t('repeatUnanswered');
  };
  switch (result.status) {
    case 'sending':
      return t('sending');
    case 'created':
      return (
        <>
          {t('created')}{' '}
          <Link
            href={routes.task(workspaceSlug, projectKey, result.taskKey)}
            className={linkClassName}
          >
            {result.taskKey}
          </Link>
          {result.assignee === 'refused' ? ` ${t('assigneeRefused')}` : null}
          {result.assignee === 'unconfirmed' ? ` ${t('assigneeUnconfirmed')}` : null}
        </>
      );
    case 'failed':
      return <span className="text-danger">{t('failed', { reason: reasonOf(result.error) })}</span>;
    case 'unknown':
      return (
        <>
          {t(isRefused ? 'unknownRefused' : 'unknown')}{' '}
          <Link href={routes.projectTasks(workspaceSlug, projectKey)} className={linkClassName}>
            {t('tasks')}
          </Link>
          {result.repeat ? ` ${repeatText(result.repeat)}` : null}
        </>
      );
    // The row is out of the list.
    case 'dismissed':
      return null;
  }
}
