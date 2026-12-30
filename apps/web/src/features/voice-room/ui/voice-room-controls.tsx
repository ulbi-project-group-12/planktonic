'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslations } from 'next-intl';
import {
  Headphones,
  LoaderCircle,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  PhoneOff,
  RotateCcw,
  Volume2,
} from 'lucide-react';
import { useStore } from 'zustand';
import { cn } from '@/shared/lib';
import { Button, Tooltip, Typography } from '@/shared/ui';
import {
  getVoiceRoomStore,
  MIC_ERRORS,
  type VoiceError,
  type VoiceRoomStore,
} from '../model/voice-room-store';

interface VoiceRoomControlsProps {
  workspaceSlug: string;
  channelId: string;
  /** Archived channels have no room: the api refuses their token. */
  disabled?: boolean;
  /** Tests and stories pass their own store; the app uses the tab's one. */
  store?: VoiceRoomStore;
}

/**
 * For this long after a call ended by itself, pressing Join does nothing: it takes the place of
 * a button the user may have been about to press, and joining opens the microphone.
 */
const REJOIN_GUARD_MS = 600;
/** A held Enter repeats the click: it would leave, join and leave again. */
function ignoreKeyRepeat(event: KeyboardEvent) {
  if (event.repeat) event.preventDefault();
}
/** Icon only on a narrow screen (UL-853); the text stays the button's name. */
const COMPACT_BUTTON = 'max-desktop-s:relative max-desktop-s:size-11 max-desktop-s:px-0';
const COMPACT_ICON = 'size-5 desktop-s:size-3.5';
const COMPACT_TEXT = 'max-desktop-s:sr-only';
/** A running call's buttons are icons at every width: with words they do not fit the header. */
const ICON_BUTTON = 'relative size-11 px-0 desktop-s:size-10';
const ICON = 'size-5';
/** From `desktop-s` up: a line of their own under the header's buttons, taking no width of the row. */
const UNDER_ROW = 'desktop-s:order-last desktop-s:w-0 desktop-s:min-w-full desktop-s:justify-end';
/** A call elsewhere keeps its words: two buttons side by side, each on up to two lines. */
const WORDED_BUTTON =
  'max-desktop-s:h-11 max-desktop-s:min-w-0 max-desktop-s:flex-1 max-desktop-s:shrink max-desktop-s:whitespace-normal max-desktop-s:px-2';

/**
 * The channel's voice room (UL-443): join, mute or unmute the microphone, leave. A call keeps
 * running when the user opens another channel; there these controls say so and offer Leave, or
 * Join to move the call here.
 *
 * The first button is always rendered in the same place (Join, Move call here or Leave), so
 * React keeps its DOM node and keyboard focus stays on it when a click changes its role.
 * Share screen / Stop sharing (UL-446) sits next to the microphone.
 */
export function VoiceRoomControls({
  workspaceSlug,
  channelId,
  disabled = false,
  store,
}: VoiceRoomControlsProps) {
  // getVoiceRoomStore touches `window`: create it on first render in the browser only.
  const [voiceStore] = useState(() => store ?? getVoiceRoomStore());
  const t = useTranslations('channel.voice');
  const status = useStore(voiceStore, (s) => s.status);
  const callChannelId = useStore(voiceStore, (s) => s.channelId);
  const micEnabled = useStore(voiceStore, (s) => s.micEnabled);
  const audioBlocked = useStore(voiceStore, (s) => s.audioBlocked);
  const error = useStore(voiceStore, (s) => s.error);
  const errorChannelId = useStore(voiceStore, (s) => s.errorChannelId);
  const screenSharing = useStore(voiceStore, (s) => s.screenSharing);
  const screenPending = useStore(voiceStore, (s) => s.screenPending);
  const { join, leave, toggleMic, retryMic, startAudio, toggleScreenShare } = voiceStore.getState();
  // The error notice unmounts when its action works; focus then moves to a button that stays.
  const primaryRef = useRef<HTMLButtonElement>(null);
  // Join and Leave are one button: the tooltip is Leave's, and Join has none.
  const [leaveTip, setLeaveTip] = useState(false);
  const micRef = useRef<HTMLButtonElement>(null);

  // Every end but the user's own Leave comes with an error.
  const endedByItselfRef = useRef(-Infinity);
  useEffect(
    () =>
      voiceStore.subscribe((next, previous) => {
        if (previous.status !== 'idle' && next.status === 'idle' && next.error !== null) {
          // Not `Date.now()`: a system clock set back would leave Join dead.
          endedByItselfRef.current = performance.now();
        }
      }),
    [voiceStore],
  );
  const joinUnlessJustEnded = () => {
    if (performance.now() - endedByItselfRef.current < REJOIN_GUARD_MS) return false;
    void join(workspaceSlug, channelId);
    return true;
  };
  // Whether a click of the running series (`detail` 1, 2, …) has joined or left. Join and Leave
  // take each other's place, so a double click on one must not press the other; a series whose
  // clicks did nothing so far still counts.
  const actedRef = useRef(false);
  const pressOnce = (event: MouseEvent, press: () => boolean) => {
    if (event.detail > 1 && actedRef.current) return;
    actedRef.current = press();
  };

  const inCall = status !== 'idle';
  const here = inCall && callChannelId === channelId;
  const elsewhere = inCall && !here;
  const statusText = here ? t(`status.${status}`) : '';
  const failed = error !== null && errorChannelId === channelId;
  // More than the Join button: the narrow header gives it a row of its own (UL-853).
  const ownRow = inCall || failed;

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        // From `desktop-s` up the buttons are items of the header's row, so that a caption can go
        // under all of them. A call elsewhere is said in words and takes a line of its own.
        elsewhere
          ? 'desktop-s:order-last desktop-s:basis-full desktop-s:justify-end'
          : 'desktop-s:contents',
        // The buttons start the row and its first line, so a status that comes or goes, or takes
        // several lines, never moves them under a finger (UL-836).
        ownRow && 'max-desktop-s:min-w-0 max-desktop-s:flex-1 max-desktop-s:items-start',
        // The call summary button is gone with the call: keep its place empty, so that a tap
        // meant for it does not land on Join again.
        failed && !inCall && 'max-desktop-s:not-[:has(+button)]:mr-13',
      )}
      role="group"
      // A new series of clicks, on any button here; a key press counts as one.
      onClickCapture={(event) => {
        if (event.detail <= 1) actedRef.current = false;
      }}
      aria-label={t('label')}
      data-voice-row={ownRow || undefined}
    >
      {/* One button in both states, inside one tooltip: it keeps its DOM node and the focus. */}
      <Tooltip
        content={t('leave')}
        open={here && leaveTip}
        onOpenChange={(next) => {
          setLeaveTip(here && next);
        }}
      >
        <Button
          ref={primaryRef}
          type="button"
          variant={here ? 'solid' : 'secondary'}
          palette={here ? 'danger' : undefined}
          size="s"
          disabled={!here && disabled}
          // A call in another channel is said in words: two icons would not.
          className={
            here
              ? ICON_BUTTON
              : elsewhere
                ? WORDED_BUTTON
                : // As high as its neighbours' row on a wide screen.
                  cn(COMPACT_BUTTON, 'desktop-s:h-10')
          }
          onKeyDown={ignoreKeyRepeat}
          onClick={(event) => {
            pressOnce(event, () => {
              if (!here) return joinUnlessJustEnded();
              void leave();
              return true;
            });
          }}
        >
          {here ? (
            <PhoneOff className={ICON} aria-hidden />
          ) : (
            <Headphones className={elsewhere ? undefined : COMPACT_ICON} aria-hidden />
          )}
          <span className={here ? 'sr-only' : elsewhere ? undefined : COMPACT_TEXT}>
            {here ? t('leave') : elsewhere ? t('switchHere') : t('join')}
          </span>
        </Button>
      </Tooltip>
      {here ? (
        <Tooltip content={micEnabled ? t('mute') : t('unmute')}>
          <Button
            ref={micRef}
            type="button"
            variant="secondary"
            size="s"
            disabled={status === 'connecting'}
            className={ICON_BUTTON}
            onClick={() => void toggleMic()}
          >
            {micEnabled ? (
              <Mic className={ICON} aria-hidden />
            ) : (
              <MicOff className={ICON} aria-hidden />
            )}
            <span className="sr-only">{micEnabled ? t('mute') : t('unmute')}</span>
          </Button>
        </Tooltip>
      ) : null}
      {here ? (
        <Tooltip content={screenSharing ? t('stopSharing') : t('shareScreen')}>
          <Button
            type="button"
            variant="secondary"
            size="s"
            disabled={status === 'connecting'}
            // Not `disabled` while the picker is open: that would drop keyboard focus.
            aria-disabled={screenPending || undefined}
            className={cn(ICON_BUTTON, 'aria-disabled:cursor-default aria-disabled:opacity-45')}
            onClick={() => {
              if (!screenPending) void toggleScreenShare();
            }}
          >
            {screenSharing ? (
              <MonitorOff className={ICON} aria-hidden />
            ) : (
              <MonitorUp className={ICON} aria-hidden />
            )}
            <span className="sr-only">{screenSharing ? t('stopSharing') : t('shareScreen')}</span>
          </Button>
        </Tooltip>
      ) : null}
      {here && audioBlocked ? (
        // From `desktop-s` up it is under the row: it comes and goes during a call, and in the
        // row it would move Leave, Mute and Share (UL-836).
        <div className={cn('contents desktop-s:flex desktop-s:basis-full', UNDER_ROW)}>
          <Button
            type="button"
            variant="subtle"
            size="s"
            className="relative max-desktop-s:size-11 max-desktop-s:px-0"
            onClick={() => void startAudio()}
          >
            <Volume2 className={COMPACT_ICON} aria-hidden />
            <span className={COMPACT_TEXT}>{t('enableAudio')}</span>
          </Button>
        </div>
      ) : null}
      {elsewhere ? (
        <Button
          type="button"
          variant="subtle"
          size="s"
          className={WORDED_BUTTON}
          onClick={() => void leave()}
        >
          <PhoneOff aria-hidden />
          {t('leaveOther')}
        </Button>
      ) : null}
      {/* One live region for the call: its state, then whether we are presenting. */}
      <span className="sr-only" role="status">
        {here && screenSharing ? `${statusText}. ${t('screen.youArePresenting')}` : statusText}
      </span>
      {here && (status === 'connecting' || status === 'reconnecting') ? (
        <Typography
          size="caption"
          color={status === 'reconnecting' ? 'warning' : 'text-secondary'}
          // Takes what the buttons leave; a line of its own only when that is too narrow to read.
          className={cn(
            'max-desktop-s:wrap-anywhere max-desktop-s:min-w-28 max-desktop-s:flex-1 max-desktop-s:basis-0 max-desktop-s:self-center',
            'desktop-s:basis-full desktop-s:text-right',
            UNDER_ROW,
          )}
          aria-hidden
        >
          {statusText}
        </Typography>
      ) : null}
      {error && failed ? (
        <VoiceErrorNotice
          error={error}
          inCall={here}
          onRetryMic={async () => {
            await retryMic();
            if (voiceStore.getState().micEnabled) micRef.current?.focus();
          }}
          onJoinAgain={(event) => {
            // The first button stays in place through join (Join, then Leave).
            primaryRef.current?.focus();
            pressOnce(event, joinUnlessJustEnded);
          }}
        />
      ) : null}
    </div>
  );
}

/** Errors after which the call is over and the user can start it again. */
const REJOIN_ERRORS: readonly VoiceError[] = [
  'removed',
  'roomClosed',
  'duplicate',
  'dropped',
  'connectFailed',
  'tokenFailed',
];

interface VoiceErrorNoticeProps {
  error: VoiceError;
  /** With the call's buttons beside it the notice takes a line; else it shares Join's. */
  inCall: boolean;
  /** Settles when the attempt is over: the button is busy until then. */
  onRetryMic: () => Promise<void>;
  onJoinAgain: (event: MouseEvent) => void;
}

/**
 * What went wrong and what the user can do (UL-445). A microphone error keeps the user in the
 * room as a listener and offers Try again with a hint where to allow access; a call that ended
 * says why and offers Join again. Each case has its own text.
 */
function VoiceErrorNotice({ error, inCall, onRetryMic, onJoinAgain }: VoiceErrorNoticeProps) {
  const t = useTranslations('channel.voice');
  const [retrying, setRetrying] = useState(false);
  const isMic = MIC_ERRORS.includes(error);
  const canRejoin = REJOIN_ERRORS.includes(error);
  return (
    <div
      role="alert"
      className={cn(
        'flex basis-full flex-wrap items-center gap-2 max-desktop-s:flex-nowrap',
        UNDER_ROW,
        inCall
          ? // The call summary button sits beside the buttons only: the text runs under it too.
            'max-desktop-s:-mr-13 max-desktop-s:shrink-0 max-desktop-s:basis-[calc(100%+3.25rem)]'
          : 'max-desktop-s:min-w-0 max-desktop-s:flex-1 max-desktop-s:basis-0',
      )}
    >
      <Typography
        size="caption"
        color="danger"
        className="max-desktop-s:min-w-0 max-desktop-s:flex-1"
      >
        {isMic ? (
          <>
            {/* The narrow button is an arrow alone: its text shows that arrow for the name. */}
            <span className="max-desktop-s:hidden">
              {t.markup(`error.${error}`, { retry: (name) => name })}
            </span>
            <span className="desktop-s:hidden">
              {t.rich(`error.${error}`, {
                retry: () => (
                  // The margin takes back the icon's own blank edge before the full stop.
                  <RotateCcw
                    className="-mr-0.5 inline size-3.5 align-text-bottom"
                    role="img"
                    aria-label={t('retryMic')}
                  />
                ),
              })}
            </span>
          </>
        ) : (
          t.markup(`error.${error}`, { retry: (name) => name })
        )}
      </Typography>
      {isMic ? (
        <Button
          type="button"
          variant="subtle"
          size="s"
          // Not `disabled` while it runs: that would drop keyboard focus.
          aria-disabled={retrying || undefined}
          aria-busy={retrying || undefined}
          // First in the narrow line: at its end the unread bar's Mark all read takes this place
          // when the microphone starts, and a second tap would lose the unread marks.
          className={cn(
            COMPACT_BUTTON,
            'aria-disabled:cursor-default aria-disabled:opacity-45 max-desktop-s:order-first',
          )}
          onClick={() => {
            if (retrying) return;
            setRetrying(true);
            void onRetryMic().finally(() => {
              setRetrying(false);
            });
          }}
        >
          {retrying ? (
            <LoaderCircle className={cn(COMPACT_ICON, 'animate-spin')} aria-hidden />
          ) : (
            <RotateCcw className={COMPACT_ICON} aria-hidden />
          )}
          <span className={COMPACT_TEXT}>{t('retryMic')}</span>
        </Button>
      ) : null}
      {canRejoin ? (
        <Button
          type="button"
          variant="subtle"
          size="s"
          className={COMPACT_BUTTON}
          onKeyDown={ignoreKeyRepeat}
          onClick={onJoinAgain}
        >
          {/* As an icon alone it must not look like the Join button beside it. */}
          <Headphones className="max-desktop-s:hidden" aria-hidden />
          <RotateCcw className="hidden size-5 max-desktop-s:block" aria-hidden />
          <span className={COMPACT_TEXT}>{t('joinAgain')}</span>
        </Button>
      ) : null}
    </div>
  );
}
