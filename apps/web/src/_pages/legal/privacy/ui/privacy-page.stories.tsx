import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { PrivacyPage } from './privacy-page';

const meta = {
  title: 'pages/PrivacyPage',
  component: PrivacyPage,
  parameters: {
    layout: 'fullscreen',
    nextjs: { appDirectory: true, navigation: { pathname: '/privacy' } },
  },
} satisfies Meta<typeof PrivacyPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
