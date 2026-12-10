'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Headphones, Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react';
import { useStore } from 'zustand';
import { Button, Typography } from '@/shared/ui';
import { getVoiceRoomStore, type VoiceRoomStore } from '../model/voice-room-store';

interface VoiceRoomControlsProps {
  workspaceSlug: string;
  channelId: string;
  /** Archived channels have no room: the api refuses their token. */
  disabled?: boolean;
  /** Tests and stories pass their own store; the app uses the tab's one. */
  store?: VoiceRoomStore;
}

/**
 * The channel's voice room (UL-443): join, mute or unmute the microphone, leave. A call keeps
 * running when the user opens another channel; there these controls say so and offer Leave, or
 * Join to move the call here.
 *
 * The first button is always rendered in the same place (Join, Move call here or Leave), so
 * React keeps its DOM node and keyboard focus stays on it when a click changes its role.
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
  const { join, leave, toggleMic, startAudio } = voiceStore.getState();

  const inCall = status !== 'idle';
  const here = inCall && callChannelId === channelId;
  const elsewhere = inCall && !here;
  const statusText = here ? t(`status.${status}`) : '';

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('label')}>
      {here ? (
        <Button
          type="button"
          variant="solid"
          palette="danger"
          size="s"
          onClick={() => void leave()}
        >
          <PhoneOff aria-hidden />
          {t('leave')}
        </Button>
      ) : (
        <Button
          type="button"
          variant="secondary"
          size="s"
          disabled={disabled}
          onClick={() => void join(workspaceSlug, channelId)}
        >
          <Headphones aria-hidden />
          {elsewhere ? t('switchHere') : t('join')}
        </Button>
      )}
      {here ? (
        <Button
          type="button"
          variant="secondary"
          size="s"
          disabled={status === 'connecting'}
          onClick={() => void toggleMic()}
        >
          {micEnabled ? <Mic aria-hidden /> : <MicOff aria-hidden />}
          {micEnabled ? t('mute') : t('unmute')}
        </Button>
      ) : null}
      {here && audioBlocked ? (
        <Button type="button" variant="subtle" size="s" onClick={() => void startAudio()}>
          <Volume2 aria-hidden />
          {t('enableAudio')}
        </Button>
      ) : null}
      {elsewhere ? (
        <Button type="button" variant="subtle" size="s" onClick={() => void leave()}>
          <PhoneOff aria-hidden />
          {t('leaveOther')}
        </Button>
      ) : null}
      <span className="sr-only" role="status">
        {statusText}
      </span>
      {here && (status === 'connecting' || status === 'reconnecting') ? (
        <Typography size="caption" color="text-secondary" aria-hidden>
          {statusText}
        </Typography>
      ) : null}
      {error && errorChannelId === channelId ? (
        <Typography size="caption" color="danger" role="alert">
          {t(`error.${error}`)}
        </Typography>
      ) : null}
    </div>
  );
}
