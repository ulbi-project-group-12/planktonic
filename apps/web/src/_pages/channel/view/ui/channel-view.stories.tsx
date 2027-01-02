import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, delay, http } from 'msw';
import type { RequestHandler } from 'msw';
import { UpdateChannelMemberRoleRequestSchema } from '@app/contracts';
import { startApiMocks } from '@/shared/api-mocks';
import { ChannelView } from './channel-view';

const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

const meta = {
  title: 'pages/ChannelView',
  component: ChannelView,
  args: { workspaceSlug: 'alpha-team', channelId: CHANNEL_ID },
  // The view fills its parent, as under the app's header: without a height the feed is empty.
  decorators: [
    (Story) => (
      <div className="h-svh">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: `/workspaces/alpha-team/channels/${CHANNEL_ID}`,
        segments: [
          ['workspaceSlug', 'alpha-team'],
          ['channelId', CHANNEL_ID],
        ],
      },
    },
  },
} satisfies Meta<typeof ChannelView>;

export default meta;
type Story = StoryObj<typeof meta>;

const withApiMocks = (...handlers: RequestHandler[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers,
    });
    return {};
  },
];

const workspaceDetailsHandler = http.get('*/api/workspaces/alpha-team', () =>
  HttpResponse.json({
    id: 'ws-alpha',
    name: 'Alpha Team',
    slug: 'alpha-team',
    role: 'OWNER',
    canCreateProject: true,
    aiEnabled: true,
  }),
);

const channelUrl = `*/api/workspaces/alpha-team/channels/${CHANNEL_ID}`;
const ADA_ID = '019a8f00-0000-7000-8000-000000000004';
const MARIA_ID = '019a8f00-0000-7000-8000-000000000201';

const messagesHandler = http.get(`*/api/channels/${CHANNEL_ID}/messages`, () =>
  HttpResponse.json({
    messages: [
      {
        id: '019a8f00-0000-7000-8000-000000000301',
        seq: '1',
        channelId: CHANNEL_ID,
        authorId: MARIA_ID,
        clientMsgId: '019a8f00-0000-7000-8000-000000000311',
        body: 'Привет! Обсуждаем здесь запуск?',
        createdAt: '2026-11-30T10:00:00.000Z',
      },
      {
        id: '019a8f00-0000-7000-8000-000000000302',
        seq: '2',
        channelId: CHANNEL_ID,
        authorId: ADA_ID,
        clientMsgId: '019a8f00-0000-7000-8000-000000000312',
        body: 'Да, сюда складываем **важные** решения и ссылки: [документация](https://example.com).',
        createdAt: '2026-11-30T10:02:00.000Z',
      },
    ],
    hasMore: false,
  }),
);

const membersHandler = http.get('*/api/workspaces/alpha-team/members', () =>
  HttpResponse.json([
    { userId: ADA_ID, name: 'Ada', role: 'OWNER' },
    { userId: MARIA_ID, name: 'Мария Соколова', role: 'ADMIN' },
  ]),
);

export const Default: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    membersHandler,
    messagesHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'general',
        description: 'Team discussions: news, questions and announcements.',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: true,
      }),
    ),
  ),
};

/** A notification channel with one pull request message (UL-332), signed by its stand-in. */
export const WithPullRequest: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    membersHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'pull-requests',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: true,
      }),
    ),
    http.get(`*/api/channels/${CHANNEL_ID}/messages`, () =>
      HttpResponse.json({
        messages: [
          {
            id: '019a8f00-0000-7000-8000-000000000303',
            seq: '1',
            channelId: CHANNEL_ID,
            authorId: ADA_ID,
            clientMsgId: '019a8f00-0000-7000-8000-000000000313',
            body: 'Pull request #12',
            createdAt: '2026-11-30T10:00:00.000Z',
            pullRequest: {
              number: 12,
              title: 'Add the launch checklist to the onboarding page',
              url: 'https://github.com/acme/web/pull/12',
              authorLogin: 'octocat',
              state: 'OPEN',
              ciState: 'FAILURE',
              reviewState: null,
              reviewRequested: 2,
            },
          },
        ],
        hasMore: false,
      }),
    ),
  ),
};

const LONG_HISTORY_SIZE = 5_000;

export const LongHistory: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    membersHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'long-history',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: true,
      }),
    ),
    http.get(`*/api/channels/${CHANNEL_ID}/messages`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const before = Number(params.get('beforeSeq') ?? LONG_HISTORY_SIZE + 1);
      const limit = Number(params.get('limit') ?? 50);
      const first = Math.max(1, before - limit);
      const messages = Array.from({ length: before - first }, (_, index) => {
        const seq = first + index;
        const suffix = String(seq).padStart(12, '0');
        const detail =
          seq % 5 === 0
            ? `\n\n${'A longer message about the channel and its history. '.repeat(8)}`
            : '';
        return {
          id: `019a8f00-0000-7000-8000-${suffix}`,
          seq: String(seq),
          channelId: CHANNEL_ID,
          authorId: seq % 2 === 0 ? ADA_ID : MARIA_ID,
          clientMsgId: `019a8f01-0000-7000-8000-${suffix}`,
          body: `Message ${String(seq)} · [reference](https://example.com)${detail}`,
          createdAt: '2026-11-30T10:00:00.000Z',
        };
      });
      return HttpResponse.json({ messages, hasMore: first > 1 });
    }),
  ),
};

function privateChannelStory(canManageChannel: boolean): Story {
  return {
    loaders: [
      async () => {
        let left = false;
        const removed = new Set<unknown>();
        await startApiMocks({
          workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
          handlers: [
            workspaceDetailsHandler,
            membersHandler,
            messagesHandler,
            http.get(channelUrl, () =>
              left
                ? new HttpResponse(null, { status: 404 })
                : HttpResponse.json({
                    id: CHANNEL_ID,
                    name: 'релизы',
                    description: 'Подготовка релизов команды.',
                    type: 'PRIVATE',
                    archivedAt: null,
                    canManageChannel,
                  }),
            ),
            http.post(`${channelUrl}/leave`, async () => {
              await delay(800);
              left = true;
              return new HttpResponse(null, { status: 204 });
            }),
            http.delete(`${channelUrl}/members/:userId`, ({ params }) => {
              removed.add(params.userId);
              return new HttpResponse(null, { status: 204 });
            }),
            http.post(`${channelUrl}/invites`, async ({ request }) => {
              const { recipientId } = (await request.json()) as { recipientId: string };
              return HttpResponse.json(
                {
                  id: '019a8f00-0000-7000-8000-000000000401',
                  recipientId,
                  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                },
                { status: 201 },
              );
            }),
            http.get(`${channelUrl}/members`, ({ request }) => {
              const includeBlocked =
                new URL(request.url).searchParams.get('includeBlocked') === 'true';
              return HttpResponse.json({
                canInvite: canManageChannel,
                inviteCandidates: canManageChannel
                  ? [{ userId: '019a8f00-0000-7000-8000-000000000202', name: 'Борис' }]
                  : [],
                members: [
                  {
                    userId: ADA_ID,
                    name: 'Ada',
                    role: canManageChannel ? 'ADMIN' : 'MEMBER',
                    canRemove: false,
                  },
                  {
                    userId: MARIA_ID,
                    name: 'Мария Соколова',
                    role: canManageChannel ? 'MEMBER' : 'ADMIN',
                    canRemove: canManageChannel,
                  },
                  // Listed only for whoever may remove them, and only when asked for (UL-1106).
                  ...(canManageChannel && includeBlocked
                    ? [
                        {
                          userId: '019a8f00-0000-7000-8000-000000000203',
                          name: 'Константин Константинопольский-Заречный',
                          role: 'MEMBER',
                          canRemove: true,
                          blocked: true,
                        },
                      ]
                    : []),
                ].filter(({ userId }) => !removed.has(userId)),
              });
            }),
          ],
        });
        return {};
      },
    ],
  };
}

/** With the AI assistant: the fullest header row (UL-1081). */
export const PrivateChannel: Story = { ...privateChannelStory(true), args: { aiAssistant: true } };
export const LeavePrivateChannel: Story = privateChannelStory(false);

export const ManageChannelRoles: Story = {
  loaders: [
    async () => {
      const members: { userId: string; name: string; role: 'ADMIN' | 'MEMBER' }[] = [
        { userId: ADA_ID, name: 'Ada', role: 'ADMIN' },
        { userId: MARIA_ID, name: 'Мария Соколова', role: 'MEMBER' },
      ];
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          workspaceDetailsHandler,
          membersHandler,
          messagesHandler,
          http.get(channelUrl, () =>
            HttpResponse.json({
              id: CHANNEL_ID,
              name: 'релизы',
              description: 'Подготовка релизов команды.',
              type: 'PUBLIC',
              archivedAt: null,
              canManageChannel: true,
            }),
          ),
          http.get(`${channelUrl}/members`, () =>
            HttpResponse.json({
              canInvite: false,
              inviteCandidates: [],
              members: members.map((member) => ({ ...member, canRemove: false })),
            }),
          ),
          http.patch(`${channelUrl}/members/:userId`, async ({ params, request }) => {
            const member = members.find(({ userId }) => userId === params.userId);
            if (!member) return new HttpResponse(null, { status: 404 });

            const { role } = UpdateChannelMemberRoleRequestSchema.parse(await request.json());
            if (
              member.role === 'ADMIN' &&
              role === 'MEMBER' &&
              !members.some((other) => other !== member && other.role === 'ADMIN')
            ) {
              return HttpResponse.json(
                { statusCode: 409, code: 'channel.last_admin', message: 'Last channel admin' },
                { status: 409 },
              );
            }

            member.role = role;
            return new HttpResponse(null, { status: 204 });
          }),
        ],
      });
      return {};
    },
  ],
};

export const Loading: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, async () => {
      await delay('infinite');
      return HttpResponse.json({});
    }),
  ),
};

export const NotFoundOrNoAccess: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json(
        { statusCode: 404, message: 'Channel not found', error: 'Not Found' },
        { status: 404 },
      ),
    ),
  ),
};

export const ServerError: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
};

export const Archived: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    membersHandler,
    messagesHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'general',
        description: 'Archived channel.',
        type: 'PUBLIC',
        archivedAt: '2026-11-30T12:00:00.000Z',
        canManageChannel: false,
      }),
    ),
  ),
};

/** The channel in Russian, whatever the toolbar says. */
export const DefaultRussian: Story = {
  args: { aiAssistant: true },
  globals: { locale: 'ru' },
  loaders: Default.loaders,
};

/** The "not found or no access" state in Russian. */
export const NotFoundOrNoAccessRussian: Story = {
  globals: { locale: 'ru' },
  loaders: NotFoundOrNoAccess.loaders,
};
