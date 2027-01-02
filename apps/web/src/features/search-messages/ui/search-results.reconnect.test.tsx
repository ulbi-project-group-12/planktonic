import { vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { SearchResults } from './search-results';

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
const AT = '2026-12-10T09:00:00.000Z';
const WORKSPACE = `/api/workspaces/${SLUG}`;
const channel = { id: CHANNEL, name: 'general', type: 'PRIVATE', projectKey: KEY };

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

resetReconnectsAround();

reconnectTests({
  name: 'search results',
  url: `${WORKSPACE}/search/messages`,
  body: {
    items: [
      {
        id: message.id,
        seq: '1',
        threadRootId: null,
        channel,
        author: ann,
        createdAt: AT,
        editedAt: null,
        text: SECRET,
        fragments: [{ text: SECRET, match: false }],
      },
    ],
    nextCursor: null,
    approximate: false,
  },
  ui: <SearchResults workspaceSlug={SLUG} q="plan" />,
  useEvents,
  shown: SECRET,
});
