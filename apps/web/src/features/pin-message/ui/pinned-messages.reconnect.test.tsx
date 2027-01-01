import { vi } from 'vitest';
import { PIN_REMOVED_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { useLiveChannelPins } from '../model/live-pins';
import { PinnedMessages } from './pinned-messages';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'team';
const SECRET = 'Secret plan';
const id = (end: string) => `0198e99f-5b4d-7b3f-b58f-0e675c876e${end}`;
const CHANNEL = id('c1');
const ann = { id: id('a1'), name: 'Ann' };
const AT = '2026-12-10T09:00:00.000Z';

const message = {
  id: id('b1'),
  seq: '1',
  channelId: CHANNEL,
  authorId: ann.id,
  clientMsgId: id('b2'),
  body: SECRET,
  createdAt: AT,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const useEvents = useChannelAccessEvents;

function LivePins() {
  useLiveChannelPins(CHANNEL);
  return (
    <PinnedMessages workspaceSlug={SLUG} channelId={CHANNEL} canChange onJump={() => undefined} />
  );
}

resetReconnectsAround();

reconnectTests({
  name: 'pinned messages',
  url: `/api/channels/${CHANNEL}/pins`,
  body: {
    pins: [
      { channelId: CHANNEL, messageId: message.id, pinnedById: ann.id, pinnedAt: AT, message },
    ],
  },
  ui: <LivePins />,
  opener: /Pinned/,
  event: [PIN_REMOVED_EVENT, { channelId: CHANNEL, messageId: id('b9') }],
  useEvents,
  shown: SECRET,
});
