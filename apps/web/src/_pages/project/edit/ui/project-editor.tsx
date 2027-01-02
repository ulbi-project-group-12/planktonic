'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_EXPECTED_VALUES_MAX,
  PROJECT_NAME_MAX_LENGTH,
} from '@app/contracts';
import {
  projectKeys,
  ProjectTextsConflictError,
  type ProjectTexts,
  useProject,
  useUpdateProject,
} from '@/entities/project';
import { hasApiStatus, isApiError, SessionRefreshError, useUnconfirmed } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Conceal,
  Field,
  Input,
  Spinner,
  Textarea,
  Typography,
  UnconfirmedNotice,
  WaitingNote,
} from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';
import { projectEditFormSchema } from '../model/form-schema';
import { type ProjectConflict, ProjectConflictDialog } from './project-conflict-dialog';

const TEXTS = ['name', 'description'] as const satisfies readonly (keyof ProjectTexts)[];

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
            stored={project.data}
          />
        )}
      </div>
    </main>
  );
}

interface Draft {
  text: string;
  /**
   * The stored text the person began to change, then those they have sent or agreed to replace. A
   * save whose answer was lost may have been stored, and is not a colleague's.
   */
  known: readonly string[];
}

/**
 * As many as the api takes. The first says whether the text is changed at all, so the one sent or
 * agreed to longest ago goes: if that is what is stored, the person is asked.
 */
function withKnown({ text, known }: Draft, added: string): Draft {
  const [first, ...rest] = known;
  if (first === undefined || first === added) return { text, known: [added, ...rest] };
  const later = [...rest.filter((one) => one !== added), added];
  return { text, known: [first, ...later.slice(1 - PROJECT_EXPECTED_VALUES_MAX)] };
}

/** Whether the api may have stored what was sent: a refusal says no, and so does no session. */
function mayBeStored(error: unknown): boolean {
  if (error instanceof SessionRefreshError) return false;
  return !isApiError(error) || error.status >= 500;
}

type TextKey = keyof ProjectTexts;
type Drafts = Partial<Record<TextKey, Draft>>;

/** The texts that the person has changed, as they would be stored. */
function changedTexts(drafts: Drafts): TextKey[] {
  return TEXTS.filter((key) => {
    const draft = drafts[key];
    return draft !== undefined && (draft.known.length > 1 || draft.text.trim() !== draft.known[0]);
  });
}

/** What both have changed, and not to the same text. */
function conflictsOf(drafts: Drafts, stored: ProjectTexts): ProjectConflict[] {
  return changedTexts(drafts).flatMap((key) => {
    const draft = drafts[key];
    const [mine, theirs] = [draft?.text.trim() ?? '', stored[key]];
    return theirs === mine || draft?.known.includes(theirs) ? [] : [{ key, mine, theirs }];
  });
}

/**
 * A field follows the stored text until the person types in it (UL-1127). Since a reconnect that no
 * read of the project has followed the form keeps its place, and only what is typed is in view;
 * nothing is saved until then. A text that a colleague has changed too is replaced only on a yes.
 */
function ProjectEditForm({
  workspaceSlug,
  projectKey,
  stored,
}: ProjectEditorProps & { stored: ProjectTexts }) {
  const router = useRouter();
  const t = useTranslations('project');
  const tCommon = useTranslations('common');
  const update = useUpdateProject(workspaceSlug, projectKey);
  const back = routes.project(workspaceSlug, projectKey);
  const unconfirmed = useUnconfirmed([projectKeys.detail(workspaceSlug, projectKey)]);
  const { isHidden } = unconfirmed;
  const [drafts, setDrafts] = useState<Drafts>({});
  const [isChecked, setIsChecked] = useState(false);
  /**
   * The open window, or the closed one while it fades out. What it shows stays as it was when it
   * opened: a yes is a yes to the text that was read, and the save asks again about a newer one.
   */
  const [asked, setAsked] = useState<{ conflicts: readonly ProjectConflict[]; isShown: boolean }>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  const textOf = (key: TextKey) => drafts[key]?.text ?? stored[key];
  const values = { name: textOf('name'), description: textOf('description') };
  const issues = projectEditFormSchema.safeParse(values).error?.issues ?? [];
  // Schema messages are `project.form.validation` keys (the create form does the same).
  const errorOf = (key: TextKey) => {
    const message = isChecked && issues.find(({ path }) => path[0] === key)?.message;
    if (!message) return undefined;
    if (message === 'nameTooLong')
      return t('form.validation.nameTooLong', { max: PROJECT_NAME_MAX_LENGTH });
    if (message === 'descriptionTooLong') {
      return t('form.validation.descriptionTooLong', { max: PROJECT_DESCRIPTION_MAX_LENGTH });
    }
    return t(`form.validation.${message as 'nameRequired'}`);
  };

  const type = (key: TextKey, text: string) => {
    setDrafts((now) => ({ ...now, [key]: { text, known: now[key]?.known ?? [stored[key]] } }));
    // A failed save's message belongs to the values that were sent: editing a field clears it.
    if (update.isError) update.reset();
  };

  const save = (from: Drafts) => {
    if (update.isPending || isHidden) return;
    setIsChecked(true);
    const [issue] = issues;
    if (issue) {
      (issue.path[0] === 'name' ? nameRef : descriptionRef).current?.focus();
      return;
    }
    const changed = changedTexts(from);
    if (changed.length === 0) {
      router.replace(back);
      return;
    }
    const pick = <T,>(read: (draft: Draft) => T) =>
      Object.fromEntries(changed.flatMap((key) => (from[key] ? [[key, read(from[key])]] : [])));
    const changes: Partial<ProjectTexts> = pick(({ text }) => text.trim());
    const rememberSent = () => {
      setDrafts((now) => {
        const next = { ...now };
        for (const key of changed) {
          const [draft, text] = [now[key], changes[key]];
          if (draft && text !== undefined) next[key] = withKnown(draft, text);
        }
        return next;
      });
    };
    update.mutate(
      { changes, known: pick(({ known }) => [...known]) },
      {
        onSuccess: () => {
          rememberSent();
          router.replace(back);
        },
        onError: (error) => {
          if (error instanceof ProjectTextsConflictError) {
            setAsked({ conflicts: conflictsOf(from, error.stored), isShown: true });
          } else if (mayBeStored(error)) rememberSent();
        },
      },
    );
  };

  const closeWindow = () => {
    setAsked((now) => now && { ...now, isShown: false });
  };

  const saveMine = () => {
    const agreed = { ...drafts };
    for (const { key, mine, theirs } of asked?.conflicts ?? []) {
      agreed[key] = withKnown({ text: mine, known: drafts[key]?.known ?? [] }, theirs);
    }
    setDrafts(agreed);
    closeWindow();
    save(agreed);
  };

  const keepTheirs = () => {
    const rest = { ...drafts };
    for (const { key } of asked?.conflicts ?? []) rest[key] = undefined;
    setDrafts(rest);
    closeWindow();
  };

  if (hasApiStatus(update.error, 403)) {
    return (
      <>
        <Alert palette="danger" title={t('edit.forbidden')} />
        <Link href={back}>{t('edit.backToProject')}</Link>
      </>
    );
  }

  // Also once it is saved, until the page is left: what is typed by then would be lost with it.
  const isSaving = update.isPending || update.isSuccess;
  const isSaveFailed =
    update.isError && !(update.error instanceof ProjectTextsConflictError) && !isHidden;

  return (
    <>
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? t(
              unconfirmed.isFailed && !unconfirmed.isReading
                ? 'edit.loadFailed'
                : 'edit.checkingAccess',
            )
          : null}
      </p>
      <Conceal isConcealed={isHidden} className="flex flex-col gap-6">
        <div className="relative">
          <Typography as="h1" size="h3" ref={titleRef} tabIndex={-1} className="outline-none">
            {t('edit.title')}
          </Typography>
          {isHidden ? (
            // In place of the title, whose text says nothing of the project: any field below may
            // hold typed text. It grows into the padding above, and moves nothing (UL-836).
            <div className="absolute inset-x-0 -bottom-4 flex flex-col">
              <UnconfirmedNotice
                unconfirmed={unconfirmed}
                loading={t('edit.checkingAccess')}
                failed={t('edit.loadFailed')}
                className="max-h-19 bg-surface"
                retryRef={retryRef}
                onFocusLost={() => {
                  titleRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          ) : null}
        </div>
        <form
          className="flex w-full flex-col gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save(drafts);
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_120px]">
            <Field
              label={t('form.name')}
              error={errorOf('name')}
              className={cn(drafts.name && 'visible')}
            >
              <Input
                ref={nameRef}
                name="name"
                value={values.name}
                readOnly={isSaving}
                onChange={(event) => {
                  type('name', event.target.value);
                }}
              />
            </Field>
            <Field label={t('form.key')}>
              <Input value={projectKey} readOnly />
            </Field>
          </div>
          <Field
            label={t('form.description')}
            error={errorOf('description')}
            className={cn(drafts.description && 'visible')}
          >
            <Textarea
              ref={descriptionRef}
              rows={3}
              name="description"
              value={values.description}
              readOnly={isSaving}
              onChange={(event) => {
                type('description', event.target.value);
              }}
            />
          </Field>
          <div className="visible flex flex-col gap-2">
            <div className="flex justify-end gap-3">
              <Link href={back} className={buttonClassName({ variant: 'secondary' })}>
                {tCommon('actions.cancel')}
              </Link>
              <Button
                type="submit"
                loading={update.isPending}
                disabled={update.isPending || isHidden}
              >
                {tCommon('actions.save')}
              </Button>
            </div>
            {/* One place for both, kept when empty: neither moves a button (UL-836). */}
            <div className="grid text-right *:[grid-area:1/1]">
              <WaitingNote isShown={isHidden}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
              <p role="alert" className="text-caption font-medium text-danger">
                {isSaveFailed ? t('edit.saveFailed') : null}
              </p>
            </div>
          </div>
        </form>
      </Conceal>
      <ProjectConflictDialog
        conflicts={asked?.conflicts ?? []}
        isShown={asked?.isShown === true}
        isWaiting={isHidden}
        onSaveMine={saveMine}
        onKeepTheirs={keepTheirs}
        onClose={closeWindow}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // The browser gives no focus to what is hidden.
          if (isHidden) retryRef.current?.focus();
          else titleRef.current?.focus({ preventScroll: true });
        }}
      />
    </>
  );
}
