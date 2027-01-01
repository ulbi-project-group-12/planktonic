import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { fn, screen, userEvent } from 'storybook/test';
import { startApiMocks } from '@/shared/api-mocks';
import { uuidv7 } from '@/shared/lib';
import { Button } from '@/shared/ui';
import { SaveDecisionDialog } from './save-decision-dialog';

/** The answers to the saves of a story, in turn; the last one repeats. */
const answering = (...answers: (() => Response)[]) => [
  async () => {
    let asked = 0;
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        http.post('*/api/workspaces/:slug/projects/:key/decisions', () => {
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          return answer?.();
        }),
      ],
    });
    return {};
  },
];
const saved = () => HttpResponse.json({ id: 'decision' }, { status: 201 });
const lost = () => HttpResponse.error();
const refused = (statusCode: number, code: string) => () =>
  HttpResponse.json(
    { statusCode, code, message: 'Refused', error: 'Error' },
    { status: statusCode },
  );

// Both languages: the stories also run in Russian.
const save = async (result: RegExp) => {
  await userEvent.click(
    await screen.findByRole('button', { name: /^(Save decision|Сохранить решение)$/ }),
  );
  // Not any alert: the one of the save before stays on screen. Its text is there twice (one hidden).
  await screen.findAllByText(result);
};
const UNCLEAR = /^(The decision may already be saved|Возможно, решение уже сохранено)$/;
const EARLIER_SAVED = /^(An earlier version is already saved|Прежний вариант уже сохранён)$/;
const FAILED = /^(Couldn’t save the decision|Не удалось сохранить решение)$/;
const editTitle = async () => {
  await userEvent.type(await screen.findByLabelText(/^(Decision|Решение)/), ', version 18');
};

const meta = {
  title: 'Features/SaveDecision/SaveDecisionDialog',
  component: SaveDecisionDialog,
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
  args: {
    workspaceSlug: 'team',
    projectKey: 'WEB',
    sourceMessage: {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      body: 'Use PostgreSQL for the main database\nWe need transactions and JSON.',
    },
    isShown: true,
    onClose: fn(),
  },
  // A save is remembered by its message: each story has its own.
  // As on the channel page, a window that closes is unmounted.
  render: function Render(args, { id }) {
    const [messageId] = useState(uuidv7);
    const [isOpen, setIsOpen] = useState(true);
    if (!isOpen) {
      return (
        <Button
          onClick={() => {
            setIsOpen(true);
          }}
        >
          Open
        </Button>
      );
    }
    return (
      <SaveDecisionDialog
        key={id}
        {...args}
        sourceMessage={{ ...args.sourceMessage, id: messageId }}
        onClose={() => {
          setIsOpen(false);
          args.onClose();
        }}
      />
    );
  },
} satisfies Meta<typeof SaveDecisionDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

// Its own answer: the handlers of the story opened before stay until the next `startApiMocks`.
export const Default: Story = { loaders: answering(saved) };

/** From a thread of a private channel: the form says who will read the text (UL-378). */
export const PrivateThread: Story = {
  loaders: answering(saved),
  args: { isThread: true, shownTo: 'Website' },
};

export const PrivateThreadRussian: Story = { ...PrivateThread, globals: { locale: 'ru' } };

/** The answer was lost: the decision may be saved. */
export const Unclear: Story = { loaders: answering(lost), play: () => save(UNCLEAR) };

export const UnclearRussian: Story = { ...Unclear, globals: { locale: 'ru' } };

/** The same, and the text was changed since. */
export const UnclearEdited: Story = {
  loaders: answering(lost),
  play: async () => {
    await save(UNCLEAR);
    await editTitle();
  },
};

/** The changed text was refused: an earlier version is saved. */
export const EarlierSaved: Story = {
  loaders: answering(lost, refused(409, 'decision.client_request_id_reused')),
  play: async () => {
    await save(UNCLEAR);
    await editTitle();
    await save(EARLIER_SAVED);
  },
};

/** A refusal while an earlier save is still unclear: the longest message. */
export const RefusedInDoubtRussian: Story = {
  loaders: answering(lost, refused(403, 'decision.source_message_forbidden')),
  play: async () => {
    await save(UNCLEAR);
    await save(FAILED);
  },
  globals: { locale: 'ru' },
};
