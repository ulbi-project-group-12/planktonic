'use client';

import { memo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import type { Participant } from 'livekit-client';
import { MicOff } from 'lucide-react';
import { useStore } from 'zustand';
import { cn } from '@/shared/lib';
import { Avatar, Typography } from '@/shared/ui';
import { useIsSpeaking, useVoiceParticipants, type VoiceParticipant } from '../model/participants';
import { getVoiceRoomStore, type VoiceRoomStore } from '../model/voice-room-store';

interface VoiceParticipantsProps {
  channelId: string;
  /** Tests and stories pass their own store; the app uses the tab's one. */
  store?: VoiceRoomStore;
}

/**
 * Who is in this channel's voice room (UL-444), shown while the user is in the call here: name
 * and avatar, a crossed-out microphone for whoever muted, and a ring around whoever is speaking.
 * Joins, leaves and mutes update the list; speaking re-renders only the speaker's row.
 */
export function VoiceParticipants({ channelId, store }: VoiceParticipantsProps) {
  const [voiceStore] = useState(() => store ?? getVoiceRoomStore());
  const t = useTranslations('channel.voice');
  const room = useStore(voiceStore, (s) => (s.channelId === channelId ? s.room : null));
  const participants = useVoiceParticipants(room, useLocale());

  if (!room) return null;

  return (
    <section aria-label={t('participants.label')} className="flex shrink-0 flex-col gap-2">
      <Typography size="caption" color="text-secondary">
        {t('participants.count', { count: participants.length })}
      </Typography>
      <ul className="flex flex-wrap gap-3">
        {participants.map((entry) => (
          <ParticipantRow
            key={entry.identity}
            identity={entry.identity}
            name={entry.name}
            isLocal={entry.isLocal}
            micEnabled={entry.micEnabled}
            participant={entry.participant}
            youLabel={t('participants.you')}
            mutedLabel={t('participants.muted')}
            speakingLabel={t('participants.speaking')}
          />
        ))}
      </ul>
    </section>
  );
}

interface ParticipantRowProps extends Omit<VoiceParticipant, 'participant'> {
  participant: Participant;
  youLabel: string;
  mutedLabel: string;
  speakingLabel: string;
}

/**
 * One participant. Props are primitives plus the stable `Participant`, so `memo` skips the rows
 * that did not change when someone else mutes; the speaking ring re-renders this row only.
 */
const ParticipantRow = memo(function ParticipantRow({
  identity,
  name,
  isLocal,
  micEnabled,
  participant,
  youLabel,
  mutedLabel,
  speakingLabel,
}: ParticipantRowProps) {
  const speaking = useIsSpeaking(participant);
  return (
    <li
      className="flex items-center gap-2"
      data-identity={identity}
      data-speaking={speaking || undefined}
    >
      <span
        className={cn(
          'inline-flex rounded-full ring-2 ring-offset-2 ring-offset-surface transition-shadow',
          speaking ? 'ring-success' : 'ring-transparent',
        )}
      >
        <Avatar name={name} size="s" />
      </span>
      <Typography size="caption" className="max-w-40 truncate" title={name}>
        {name}
        {isLocal ? ` ${youLabel}` : ''}
      </Typography>
      {micEnabled ? null : (
        <MicOff className="size-3.5 text-fg-muted" role="img" aria-label={mutedLabel} />
      )}
      {speaking ? <span className="sr-only">{speakingLabel}</span> : null}
    </li>
  );
});
