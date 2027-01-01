import { vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { TaskHistory } from './task-history';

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
const ann = { id: id('a1'), name: 'Ann' };
const AT = '2026-12-10T09:00:00.000Z';
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };

const useEvents = () => {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
};

resetReconnectsAround();

reconnectTests({
  name: 'the history of a task',
  url: `${PROJECT}/tasks/WEB-1/events`,
  body: {
    events: [
      {
        id: '3',
        kind: 'TITLE',
        actorType: 'USER',
        actor: ann,
        deliveryId: null,
        before: 'Draft',
        after: SECRET,
        createdAt: AT,
      },
    ],
    nextCursor: null,
  },
  ui: <TaskHistory {...project} taskKey="WEB-1" version={1} />,
  useEvents,
  shown: SECRET,
});
