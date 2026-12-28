import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { GithubMark } from './github-mark';

const meta = {
  title: 'shared/Atoms/GithubMark',
  component: GithubMark,
  args: { className: 'size-8 text-fg-muted' },
} satisfies Meta<typeof GithubMark>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};
