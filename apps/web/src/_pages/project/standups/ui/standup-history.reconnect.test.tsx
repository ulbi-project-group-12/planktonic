import { vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { StandupHistory } from './standup-history';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'team';
const KEY = 'WEB';
const id = (end: string) => `0198e99f-5b4d-7b3f-b58f-0e675c876e${end}`;
const CHANNEL = id('c1');
const AT = '2026-12-10T09:00:00.000Z';
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };

const useEvents = useChannelAccessEvents;

resetReconnectsAround();

reconnectTests({
  name: 'the standup history',
  url: `${PROJECT}/standup/runs`,
  body: {
    runs: [
      {
        id: id('f2'),
        localDate: '2026-12-10',
        questions: [{ id: id('f3'), text: 'Done?' }],
        channelId: CHANNEL,
        threadRootId: id('f4'),
        answerCount: 7,
        createdAt: AT,
      },
    ],
    nextBefore: null,
  },
  ui: <StandupHistory {...project} />,
  shown: /7 answers/,
  useEvents,
});
