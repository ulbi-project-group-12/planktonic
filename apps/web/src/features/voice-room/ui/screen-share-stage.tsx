'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { MonitorUp } from 'lucide-react';
import type { RemoteTrack, Room } from 'livekit-client';
import { useStore } from 'zustand';
import { Button, Typography } from '@/shared/ui';
import { useScreenShares } from '../model/screen-shares';
import { getVoiceRoomStore, type VoiceRoomStore } from '../model/voice-room-store';

interface ScreenShareStageProps {
  channelId: string;
  /** Tests and stories pass their own store; the app uses the tab's one. */
  store?: VoiceRoomStore;
}

/**
 * Screen sharing in this channel's call (UL-446). Rule for several sharers: the newest share is
 * shown, the others are one click away. A share that ends (our button, the browser's "Stop
 * sharing", the sharer leaving) disappears for everyone, because the list follows the room.
 */
export function ScreenShareStage({ channelId, store }: ScreenShareStageProps) {
  const [voiceStore] = useState(() => store ?? getVoiceRoomStore());
  const t = useTranslations('channel.voice.screen');
  const room = useStore(voiceStore, (s) => (s.channelId === channelId ? s.room : null));
  const sharingOwn = useStore(voiceStore, (s) => s.channelId === channelId && s.screenSharing);
  const shares = useScreenShares(room);
  // The pick belongs to one room: identities may repeat in the next call.
  const [picked, setPicked] = useState<{ room: Room; identity: string } | null>(null);

  if (!room || (shares.length === 0 && !sharingOwn)) return null;

  // The picked share while it lasts, else the newest one.
  const pickedId = picked?.room === room ? picked.identity : null;
  const shown = shares.find((share) => share.identity === pickedId) ?? shares.at(-1);

  return (
    <section aria-label={t('label')} className="flex shrink-0 flex-col gap-2">
      {sharingOwn ? (
        <Typography size="caption" color="text-secondary" className="flex items-center gap-1">
          <MonitorUp className="size-3.5" aria-hidden />
          {t('youArePresenting')}
        </Typography>
      ) : null}
      {shown ? (
        <figure className="flex flex-col gap-1">
          <ScreenVideo track={shown.track} label={t('of', { name: shown.name })} />
          <figcaption>
            <Typography size="caption" color="text-secondary">
              {t('of', { name: shown.name })}
            </Typography>
          </figcaption>
        </figure>
      ) : null}
      {shares.length > 1 ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('switchLabel')}>
          {shares.map((share) => (
            <Button
              key={share.identity}
              type="button"
              variant={share === shown ? 'secondary' : 'subtle'}
              size="s"
              aria-current={share === shown ? 'true' : undefined}
              onClick={() => {
                setPicked({ room, identity: share.identity });
              }}
            >
              {t('show', { name: share.name })}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * One remote screen track in a `<video>`. `attach` starts playback itself; no `autoPlay`, which
 * the SDK leaves off on Safari to avoid its low-power play overlay. The share's sound plays
 * through the room's audio elements, for every sharer, whichever picture is shown.
 */
function ScreenVideo({ track, label }: { track: RemoteTrack; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [track]);
  return (
    <video
      ref={ref}
      aria-label={label}
      className="max-h-[60vh] w-full rounded-lg border border-line bg-sunken object-contain"
      playsInline
      muted
    />
  );
}
