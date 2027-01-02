import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useState } from 'react';
import { Button } from '../button';
import { Input } from '../input';
import { Conceal, WaitingNote } from './conceal';

function Example() {
  const [isConcealed, setIsConcealed] = useState(true);
  return (
    <div className="flex max-w-sm flex-col gap-4 bg-app p-6 text-body text-fg-primary">
      <Conceal
        isConcealed={isConcealed}
        className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4"
      >
        <p>This line keeps its place and is not in view.</p>
        <Input className="visible" aria-label="Kept" defaultValue="Typed text stays in view" />
        <p>So is this one.</p>
      </Conceal>
      <WaitingNote isShown={isConcealed}>You can send once the page has loaded again</WaitingNote>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setIsConcealed(!isConcealed);
        }}
      >
        {isConcealed ? 'Show' : 'Conceal'}
      </Button>
    </div>
  );
}

const meta = {
  title: 'shared/ui/Conceal',
  component: Example,
} satisfies Meta<typeof Example>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};
