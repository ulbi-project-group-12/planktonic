'use client';

import { useQueryClient } from '@tanstack/react-query';
import { LoaderCircle } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { type SyntheticEvent, useEffect, useId, useRef, useState } from 'react';
import type { WorkspaceAiSettingsResponse } from '@app/contracts';
import {
  getApiErrorCode,
  getApiIssues,
  getSessionStamp,
  getWorkspaceAiSettingsGetQueryKey,
  getWorkspaceGetBySlugQueryKey,
  hasApiStatus,
  isApiError,
  rateLimitWaitMs,
  useApiErrorText,
  workspaceAiSettingsRemove,
  workspaceAiSettingsSave,
  workspaceAiSettingsTest,
} from '@/shared/api';
import { recheckAiOffered } from '@/entities/workspace';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Field,
  Input,
  Modal,
  Switch,
  Typography,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  type AiSettingsDraft,
  type AiSettingsField,
  type AiSettingsValues,
  changedEdits,
  type FieldProblem,
  storedValues,
  toRequest,
} from '../model/ai-settings-form';
import { AiCheckResult, type CheckOutcome } from './ai-check-result';
import { isRefusal } from './ai-refusal';
import { ReservedMessage } from './reserved-message';

const FIELDS = [
  'baseUrl',
  'chatModel',
  'apiKey',
  'dailyTokenBudget',
  'rpmLimit',
] as const satisfies readonly AiSettingsField[];

const STATES = ['shared', 'own', 'broken'] as const;

/** A long label wraps on a narrow screen with large text; on one line the height is the kit's own. */
const WRAPPING =
  'h-auto min-h-9 max-w-full py-1 text-center whitespace-normal desktop-s:h-auto desktop-s:min-h-10';

interface Notice {
  palette: 'warning' | 'danger';
  title: string;
}

interface WorkspaceAiSettingsProps {
  workspaceSlug: string;
  settings: WorkspaceAiSettingsResponse;
  /** Where the focus goes once there is nothing left to disconnect. */
  onRemoved: () => void;
  /** Takes the focus of a window that closes while the section is hidden. */
  onClosedHidden: () => void;
}

/**
 * No answer, or a server's or a gateway's failure: the change may have been made. The refusals the
 * api gives on purpose with a 5xx have a code of the AI settings.
 */
function isUnclear(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return error.status >= 500 && getApiErrorCode(error)?.code.startsWith('ai.') !== true;
}

export function WorkspaceAiSettings({
  workspaceSlug,
  settings: { available, own },
  onRemoved,
  onClosedHidden,
}: WorkspaceAiSettingsProps) {
  const t = useTranslations('workspace.aiModel');
  const tCommon = useTranslations('common.actions');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const isHidden = useIsConcealed();
  const id = useId();
  const queryKey = getWorkspaceAiSettingsGetQueryKey(workspaceSlug);

  const [draft, setDraft] = useState<AiSettingsDraft | null>(null);
  // Only whether something is typed: the key itself stays in its input, which React does not own.
  const [hasKey, setHasKey] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const [problems, setProblems] = useState<Partial<Record<AiSettingsField, string>>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<'save' | 'remove' | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [outcome, setOutcome] = useState<CheckOutcome | null>(null);
  /** Grows with every check, save and disconnect: the answer of an older check is dropped. */
  const checkRef = useRef(0);
  /** Grows with every save and disconnect: a conflict of an older one is not told any more. */
  const changeRef = useRef(0);
  /** The address on the screen when the key was typed, or typed over it by hand since. */
  const keyAddressRef = useRef('');
  const [isAsking, setIsAsking] = useState(false);
  /** Where the focus goes back to once the Save button is no longer disabled. */
  const focusBackRef = useRef<'save' | 'check' | null>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const checkButtonRef = useRef<HTMLButtonElement>(null);
  const disconnectRef = useRef<HTMLButtonElement>(null);
  /** The disconnect window leaves its focus to the heading, as the button has nothing to do. */
  const toHeadingRef = useRef(false);
  /** A form that has gone writes nothing: the one opened after it may hold newer settings. */
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const stored = storedValues(own);
  const values: AiSettingsValues = { ...stored, ...draft?.edits };
  const isDirty = hasKey || Object.keys(changedEdits(draft?.edits ?? {}, stored)).length > 0;
  const fieldId = (field: AiSettingsField) => `${id}-${field}`;

  // The key goes with the form that holds it. Set while rendering: React renders again at once.
  if (!available && hasKey) {
    setHasKey(false);
    setDraft((before) => (before && Object.keys(before.edits).length > 0 ? before : null));
  }

  // A browser takes the focus from a button that is disabled while it works. After a save the next
  // step is the check; after a failed one the button to press again.
  useEffect(() => {
    if (!focusBackRef.current || pending) return;
    const [first, second] =
      focusBackRef.current === 'check'
        ? [checkButtonRef.current, null]
        : [saveRef.current, checkButtonRef.current];
    const button = first && !first.disabled ? first : second;
    if (!button || button.disabled) return;
    focusBackRef.current = null;
    const { activeElement } = document;
    if (activeElement === document.body || activeElement === saveRef.current) button.focus();
  });

  /**
   * An edit that still changes something. One whose values are stored by now (a save whose answer
   * was lost) is over, and the next one begins on the version stored now.
   */
  const isEdited = (before: AiSettingsDraft | null): before is AiSettingsDraft =>
    before !== null && (hasKey || Object.keys(changedEdits(before.edits, stored)).length > 0);
  const forget = (field: AiSettingsField) => {
    setProblems((before) => ({ ...before, [field]: undefined }));
    setNotice(null);
  };
  const edit = <Field extends keyof AiSettingsValues>(
    field: Field,
    value: AiSettingsValues[Field],
  ) => {
    if (field !== 'enabled') forget(field);
    if (field === 'baseUrl') keyAddressRef.current = value as string;
    setDraft((before) => {
      const live = isEdited(before) ? before : null;
      const edits = changedEdits({ ...live?.edits, [field]: value }, stored);
      if (Object.keys(edits).length === 0 && !hasKey) return null;
      return { base: live ? live.base : (own?.version ?? null), edits };
    });
  };
  const typeKey = (typed: string) => {
    forget('apiKey');
    if (!hasKey) keyAddressRef.current = values.baseUrl;
    setHasKey(typed !== '');
    setDraft((before) => {
      if (typed !== '') {
        return isEdited(before) ? before : { base: own?.version ?? null, edits: {} };
      }
      return before && Object.keys(before.edits).length > 0 ? before : null;
    });
  };
  const clearKey = () => {
    if (keyRef.current) keyRef.current.value = '';
    setHasKey(false);
    setDraft((before) => (before && Object.keys(before.edits).length > 0 ? before : null));
  };
  const clearForm = () => {
    clearKey();
    setDraft(null);
    setProblems({});
  };
  const forgetCheck = () => {
    checkRef.current += 1;
    setIsChecking(false);
    setOutcome(null);
  };

  /** Also drops a read that was asked before. */
  const reread = () => queryClient.invalidateQueries({ queryKey, exact: true });
  const refused = () => {
    // Nothing of the settings shows until a read asked from now on succeeds.
    void queryClient.resetQueries({ queryKey, exact: true });
    void queryClient.invalidateQueries({
      queryKey: getWorkspaceGetBySlugQueryKey(workspaceSlug),
    });
  };
  const readCount = () => queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
  const cachedVersion = () =>
    queryClient.getQueryData<WorkspaceAiSettingsResponse>(queryKey)?.own?.version ?? null;
  /**
   * Puts the answer of a change into the cache, unless the next account is there by now, or the
   * form has gone: the one there now reads what the server holds. Nor over what was read since the
   * change was sent, unless that is what the change replaced: otherwise it may be
   * newer than the answer.
   */
  const write = async (
    next: WorkspaceAiSettingsResponse,
    session: ReturnType<typeof getSessionStamp>,
    sent: { reads: number; replaced: string | null },
  ) => {
    // A read that is given up here is asked again below: it may hold more than the answer.
    const wasReading = queryClient.isFetching({ queryKey, exact: true }) > 0;
    await queryClient.cancelQueries({ queryKey, exact: true });
    if (session !== getSessionStamp()) return false;
    if (!isMountedRef.current) {
      void reread();
      return false;
    }
    const version = cachedVersion();
    const isNewest =
      readCount() === sent.reads || (sent.replaced !== null && version === sent.replaced);
    // Only while the section is there: nothing is put back once it has gone.
    if (isNewest) {
      queryClient.setQueryData<WorkspaceAiSettingsResponse>(queryKey, (before) => before && next);
    }
    if (wasReading || !isNewest) void reread();
    return true;
  };

  /**
   * After a save refused for other settings: the edit moves to the version read now, which the
   * person is told about. Without that read it stays on its old one, and the api refuses it again.
   */
  const rebase = async (change: number, session: ReturnType<typeof getSessionStamp>) => {
    const before = readCount();
    await reread();
    if (change !== changeRef.current || session !== getSessionStamp()) return;
    const now = queryClient.getQueryData<WorkspaceAiSettingsResponse>(queryKey);
    if (!now || readCount() === before) {
      setNotice({ palette: 'danger', title: t('conflictUnread') });
      return;
    }
    const isKeyTyped = (keyRef.current?.value ?? '') !== '';
    setDraft((draft) => {
      const edits = changedEdits(draft?.edits ?? {}, storedValues(now.own));
      if (!draft || (Object.keys(edits).length === 0 && !isKeyTyped)) return null;
      return { base: now.own?.version ?? null, edits };
    });
    setNotice({ palette: 'warning', title: t('conflict') });
  };

  const problemText = (field: AiSettingsField, problem: FieldProblem) =>
    problem === 'required' && (field === 'baseUrl' || field === 'chatModel' || field === 'apiKey')
      ? t(`validation.${field}Required`)
      : t(`validation.${field}`);

  const showProblems = (next: Partial<Record<AiSettingsField, string>>) => {
    setProblems(next);
    const first = FIELDS.find((field) => next[field] !== undefined);
    if (first) document.getElementById(fieldId(first))?.focus();
  };

  const save = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (pending || isHidden || !isDirty) return;
    const typedKey = keyRef.current?.value ?? '';
    // A read has changed the address under the key: it is not sent where the person did not see.
    if (typedKey !== '' && keyAddressRef.current !== values.baseUrl) {
      clearKey();
      // Save is disabled now unless something else was edited.
      focusBackRef.current = 'save';
      setNotice({ palette: 'warning', title: t('keyCleared') });
      return;
    }
    const request = toRequest(
      { ...values, enabled: own !== null && values.enabled },
      typedKey,
      draft ? draft.base : (own?.version ?? null),
    );
    if ('problems' in request) {
      showProblems(
        Object.fromEntries(
          Object.entries(request.problems).map(([field, problem]) => [
            field,
            problemText(field as AiSettingsField, problem),
          ]),
        ),
      );
      return;
    }
    const session = getSessionStamp();
    const change = ++changeRef.current;
    /** A read that follows, which must not hold "Saving". */
    let afterwards: (() => Promise<unknown>) | undefined;
    setPending('save');
    setProblems({});
    setNotice(null);
    forgetCheck();
    const sent = { reads: readCount(), replaced: request.body.base };
    try {
      // Not a mutation: its variables, the key among them, would stay in the cache.
      const saved = await workspaceAiSettingsSave(workspaceSlug, request.body);
      if (session !== getSessionStamp() || !(await write(saved, session, sent))) return;
      clearForm();
      toast({ palette: 'success', title: t('saved') });
      focusBackRef.current = 'check';
    } catch (error) {
      if (session !== getSessionStamp()) return;
      focusBackRef.current = 'save';
      if (isRefusal(error)) {
        refused();
      } else if (hasApiStatus(error, 409)) {
        clearKey();
        setNotice({ palette: 'warning', title: t('conflictReading') });
        afterwards = () => rebase(change, session);
      } else if (isUnclear(error)) {
        // The api may have stored it.
        setNotice({ palette: 'danger', title: t('saveUnknown') });
        afterwards = reread;
      } else {
        const issues = getApiIssues(error).filter((issue) =>
          (FIELDS as readonly string[]).includes(issue.path),
        );
        if (issues.length > 0) {
          focusBackRef.current = null;
          showProblems(Object.fromEntries(issues.map((issue) => [issue.path, errorText(issue)])));
        } else {
          setNotice({ palette: 'danger', title: errorText(error) });
          if (hasApiStatus(error, 503)) afterwards = reread;
        }
      }
    } finally {
      setPending(null);
    }
    await afterwards?.();
  };

  const failureText = (error: unknown) => {
    if (hasApiStatus(error, 409)) return t('result.nothingStored');
    if (hasApiStatus(error, 429)) {
      const wait = rateLimitWaitMs(error);
      if (wait !== null) {
        return wait < 60_000
          ? t('result.retrySeconds', { count: Math.ceil(wait / 1000) })
          : t('result.retryMinutes', { count: Math.ceil(wait / 60_000) });
      }
    }
    // The switches of the server say it all themselves.
    const isSwitch = getApiErrorCode(error)?.code.startsWith('ai.') === true;
    return isSwitch ? errorText(error) : t('result.failed', { reason: errorText(error) });
  };

  const check = async () => {
    if (isChecking || pending || isHidden || !own || isDirty) return;
    const session = getSessionStamp();
    const asked = ++checkRef.current;
    const isLate = () => asked !== checkRef.current || session !== getSessionStamp();
    setIsChecking(true);
    setOutcome(null);
    setNotice(null);
    try {
      const { error } = await workspaceAiSettingsTest(workspaceSlug);
      if (isLate()) return;
      setOutcome({ version: own.version, error });
    } catch (error) {
      if (session !== getSessionStamp()) return;
      recheckAiOffered(queryClient, workspaceSlug, error);
      // Also of a check that a save has outdated since.
      if (isRefusal(error)) {
        refused();
        return;
      }
      if (isLate()) return;
      setOutcome({ failure: failureText(error) });
    } finally {
      if (asked === checkRef.current) setIsChecking(false);
    }
    // The last contact is new; the version is not, so an open form stays as it is.
    void reread();
  };

  const remove = async () => {
    if (pending || isHidden) return;
    const session = getSessionStamp();
    changeRef.current += 1;
    let isUnanswered = false;
    toHeadingRef.current = true;
    setPending('remove');
    setNotice(null);
    forgetCheck();
    const sent = { reads: readCount(), replaced: cachedVersion() };
    try {
      await workspaceAiSettingsRemove(workspaceSlug);
      if (session !== getSessionStamp()) return;
      if (!(await write({ available, own: null }, session, sent))) return;
      clearForm();
      toast({ palette: 'success', title: t('disconnected') });
    } catch (error) {
      if (session !== getSessionStamp()) return;
      toHeadingRef.current = false;
      if (isRefusal(error)) refused();
      else if (isUnclear(error)) {
        setNotice({ palette: 'danger', title: t('removeUnknown') });
        isUnanswered = true;
      } else setNotice({ palette: 'danger', title: errorText(error) });
    } finally {
      setPending(null);
      setIsAsking(false);
    }
    if (isUnanswered) await reread();
  };

  const isBroken = own?.enabled === true && (!available || !own.apiKeyUsable);
  const state = isBroken ? 'broken' : own?.enabled ? 'own' : 'shared';
  const detail = own
    ? t(own.enabled ? 'detail.on' : 'detail.off', { model: own.chatModel, url: own.baseUrl })
    : t('detail.none');
  const keyHint = !own
    ? t('apiKeyNewHint')
    : !own.apiKeyUsable
      ? t('apiKeyUnusableHint')
      : own.apiKeyLast4
        ? t('apiKeyKeepHint', { last4: own.apiKeyLast4 })
        : t('apiKeyKeepShortHint');
  const isSaving = pending === 'save';
  // Also during a disconnect, whose window can be closed: its success empties the form.
  const isLocked = pending !== null;
  // Of the settings on the screen: other ones may have been stored since.
  const shownOutcome =
    outcome && 'version' in outcome && outcome.version !== own?.version ? null : outcome;

  /** Every text the place under a field can show. */
  const roomFor = (field: AiSettingsField): string[] => {
    if (field === 'apiKey') {
      return [
        t('apiKeyNewHint'),
        // The widest four characters: the ones saved are not known before the first save.
        t('apiKeyKeepHint', { last4: 'MMMM' }),
        t('apiKeyKeepShortHint'),
        t('apiKeyUnusableHint'),
        t('validation.apiKeyRequired'),
        t('validation.apiKey'),
        errorText({ code: 'ai.provider_key_required' }),
        errorText({ code: 'validation.required' }),
      ];
    }
    const own = [t(`${field}Hint`), t(`validation.${field}`)];
    if (field === 'chatModel') return [...own, t('validation.chatModelRequired')];
    if (field !== 'baseUrl') return own;
    return [
      ...own,
      t('validation.baseUrlRequired'),
      errorText({ code: 'ai.provider_url_not_allowed' }),
    ];
  };
  const message = (field: AiSettingsField, hint: string) => (
    <ReservedMessage hint={hint} error={problems[field]} others={roomFor(field)} />
  );

  const text = (field: Exclude<AiSettingsField, 'apiKey'>, optional: boolean) => (
    <Field label={t(field)} hint={message(field, t(`${field}Hint`))}>
      <Input
        id={fieldId(field)}
        aria-invalid={problems[field] ? true : undefined}
        value={values[field]}
        inputMode={optional ? 'numeric' : undefined}
        autoComplete="off"
        spellCheck={false}
        readOnly={isLocked}
        onChange={(event) => {
          edit(field, event.target.value);
        }}
      />
    </Field>
  );

  const disconnect = (
    <Button
      ref={disconnectRef}
      type="button"
      variant="subtle"
      palette="danger"
      className={WRAPPING}
      disabled={!own || pending !== null}
      onClick={() => {
        toHeadingRef.current = false;
        setIsAsking(true);
      }}
    >
      {t('disconnect')}
    </Button>
  );

  const noticeAlert = notice ? <Alert palette={notice.palette} title={notice.title} /> : null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        {/* The headline has the room of its longest variant; the line below it is always one line. */}
        <div className="grid">
          {STATES.map((variant) =>
            variant === state ? (
              <Typography
                key={variant}
                as="p"
                weight="700"
                size="body-s"
                data-testid="ai-current"
                className="col-start-1 row-start-1"
              >
                {t(`current.${variant}`)}
              </Typography>
            ) : (
              <span
                key={variant}
                aria-hidden
                data-text={t(`current.${variant}`)}
                className="invisible col-start-1 row-start-1 text-body-s font-bold after:content-[attr(data-text)]"
              />
            ),
          )}
        </div>
        <Typography as="p" size="body-s" color="text-secondary" title={detail} className="truncate">
          {detail}
        </Typography>
        <Typography as="p" size="caption" color="text-secondary">
          {t('sharedHint')}
        </Typography>
      </div>

      {available ? (
        <form className="flex min-w-0 flex-col gap-4" noValidate onSubmit={save}>
          {text('baseUrl', false)}
          {text('chatModel', false)}
          <Field label={t('apiKey')} hint={message('apiKey', keyHint)}>
            <Input
              id={fieldId('apiKey')}
              aria-invalid={problems.apiKey ? true : undefined}
              ref={keyRef}
              type="password"
              // Not "off": browsers ignore that here and would fill in the password of this site.
              autoComplete="new-password"
              spellCheck={false}
              readOnly={isLocked}
              onChange={(event) => {
                typeKey(event.target.value);
              }}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            {text('dailyTokenBudget', true)}
            {text('rpmLimit', true)}
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4">
            <Typography as="h3" size="body-s" weight="700">
              {t('notice.title')}
            </Typography>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-body-s text-fg-secondary">
              <li>{t('notice.data')}</li>
              <li>{t('notice.search')}</li>
              <li>{t('notice.openRouter')}</li>
            </ul>
          </div>

          <Switch
            label={t('enabled')}
            checked={own !== null && values.enabled}
            disabled={!own || pending !== null}
            onCheckedChange={(checked) => {
              edit('enabled', checked);
            }}
          />
          <Typography as="p" size="caption" color="text-secondary">
            {t('order')}
          </Typography>

          <div className="flex flex-wrap gap-3">
            <Button
              ref={saveRef}
              type="submit"
              // Not `loading`: its spinner widens the button and moves the ones beside it.
              data-loading={isSaving || undefined}
              aria-busy={isSaving || undefined}
              className={cn(WRAPPING, 'relative')}
              disabled={!isDirty || pending !== null}
            >
              <span className={cn(isSaving && 'opacity-0')}>{tCommon('save')}</span>
              {isSaving ? <LoaderCircle aria-hidden className="absolute animate-spin" /> : null}
            </Button>
            <Button
              ref={checkButtonRef}
              type="button"
              variant="secondary"
              disabled={!own || isDirty || pending !== null}
              // Not `disabled` while it runs: the browser would drop the focus.
              aria-busy={isChecking || undefined}
              aria-disabled={isChecking || undefined}
              className={cn(WRAPPING, isChecking && 'cursor-default opacity-45')}
              onClick={() => void check()}
            >
              {t('check')}
            </Button>
            {disconnect}
          </div>
          {/* Below the buttons: what appears here moves none of them. */}
          {noticeAlert}
          <AiCheckResult isChecking={isChecking} outcome={shownOutcome} />
        </form>
      ) : (
        <>
          <Typography as="p" size="body-s">
            {t('unavailable')}
          </Typography>
          {own ? (
            <>
              <Typography as="p" size="body-s" color="text-secondary">
                {own.apiKeyLast4 ? t('savedKey', { last4: own.apiKeyLast4 }) : t('savedKeyShort')}
              </Typography>
              <div className="flex">{disconnect}</div>
            </>
          ) : null}
          {noticeAlert}
        </>
      )}

      {own && available ? (
        <Typography as="p" size="caption" color="text-secondary" className="wrap-break-word">
          {own.lastCheckedAt
            ? t('lastContact', {
                time: format.dateTime(new Date(own.lastCheckedAt), 'dateTime'),
                outcome: own.lastCheckError ? errorText({ code: own.lastCheckError }) : t('worked'),
              })
            : t('noContact')}
        </Typography>
      ) : null}

      <Modal
        isShown={isAsking}
        size="s"
        title={t('disconnectDialog.title')}
        onClose={() => {
          setIsAsking(false);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (toHeadingRef.current) onRemoved();
          else if (isHidden) onClosedHidden();
          else disconnectRef.current?.focus();
        }}
        secondaryAction={{
          label: tCommon('cancel'),
          onClick: () => {
            setIsAsking(false);
          },
        }}
        primaryAction={{
          label: t('disconnect'),
          palette: 'danger',
          disabled: pending !== null || isHidden,
          onClick: () => void remove(),
        }}
      >
        <p>{t('disconnectDialog.body')}</p>
        <WaitingNote isShown={isHidden}>{t('disconnectDialog.waits')}</WaitingNote>
      </Modal>
    </div>
  );
}
