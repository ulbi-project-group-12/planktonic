import { vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { ProjectBoard } from './project-board';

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
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };
const column = { id: id('d1'), name: 'To do', category: 'TODO' };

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
  name: 'the board',
  url: `${PROJECT}/board`,
  body: {
    columns: [{ ...column, position: 'a0', tasks: [{ ...task, position: 'a0' }] }],
  },
  ui: <ProjectBoard {...project} />,
  useEvents,
  shown: SECRET,
});
