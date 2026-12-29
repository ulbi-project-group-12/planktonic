import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Copy, CornerUpLeft, Link2, Pencil, Pin, Trash2 } from 'lucide-react';
import { fn } from 'storybook/test';
import type { MessageRowAction } from './message-row';
import { MessageRow } from './message-row';

const message = {
  id: '019a8f00-0000-7000-8000-000000000301',
  seq: '42',
  body: 'Hi! I prepared an update with **the launch checklist** and [the board](https://example.com/board).',
  createdAt: '2026-11-30T10:02:00.000Z',
};

const longMessage = {
  ...message,
  id: '019a8f00-0000-7000-8000-000000000302',
  seq: '43',
  body: [
    'A long message with several Markdown blocks, so the row layout is checked against real content rather than a single short line.',
    '',
    '- The first item wraps because it carries enough text to reach the edge of a narrow feed column.',
    '- The second item contains `inline code` and a [very long external link](https://example.com/articles/how-to-build-a-message-feed-with-virtualization-and-markdown-rendering).',
    '',
    '```ts',
    'const answer = composeReleaseNotes(messages);',
    '```',
    '',
    'The final paragraph keeps going with enough text to make sure the avatar stays aligned to the top while the content column wraps naturally instead of stretching the feed.',
  ].join('\n'),
};

function menuActions(): MessageRowAction[] {
  return [
    {
      id: 'reply',
      label: 'Reply in thread',
      icon: <CornerUpLeft className="size-3.5 text-fg-muted" />,
      onSelect: fn(),
    },
    {
      id: 'pin',
      label: 'Pin',
      icon: <Pin className="size-3.5 text-fg-muted" />,
      visible: ({ permissions }) => permissions.canPin === true,
      onSelect: fn(),
    },
    {
      id: 'copy-text',
      label: 'Copy text',
      icon: <Copy className="size-3.5 text-fg-muted" />,
      onSelect: fn(),
    },
    {
      id: 'copy-link',
      label: 'Copy link',
      icon: <Link2 className="size-3.5 text-fg-muted" />,
      onSelect: fn(),
    },
    {
      id: 'edit',
      label: 'Edit',
      icon: <Pencil className="size-3.5 text-fg-muted" />,
      visible: ({ isOwnMessage }) => isOwnMessage,
      onSelect: fn(),
    },
    {
      id: 'delete',
      label: 'Delete',
      icon: <Trash2 className="size-3.5" />,
      danger: true,
      visible: ({ isOwnMessage, permissions }) => isOwnMessage || permissions.canModerate === true,
      onSelect: fn(),
    },
  ];
}

function RowFrame({ children }: { children: ReactNode }) {
  return (
    <div className="w-[min(42rem,calc(100vw-3rem))] rounded-xl border border-line bg-surface py-2">
      {children}
    </div>
  );
}

const meta = {
  title: 'entities/MessageRow',
  component: MessageRow,
  args: {
    message,
    authorName: 'Мария Соколова',
    permissions: { canPin: true, canModerate: false },
    actions: menuActions(),
  },
  parameters: { layout: 'padded' },
  decorators: [
    (Story) => (
      <RowFrame>
        <Story />
      </RowFrame>
    ),
  ],
} satisfies Meta<typeof MessageRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Regular: Story = {};

export const Own: Story = {
  args: {
    isOwnMessage: true,
    authorName: 'Ada',
  },
};

export const Long: Story = {
  args: {
    message: longMessage,
    timeAccessories: <span className="text-caption text-fg-muted">edited</span>,
    children: (
      <>
        <div className="w-fit rounded-md border border-line bg-sunken px-2 py-1 text-caption text-fg-secondary">
          release-plan.pdf · 240 KB
        </div>
        <div className="flex gap-1">
          <span className="rounded-full border border-line bg-sunken px-2 py-0.5 text-caption">
            +1 · 3
          </span>
          <span className="rounded-full border border-line bg-sunken px-2 py-0.5 text-caption">
            done · 1
          </span>
        </div>
      </>
    ),
  },
};

export const Edited: Story = {
  args: {
    isOwnMessage: true,
    authorName: 'Ada',
    timeAccessories: <span className="text-caption text-fg-muted">edited</span>,
  },
};

export const WithTasks: Story = {
  args: {
    workspaceSlug: 'dev',
    message: {
      ...message,
      tasks: [
        { key: 'WEB-7', projectKey: 'WEB', title: 'Fix the login page', status: 'TODO' },
        {
          key: 'OPS-3',
          projectKey: 'OPS',
          title: 'Rotate the certificates before the end of the year, the long title truncates',
          status: 'DONE',
        },
      ],
    },
  },
};

export const TombstoneWithTask: Story = {
  args: {
    workspaceSlug: 'dev',
    actions: [],
    message: {
      ...message,
      body: '',
      deletedAt: '2026-11-30T10:05:00.000Z',
      deletedByModerator: false,
      tasks: [{ key: 'WEB-9', projectKey: 'WEB', title: 'Use the template', status: 'TODO' }],
    },
  },
};

export const PullRequest: Story = {
  args: {
    message: {
      ...message,
      pullRequest: {
        number: 12,
        title: 'Add the launch checklist to the onboarding page',
        url: 'https://github.com/acme/web/pull/12',
        authorLogin: 'octocat',
        state: 'OPEN',
        ciState: 'SUCCESS',
        reviewState: null,
        reviewRequested: 1,
      },
    },
  },
};

export const EmptyMenu: Story = {
  args: {
    actions: [],
  },
};
