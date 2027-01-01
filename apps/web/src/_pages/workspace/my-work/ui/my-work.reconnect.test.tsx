import { vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { MyMentionsSection } from './my-mentions-section';
import { MyTasksSection } from './my-tasks-section';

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
const column = { id: id('d1'), name: 'To do', category: 'TODO' };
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
const task = {
  id: id('e1'),
  key: 'WEB-1',
  number: 1,
  title: SECRET,
  status: 'TODO',
  column,
  author: ann,
  assignee: null,
  version: 1,
  priority: 'MEDIUM',
  dueAt: null,
};

const useEvents = () => {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
};

resetReconnectsAround();

reconnectTests({
  name: 'my tasks',
  url: `${WORKSPACE}/my-tasks`,
  body: [{ ...task, project: { key: KEY, name: 'Website' } }],
  ui: <MyTasksSection workspaceSlug={SLUG} />,
  useEvents,
  shown: SECRET,
});

reconnectTests({
  name: 'my mentions',
  url: `${WORKSPACE}/my-mentions`,
  body: {
    items: [
      {
        id: id('b3'),
        kind: 'USER',
        createdAt: AT,
        channel,
        message: { ...message, threadRootId: null, excerpt: SECRET, author: ann },
      },
    ],
    nextCursor: null,
  },
  ui: <MyMentionsSection workspaceSlug={SLUG} />,
  useEvents,
  shown: SECRET,
});
