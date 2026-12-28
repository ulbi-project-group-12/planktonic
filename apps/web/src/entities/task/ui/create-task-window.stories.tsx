import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { fn, screen, userEvent } from 'storybook/test';
import { startApiMocks } from '@/shared/api-mocks';
import { uuidv7 } from '@/shared/lib';
import { Button, Select } from '@/shared/ui';
import { CreateTaskWindow } from './create-task-window';

/** The answers to the requests of a story, in turn; the last one repeats. */
const answering = (...answers: (() => Response | Promise<Response>)[]) => [
  async () => {
    let asked = 0;
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.post('*/api/workspaces/:slug/projects/:key/tasks', () => {
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          return answer?.();
        }),
      ],
    });
    return {};
  },
];
const created = () => HttpResponse.json({ key: 'WEB-7' }, { status: 201 });
const lost = () => HttpResponse.error();
const refused = (statusCode: number, body: object) => () =>
  HttpResponse.json(
    { statusCode, message: 'Refused', error: 'Error', ...body },
    { status: statusCode },
  );
const keyUsed = (taskKey: string | null) =>
  refused(409, { code: 'task.client_request_id_reused', taskKey });

// Both languages: the stories also run in Russian.
const create = async (result: RegExp) => {
  await userEvent.click(
    await screen.findByRole('button', { name: /^(Create task|Создать задачу)$/ }),
  );
  // Not any alert: the one of the request before stays on screen. Its text is there twice (one
  // hidden).
  await screen.findAllByText(result);
};
const UNCLEAR = /^(The task may already be created|Возможно, задача уже создана)$/;
const EARLIER = /^(An earlier version is already created|Прежний вариант уже создан)$/;
const FAILED = /^(Couldn’t create the task|Не удалось создать задачу)$/;
const editTitle = async () => {
  await userEvent.type(await screen.findByLabelText(/^(Title|Название)/), ', version 18');
};

const PROJECTS = [
  { value: 'WEB', label: 'WEB — Website' },
  { value: 'OPS', label: 'OPS — Operations' },
];

const meta = {
  title: 'Entities/Task/CreateTaskWindow',
  component: CreateTaskWindow,
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
  args: {
    workspaceSlug: 'team',
    attemptId: 'story',
    title: 'New task',
    draft: {
      title: 'Update PostgreSQL',
      description: 'The version we run gets no fixes any more.\nPlan a window for the restart.',
      projectKey: 'WEB',
    },
    keptHint: '',
    isShown: true,
    onClose: fn(),
  },
  // A request is remembered by its window: each story has its own.
  render: function Render(args, { id }) {
    const [attemptId] = useState(uuidv7);
    const [isOpen, setIsOpen] = useState(true);
    return (
      <>
        <Button
          onClick={() => {
            setIsOpen(true);
          }}
        >
          Open
        </Button>
        <CreateTaskWindow
          key={id}
          {...args}
          attemptId={attemptId}
          isShown={isOpen}
          onClose={() => {
            setIsOpen(false);
            args.onClose();
          }}
        />
      </>
    );
  },
} satisfies Meta<typeof CreateTaskWindow>;

export default meta;
type Story = StoryObj<typeof meta>;

// Its own answer: the handlers of the story opened before stay until the next `startApiMocks`.
export const Default: Story = { loaders: answering(created) };

/** The window of a message, where the project is chosen. */
export const WithProject: Story = {
  loaders: answering(created),
  args: {
    projectSelect: {
      isBlocked: false,
      notice: null,
      render: ({ value, onChange, isDisabled }) => (
        <Select
          options={PROJECTS}
          value={value ? [value] : []}
          onValueChange={([chosen = '']) => {
            onChange(chosen);
          }}
          disabled={isDisabled}
        />
      ),
    },
  },
};

/** The title is missing. */
export const Invalid: Story = {
  loaders: answering(created),
  play: async () => {
    await userEvent.clear(await screen.findByLabelText(/^(Title|Название)/));
    await create(/^(Enter a task title|Введите название задачи)$/);
  },
};

/** The answer is on its way. */
export const Creating: Story = {
  loaders: answering(() => new Promise<Response>(() => undefined)),
  args: WithProject.args,
  play: () => create(/^(Create task|Создать задачу)$/),
  globals: { locale: 'ru' },
};

/** The answer was lost: the task may exist. */
export const Unclear: Story = { loaders: answering(lost), play: () => create(UNCLEAR) };

export const UnclearRussian: Story = { ...Unclear, globals: { locale: 'ru' } };

/** The same, and the text was changed since. */
export const UnclearEdited: Story = {
  loaders: answering(lost),
  play: async () => {
    await create(UNCLEAR);
    await editTitle();
  },
};

export const UnclearWithProjectRussian: Story = {
  ...UnclearEdited,
  args: WithProject.args,
  globals: { locale: 'ru' },
};

/** The changed text was refused: the task of an earlier version exists. */
export const EarlierCreated: Story = {
  loaders: answering(lost, keyUsed('WEB-7')),
  play: async () => {
    await create(UNCLEAR);
    await editTitle();
    await create(EARLIER);
  },
};

export const EarlierCreatedWithProjectRussian: Story = {
  ...EarlierCreated,
  args: WithProject.args,
  globals: { locale: 'ru' },
};

/** The same, and the person cannot open that task any more. */
export const EarlierHidden: Story = {
  loaders: answering(keyUsed(null)),
  play: () => create(EARLIER),
};

/** A refusal while an earlier request is still unclear: the longest message. */
export const RefusedInDoubtRussian: Story = {
  loaders: answering(lost, refused(403, { code: 'task.write_forbidden' })),
  play: async () => {
    await create(UNCLEAR);
    await create(FAILED);
  },
  globals: { locale: 'ru' },
};
