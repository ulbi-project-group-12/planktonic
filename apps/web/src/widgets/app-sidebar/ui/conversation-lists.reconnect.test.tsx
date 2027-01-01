import { vi } from 'vitest';
import { READ_UPDATED_EVENT } from '@app/contracts';
import { useChannelAccessEvents, useUnreadEvents } from '@/entities/channel';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { DirectMessages } from './direct-messages';
import { ProjectChannels } from './project-channels';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'team';
const KEY = 'WEB';
const SECRET = 'Secret plan';
const id = (end: string) => `0198e99f-5b4d-7b3f-b58f-0e675c876e${end}`;
const CHANNEL = id('c1');
const ann = { id: id('a1'), name: 'Ann' };
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };
const unread = { lastReadSeq: '1', unreadCount: 3, mentionCount: 0 };
const channel = { id: CHANNEL, name: 'general', type: 'PRIVATE', projectKey: KEY };

const useEvents = () => {
  useChannelAccessEvents();
  useUnreadEvents();
};
const readElsewhere = [
  READ_UPDATED_EVENT,
  { channelId: CHANNEL, lastReadSeq: '2', unreadCount: 2, mentionCount: 0 },
] as const;

resetReconnectsAround();

reconnectTests({
  name: 'direct messages',
  url: `${WORKSPACE}/direct-messages`,
  body: [{ channelId: CHANNEL, peer: { userId: ann.id, name: SECRET, active: true }, ...unread }],
  ui: <DirectMessages workspaceSlug={SLUG} />,
  event: readElsewhere,
  useEvents,
  shown: SECRET,
});

reconnectTests({
  name: 'group conversations',
  url: `${WORKSPACE}/group-conversations`,
  body: [
    {
      channelId: CHANNEL,
      type: 'GROUP',
      participants: [{ userId: ann.id, name: SECRET, active: true }],
      ...unread,
    },
  ],
  ui: <DirectMessages workspaceSlug={SLUG} />,
  event: readElsewhere,
  useEvents,
  shown: SECRET,
});

reconnectTests({
  name: 'the channels of a project',
  url: `${PROJECT}/channels`,
  body: [{ ...channel, name: SECRET, description: null, archivedAt: null, ...unread }],
  ui: <ProjectChannels {...project} />,
  event: readElsewhere,
  useEvents,
  shown: SECRET,
});
