'use client';

import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  isDaylightSavingRiskTime,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
  STANDUP_WEEKDAYS,
} from '@app/contracts';
import {
  standupKeys,
  StandupSettingsConflictError,
  useStandupSettings,
  useUpdateStandupSettings,
} from '@/entities/standup';
import {
  getApiIssues,
  hasApiStatus,
  isApiError,
  SessionRefreshError,
  type StandupGetSettings200,
  useApiErrorText,
  useUnconfirmed,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { getBrowserTimeZone, observesDaylightSaving, TIMEZONE_OPTIONS } from '@/shared/i18n';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Checkbox,
  Conceal,
  Field,
  Input,
  Select,
  Spinner,
  Switch,
  Typography,
  UnconfirmedNotice,
  WaitingNote,
} from '@/shared/ui';
import {
  agreeToReplace,
  changePart,
  conflictsOf,
  type Drafts,
  type QuestionRow,
  rememberSent,
  type StandupParts,
  toParts,
  toRequest,
  toStored,
  withDrafts,
  withEverything,
  withoutParts,
} from '../model/drafts';
import { standupFormSchema, type StandupValidationKey } from '../model/form-schema';
import { type StandupConflict, StandupConflictDialog } from './standup-conflict-dialog';

/** A field path of the form, as the api names it in `issues[].path` (`questions.0.text`). */
function isFormPath(path: string): boolean {
  return /^(?:channelId|localTime|days|tz|enabled|questions(?:\.\d+\.text)?)$/.test(path);
}

/** Whether the api may have stored what was sent: a refusal says no, and so does no session. */
function mayBeStored(error: unknown): boolean {
  if (error instanceof SessionRefreshError) return false;
  return !isApiError(error) || error.status >= 500;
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
      <StandupForm
        key={`${workspaceSlug}/${projectKey}`}
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        settings={settings.data}
      />
      {children}
    </main>
  );
}

/**
 * Each part of the form follows the stored settings until the person changes it (UL-1042). Only what
 * they have changed is sent, and a part that a colleague has changed too is replaced only on a yes.
 * Since a reconnect that no read of the settings has followed the form keeps its place, and only
 * what the person has changed is in view; nothing is saved until then (UL-1126).
 */
function StandupForm({
  workspaceSlug,
  projectKey,
  settings,
}: Omit<StandupSettingsProps, 'children'> & { settings: StandupGetSettings200 }) {
  const t = useTranslations('project.standups');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const update = useUpdateStandupSettings(workspaceSlug, projectKey);
  const unconfirmed = useUnconfirmed([standupKeys.settings(workspaceSlug, projectKey)]);
  const { isHidden } = unconfirmed;
  const { config, channels } = settings;
  const [drafts, setDrafts] = useState<Drafts>({});
  const [isChecked, setIsChecked] = useState(false);
  const [invalidPresses, setInvalidPresses] = useState(0);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  /**
   * The open window, or the closed one while it fades out. What it shows stays as it was when it
   * opened: a yes is a yes to what was read, and the save asks again about anything newer.
   */
  const [asked, setAsked] = useState<{
    conflict: StandupConflict;
    stored: StandupGetSettings200;
    isShown: boolean;
  }>();
  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const newRowId = useId();
  const newRowsRef = useRef(0);

  // A 403 on save means the role went since the page loaded: the settings stay on screen, read-only
  // (the refetched settings say canManage: false as well).
  const isForbidden = hasApiStatus(update.error, 403);
  const isReadOnly = !settings.canManage || isForbidden;
  // What an admin has seen keeps its place when the right goes: no button moves (UL-836).
  const [hasManaged, setHasManaged] = useState(settings.canManage);
  if (settings.canManage && !hasManaged) setHasManaged(true);
  // While a save is in flight nothing can be edited: an edit made meanwhile would be dropped with
  // what was sent.
  const isLocked = isReadOnly || update.isPending;

  const partsOf = (now: StandupGetSettings200['config']) =>
    toParts(now, {
      questions: [
        t('defaultQuestions.done'),
        t('defaultQuestions.plan'),
        t('defaultQuestions.blockers'),
      ],
      tz: getBrowserTimeZone(),
    });
  const stored = toStored(config);
  const valuesOf = (from: Drafts) => withDrafts(partsOf(config), from, stored);
  const values = valuesOf(drafts);
  const { enabled, channelId, schedule, questions } = values;

  // The admin's own choice has left the list (archived, closed). It stays empty until the next one,
  // whatever is read then: the saved channel, or the lost one coming back, is not put in without a
  // word.
  const choice = drafts.channelId?.value;
  const isChoiceGone = choice === '';
  if (choice && !channels.some(({ id }) => id === choice)) {
    setDrafts(changePart(drafts, 'channelId', '', stored));
  }

  // The api lists the project's active public channels (the only ones every member can read) and
  // the configured one, even once archived, so the field can still name it. A configured channel
  // the caller may not know is not listed and its id is null (UL-856).
  const channelOptions = channels.map(({ id, name, archivedAt }) => ({
    value: id,
    label: archivedAt === null ? `# ${name}` : t('channelArchived', { name }),
  }));
  const isChannelArchived = channels.some(
    ({ id, archivedAt }) => id === config?.channelId && archivedAt !== null,
  );
  const isChannelHidden = config !== null && config.channelId === null;

  const issuesOf = ({ schedule: when, ...rest }: StandupParts) =>
    standupFormSchema.safeParse({ ...rest, ...when }).error?.issues ?? [];
  const issues = isChecked ? issuesOf(values) : [];
  const apiIssues = getApiIssues(update.error).filter(({ path }) => isFormPath(path));
  const errorOf = (path: string) => {
    const key = issues.find((issue) => issue.path.join('.') === path)?.message as
      StandupValidationKey | undefined;
    if (key === 'questionTooLong') {
      return t('validation.questionTooLong', { max: STANDUP_QUESTION_MAX_LENGTH });
    }
    if (key === 'questionsTooMany') {
      return t('validation.questionsTooMany', { max: STANDUP_QUESTIONS_MAX });
    }
    if (key) return t(`validation.${key}`);
    const refused = apiIssues.find((issue) => issue.path === path);
    return refused && errorText(refused);
  };

  const onEdit = () => {
    setSavedAt(null);
    // A failed save's message belongs to the values that were sent: an edit clears it.
    if (update.isError) update.reset();
  };
  const change = <Part extends keyof StandupParts>(part: Part, value: StandupParts[Part]) => {
    setDrafts((now) => changePart(now, part, value, stored));
    onEdit();
  };
  const changeSchedule = (changed: Partial<StandupParts['schedule']>) => {
    change('schedule', { ...schedule, ...changed });
  };
  const moveQuestion = (from: number, to: number) => {
    const rows = [...questions];
    rows.splice(to, 0, ...rows.splice(from, 1));
    change('questions', rows);
  };

  // The focus goes to the first field with an error, once it has one.
  useEffect(() => {
    if (invalidPresses === 0) return;
    formRef.current
      ?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid] button')
      ?.focus();
  }, [invalidPresses]);

  const save = (from: Drafts) => {
    if (update.isPending || isReadOnly || isHidden) return;
    if (issuesOf(valuesOf(from)).length > 0) {
      setIsChecked(true);
      setInvalidPresses((count) => count + 1);
      return;
    }
    setSavedAt(null);
    const sent = config === null ? withEverything(from, valuesOf(from)) : from;
    update.mutate(toRequest(sent), {
      onSuccess: (saved) => {
        setDrafts({});
        setIsChecked(false);
        setSavedAt(saved.config?.updatedAt ?? null);
      },
      onError: (error) => {
        if (error instanceof StandupSettingsConflictError) {
          const now = error.settings;
          const parts = conflictsOf(sent, now);
          setDrafts(sent);
          if (parts.length === 0) {
            setAsked(undefined);
            return;
          }
          setAsked({
            conflict: {
              parts,
              mine: valuesOf(sent),
              theirs: partsOf(now.config),
              channels: now.channels,
            },
            stored: now,
            isShown: true,
          });
        } else if (mayBeStored(error)) setDrafts(rememberSent(sent));
      },
    });
  };

  const closeWindow = () => {
    setAsked((now) => now && { ...now, isShown: false });
  };
  const saveMine = () => {
    if (!asked) return;
    const agreed = agreeToReplace(drafts, asked.conflict.parts, toStored(asked.stored.config));
    setDrafts(agreed);
    closeWindow();
    save(agreed);
  };
  const keepTheirs = () => {
    if (!asked) return;
    setDrafts(withoutParts(drafts, asked.conflict.parts));
    closeWindow();
    onEdit();
  };

  const channelHint = () => {
    if (isChoiceGone && channelOptions.length > 0) return t('channelGoneHint');
    if (isChannelArchived) return t('channelArchivedHint');
    if (channelOptions.length === 0) return t('noChannels');
    return isChannelHidden && !isReadOnly ? t('channelHiddenHint') : t('channelHint');
  };

  /** What the last save came to. A refusal shown next to its field needs no second text. */
  const failure = () => {
    if (isHidden) return null;
    if (isForbidden) return errorText({ code: 'standup.manage_forbidden' });
    if (hasManaged && !settings.canManage) return t('readOnly');
    if (!update.isError || apiIssues.length > 0) return null;
    // The window asks instead.
    return update.error instanceof StandupSettingsConflictError && asked ? null : t('saveFailed');
  };

  // Stays in view while the settings are hidden: what the person has put there themselves.
  const { schedule: whenDraft } = drafts;
  const isOwn = {
    days: whenDraft !== undefined && String(schedule.days) !== String(whenDraft.from?.days),
    localTime: whenDraft !== undefined && schedule.localTime !== whenDraft.from?.localTime,
    tz: whenDraft !== undefined && schedule.tz !== whenDraft.from?.tz,
  };
  const daysError = errorOf('days');
  const questionsError = errorOf('questions');

  return (
    <>
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
      <Conceal isConcealed={isHidden} className="flex flex-col gap-6">
        <div className="relative flex flex-col gap-2">
          <Typography as="h1" size="h3" ref={titleRef} tabIndex={-1} className="outline-none">
            {t('title')}
          </Typography>
          <Typography color="text-secondary">{t('description')}</Typography>
          {isHidden ? (
            // In place of the title, whose text says nothing of the project: any field below may
            // hold a change. It moves nothing (UL-836).
            <div className="absolute inset-0 flex flex-col justify-center">
              <UnconfirmedNotice
                unconfirmed={unconfirmed}
                loading={t('loading')}
                failed={t('loadFailed')}
                className="max-h-full"
                retryRef={retryRef}
                onFocusLost={() => {
                  titleRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          ) : null}
        </div>
        {!hasManaged && <Alert palette="info" title={t('readOnly')} />}
        <form
          ref={formRef}
          className="flex w-full flex-col gap-6"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save(drafts);
          }}
        >
          <div className={cn(drafts.enabled && 'visible')}>
            <Switch
              label={t('enabled')}
              checked={enabled}
              disabled={isLocked}
              onCheckedChange={(checked) => {
                change('enabled', checked);
              }}
            />
          </div>

          {/* Never in view while the settings are hidden: the channel may be closed by now. */}
          <Field label={t('channel')} hint={channelHint()} error={errorOf('channelId')}>
            <Select
              options={channelOptions}
              aria-label={t('channel')}
              placeholder={
                isChannelHidden && isReadOnly ? t('channelHidden') : t('channelPlaceholder')
              }
              disabled={isLocked}
              value={channelId ? [channelId] : []}
              onValueChange={([chosen]) => {
                if (chosen !== undefined) change('channelId', chosen);
                else {
                  setDrafts((now) => withoutParts(now, ['channelId']));
                  onEdit();
                }
              }}
            />
          </Field>

          <fieldset
            className={cn('flex flex-col gap-2', isOwn.days && 'visible')}
            data-invalid={daysError === undefined ? undefined : ''}
          >
            <legend className="mb-2 text-caption font-medium">{t('days')}</legend>
            <div className="flex flex-wrap gap-4">
              {STANDUP_WEEKDAYS.map((day) => (
                <Checkbox
                  key={day}
                  label={t(`weekdays.${String(day)}` as 'weekdays.1')}
                  checked={schedule.days.includes(day)}
                  disabled={isLocked}
                  onCheckedChange={(checked) => {
                    changeSchedule({
                      days: checked
                        ? [...schedule.days, day].sort((a, b) => a - b)
                        : schedule.days.filter((value) => value !== day),
                    });
                  }}
                />
              ))}
            </div>
            {daysError !== undefined && (
              <Typography size="caption" color="danger" role="alert">
                {daysError}
              </Typography>
            )}
          </fieldset>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[160px_1fr]">
            <Field
              label={t('time')}
              hint={
                isDaylightSavingRiskTime(schedule.localTime) && observesDaylightSaving(schedule.tz)
                  ? t('timeDaylightSaving')
                  : undefined
              }
              error={errorOf('localTime')}
              className={cn(isOwn.localTime && 'visible')}
            >
              <Input
                type="time"
                step={60}
                disabled={isLocked}
                value={schedule.localTime}
                onChange={(event) => {
                  changeSchedule({ localTime: event.target.value });
                }}
              />
            </Field>
            <Field
              label={t('timeZone')}
              hint={t('timeZoneHint')}
              error={errorOf('tz')}
              className={cn(isOwn.tz && 'visible')}
            >
              <Select
                searchable
                options={TIMEZONE_OPTIONS}
                aria-label={t('timeZone')}
                disabled={isLocked}
                value={schedule.tz ? [schedule.tz] : []}
                onValueChange={([tz]) => {
                  changeSchedule({ tz: tz ?? '' });
                }}
              />
            </Field>
          </div>

          <fieldset className="flex flex-col gap-3">
            <legend className="mb-2 text-caption font-medium">{t('questions')}</legend>
            {questions.map((question, index) => (
              <div key={question.rowKey} className="flex items-start gap-2">
                <Field
                  className={cn('flex-1', question.isTyped && 'visible')}
                  label={<span className="sr-only">{t('questionLabel', { n: index + 1 })}</span>}
                  error={errorOf(`questions.${String(index)}.text`)}
                >
                  <Input
                    disabled={isLocked}
                    value={question.text}
                    onChange={({ target: { value: text } }) => {
                      const typed: QuestionRow = { ...question, text, isTyped: true };
                      change('questions', questions.with(index, typed));
                    }}
                  />
                </Field>
                {!isReadOnly && (
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      variant="subtle"
                      size="icon"
                      aria-label={t('moveUp', { n: index + 1 })}
                      disabled={isLocked || index === 0}
                      onClick={() => {
                        moveQuestion(index, index - 1);
                      }}
                    >
                      <ArrowUp aria-hidden size={16} />
                    </Button>
                    <Button
                      type="button"
                      variant="subtle"
                      size="icon"
                      aria-label={t('moveDown', { n: index + 1 })}
                      disabled={isLocked || index === questions.length - 1}
                      onClick={() => {
                        moveQuestion(index, index + 1);
                      }}
                    >
                      <ArrowDown aria-hidden size={16} />
                    </Button>
                    <Button
                      type="button"
                      variant="subtle"
                      size="icon"
                      aria-label={t('remove', { n: index + 1 })}
                      disabled={isLocked || questions.length === 1}
                      onClick={() => {
                        change('questions', questions.toSpliced(index, 1));
                      }}
                    >
                      <Trash2 aria-hidden size={16} />
                    </Button>
                  </div>
                )}
              </div>
            ))}
            {questionsError !== undefined && (
              <Typography size="caption" color="danger" role="alert">
                {questionsError}
              </Typography>
            )}
            {hasManaged && (
              <Button
                type="button"
                variant="secondary"
                className="w-fit"
                style={isReadOnly ? { visibility: 'hidden' } : undefined}
                disabled={isLocked || questions.length >= STANDUP_QUESTIONS_MAX}
                onClick={() => {
                  newRowsRef.current += 1;
                  const rowKey = `${newRowId}-${String(newRowsRef.current)}`;
                  change('questions', [...questions, { rowKey, text: '', isTyped: true }]);
                }}
              >
                <Plus aria-hidden size={16} />
                {t('addQuestion')}
              </Button>
            )}
          </fieldset>

          {hasManaged && (
            <div className="visible flex flex-col gap-2">
              <div
                className="flex justify-end"
                style={isReadOnly ? { visibility: 'hidden' } : undefined}
              >
                <Button
                  type="submit"
                  loading={update.isPending}
                  disabled={update.isPending || isHidden}
                >
                  {tCommon('actions.save')}
                </Button>
              </div>
              {/* One place for all, kept when empty: none moves what is around it (UL-836). */}
              <div className="grid min-h-10 text-right *:[grid-area:1/1]">
                <WaitingNote isShown={isHidden}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
                <p role="alert" className="text-caption font-medium text-danger">
                  {failure()}
                </p>
                <p role="status" className="text-caption font-medium text-success">
                  {savedAt !== null && savedAt === config?.updatedAt && !isHidden
                    ? t('saved')
                    : null}
                </p>
              </div>
            </div>
          )}
        </form>
      </Conceal>
      <StandupConflictDialog
        conflict={asked?.conflict}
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
