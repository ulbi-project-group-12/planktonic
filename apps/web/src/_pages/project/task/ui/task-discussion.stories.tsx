import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { MessageResponse, ThreadReplyResponse } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { TaskDiscussion } from './task-discussion';

const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876e02';
const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876e03';
const MARIA = '0198e99f-5b4d-7b3f-b58f-0e675c876e04';
const REPLIES = `*/api/channels/${CHANNEL}/messages/${ROOT}/replies`;

const root: MessageResponse = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: MARIA,
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'Запускаем в пятницу? The **checklist** is in the docs.',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const reply = (
  threadSeq: number,
  body: string,
  change: Partial<ThreadReplyResponse> = {},
): ThreadReplyResponse => ({
  channelId: CHANNEL,
  authorId: threadSeq % 2 === 0 ? MARIA : ANN,
  createdAt: root.createdAt,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
  id: `019a8f00-0000-7000-8000-aaaa${String(threadSeq).padStart(8, '0')}`,
  clientMsgId: `019a8f00-0000-7000-8000-cccc${String(threadSeq).padStart(8, '0')}`,
  body,
  parentId: ROOT,
  threadSeq,
  ...change,
});

const replies = [
  reply(1, `<@${MARIA}> yes, if the tests are green`),
  reply(2, 'Договорились', { editedAt: root.createdAt, version: 2 }),
  reply(3, '', { deletedAt: root.createdAt, version: 2 }),
  reply(4, `https://example.com/${'a-very-long-link-without-a-place-to-break-'.repeat(3)}`),
];

const meta = {
  title: 'pages/TaskDiscussion',
  component: TaskDiscussion,
  args: {
    workspaceSlug: 'alpha-team',
    thread: { readable: true, rootId: ROOT, channelId: CHANNEL },
  },
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
  // Between two others, as on the card: nothing around it moves.
  decorators: [
    (Story) => (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-8">
        <Story />
        <button type="button" className="self-start">
          Below
        </button>
      </div>
    ),
  ],
} satisfies Meta<typeof TaskDiscussion>;

export default meta;
type Story = StoryObj<typeof meta>;

interface ThreadApi {
  stored?: readonly ThreadReplyResponse[];
  /** How many replies one page has. */
  pageSize?: number;
  /** Answers every read of the thread instead. */
  list?: () => Response;
  /** Answers a sent reply. */
  send?: (sent: ThreadReplyResponse) => Response;
}

const withThread = ({
  stored = replies,
  pageSize = 50,
  list,
  send = (sent) => HttpResponse.json(sent, { status: 201 }),
}: ThreadApi = {}): NonNullable<Story['loaders']> => [
  async () => {
    let thread = [...stored];
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/workspaces/alpha-team/members', () =>
          HttpResponse.json([
            { userId: ANN, name: 'Ann Lee', role: 'MEMBER' },
            { userId: MARIA, name: 'Мария Соколова', role: 'MEMBER' },
          ]),
        ),
        http.get(REPLIES, ({ request }) => {
          if (list) return list();
          const after = Number(new URL(request.url).searchParams.get('afterThreadSeq'));
          const rest = thread.filter(({ threadSeq }) => threadSeq > after);
          return HttpResponse.json({
            root,
            replies: rest.slice(0, pageSize),
            hasMore: rest.length > pageSize,
          });
        }),
        http.post(REPLIES, async ({ request }) => {
          const { body, clientMsgId } = (await request.json()) as ThreadReplyResponse;
          const answer = send(reply(thread.length + 1, body, { clientMsgId }));
          if (answer.ok) thread = [...thread, reply(thread.length + 1, body, { clientMsgId })];
          return answer;
        }),
      ],
    });
    return {};
  },
];

const refused = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: 'refused' }, { status });

export const Default: Story = {
  loaders: withThread(),
};

export const NoReplies: Story = {
  loaders: withThread({ stored: [] }),
};

/** The first page of a long thread. */
export const LaterReplies: Story = {
  loaders: withThread({ pageSize: 2 }),
};

export const NoAccess: Story = { args: { thread: { readable: false } } };

/** Refused although the task says that it may be read. */
export const Refused: Story = {
  loaders: withThread({ list: () => refused(404, 'channel.not_found') }),
};

export const LoadFailed: Story = {
  loaders: withThread({ list: () => new HttpResponse(null, { status: 503 }) }),
};

/** Sending is forbidden: an archived channel. */
export const CannotReply: Story = {
  loaders: withThread({ send: () => refused(403, 'message.send_forbidden') }),
};

/** The answer to a reply is lost. */
export const LostAnswer: Story = {
  loaders: withThread({ send: () => new HttpResponse(null, { status: 502 }) }),
};
