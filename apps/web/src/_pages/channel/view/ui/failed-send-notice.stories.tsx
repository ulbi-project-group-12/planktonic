import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useState } from 'react';
import { startRateLimitWait } from '@/shared/lib';
import { Button } from '@/shared/ui';
import type { OutgoingMessageFailure } from '../model/outgoing-messages';
import { FailedSendNotice } from './failed-send-notice';

function Row({ waitMs }: { waitMs: number }) {
  const [failure] = useState<OutgoingMessageFailure>(() => ({
    retryable: true,
    reason: 'rate_limited',
    wait: startRateLimitWait(waitMs),
  }));
  return (
    <FailedSendNotice
      failure={failure}
      captionId="not-sent"
      disabled={false}
      onRetry={() => undefined}
      instead={null}
    >
      <Button type="button" variant="subtle" size="s">
        Dismiss
      </Button>
    </FailedSendNotice>
  );
}

const meta = {
  title: 'Pages/Channel/FailedSendNotice',
  component: Row,
} satisfies Meta<typeof Row>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Waiting: Story = { args: { waitMs: 45_000 } };
export const Over: Story = { args: { waitMs: 0 } };
