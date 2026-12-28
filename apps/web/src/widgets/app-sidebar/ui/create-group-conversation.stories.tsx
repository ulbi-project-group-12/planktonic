import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { screen, userEvent } from 'storybook/test';
import { startApiMocks } from '@/shared/api-mocks';
import { uuidv7 } from '@/shared/lib';
import { CreateGroupConversation } from './create-group-conversation';

const ME = '019a8f00-0000-7000-8000-000000000401';
const GROUP_ID = '019a8f00-0000-7000-8000-000000000402';
const names = ['Anna', 'Boris', 'Dmitry', 'Elena', 'Fedor', 'Galina', 'Ivan', 'Kira', 'Maria'];
const people = names.map((name, index) => ({
  userId: `019a8f00-0000-7000-8000-00000000050${String(index)}`,
  name,
}));

/** `members`: who is in the group that exists. */
const answeringIn = (members: typeof people, answers: (() => Response)[]) => [
  async () => {
    let asked = 0;
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.get('*/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me' })),
        http.get('*/api/workspaces/:slug/members', () =>
          HttpResponse.json(people.map((person) => ({ ...person, role: 'MEMBER' }))),
        ),
        http.get('*/api/workspaces/:slug/group-conversations', () =>
          HttpResponse.json([
            {
              channelId: GROUP_ID,
              participants: members.map((person) => ({ ...person, active: true })),
              lastReadSeq: '0',
              unreadCount: 0,
              mentionCount: 0,
            },
          ]),
        ),
        http.post('*/api/workspaces/:slug/group-conversations', () => {
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          return answer?.();
        }),
      ],
    });
    return {};
  },
];
/** The answers to the creations of a story, in turn; the last one repeats. */
const answering = (...answers: (() => Response)[]) => answeringIn(people.slice(0, 2), answers);
const created = () => HttpResponse.json({ channelId: GROUP_ID }, { status: 201 });
const lost = () => HttpResponse.error();
const refused = (statusCode: number, code: string, more: object = {}) => {
  const body = { statusCode, code, message: 'Refused', error: 'Error', ...more };
  return () => HttpResponse.json(body, { status: statusCode });
};
const keyUsed = (channelId: string | null) =>
  refused(409, 'channel.client_request_id_reused', { channelId });

// Both languages: the stories also run in Russian.
const press = async (name: RegExp) => {
  await userEvent.click(await screen.findByRole('button', { name }));
};
const choose = async (name: string) => {
  await userEvent.click(await screen.findByRole('checkbox', { name }));
};
const openAndChoose = async () => {
  await press(/^(New group conversation|Новая групповая переписка)$/);
  await choose('Anna');
  await choose('Boris');
};
const create = async (result: RegExp) => {
  await press(/^(Create conversation|Создать переписку)$/);
  // Not any alert: the one of the request before stays on screen. Its text is there twice.
  await screen.findAllByText(result);
};
const UNCLEAR = /^(The conversation may already be created|Возможно, переписка уже создана)$/;
const EARLIER =
  /^(A conversation with your earlier choice already exists|Переписка с прежним выбором уже есть)$/;
const LEFT = /^(The conversation was already created|Переписка уже была создана)$/;
const FAILED = /^(Could not create the group conversation|Не удалось создать групповую переписку)$/;

const meta = {
  title: 'widgets/AppSidebar/CreateGroupConversation',
  component: CreateGroupConversation,
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
  args: { workspaceSlug: 'team' },
  // A request is remembered by its workspace: each story has its own.
  render: function Render(_args, { id }) {
    const [slug] = useState(() => `team-${uuidv7()}`);
    return <CreateGroupConversation key={id} workspaceSlug={slug} />;
  },
} satisfies Meta<typeof CreateGroupConversation>;

export default meta;
type Story = StoryObj<typeof meta>;

// Its own answer: the handlers of the story opened before stay until the next `startApiMocks`.
export const Default: Story = { loaders: answering(created), play: openAndChoose };

/** The answer was lost: the group may be there. */
export const Unclear: Story = {
  loaders: answering(lost),
  play: async () => {
    await openAndChoose();
    await create(UNCLEAR);
  },
};

export const UnclearRussian: Story = { ...Unclear, globals: { locale: 'ru' } };

/** The same, and other people were chosen since. */
export const UnclearEdited: Story = {
  loaders: answering(lost),
  play: async () => {
    await openAndChoose();
    await create(UNCLEAR);
    await choose('Dmitry');
  },
};

/** Other people were refused: the group of the earlier choice exists. */
export const EarlierExists: Story = {
  loaders: answering(lost, keyUsed(GROUP_ID)),
  play: async () => {
    await openAndChoose();
    await create(UNCLEAR);
    await choose('Dmitry');
    await create(EARLIER);
  },
};

export const EarlierExistsRussian: Story = { ...EarlierExists, globals: { locale: 'ru' } };

/** People with long names: the link stays in sight. */
export const EarlierExistsLongNamesRussian: Story = {
  ...EarlierExistsRussian,
  loaders: answeringIn(
    people.slice(0, 4).map((person) => ({
      ...person,
      name: `${person.name}-Maximiliana Konstantinopolskaya-Rozhdestvenskaya`,
    })),
    [lost, keyUsed(GROUP_ID)],
  ),
};

/** The group was created, and the reader has left it since. */
export const AlreadyLeft: Story = {
  loaders: answering(lost, keyUsed(null)),
  play: async () => {
    await openAndChoose();
    await create(UNCLEAR);
    await create(LEFT);
  },
};

/** A refusal while an earlier request is still unclear: the longest message. */
export const RefusedInDoubtRussian: Story = {
  loaders: answering(lost, refused(404, 'workspace.member_not_found')),
  play: async () => {
    await openAndChoose();
    await create(UNCLEAR);
    await create(FAILED);
  },
  globals: { locale: 'ru' },
};
