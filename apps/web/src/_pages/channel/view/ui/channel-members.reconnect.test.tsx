import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { useChannelAccessEvents } from '@/entities/channel';
import { openReconnectingList, reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { ChannelMembers } from './channel-members';
import type { DialogOpener } from './use-external-open';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'team';
const SECRET = 'Secret plan';
const id = (end: string) => `0198e99f-5b4d-7b3f-b58f-0e675c876e${end}`;
const CHANNEL = id('c1');
const ann = { id: id('a1'), name: 'Ann' };
const WORKSPACE = `/api/workspaces/${SLUG}`;

const useEvents = useChannelAccessEvents;

/** The window is opened from the menu of the channel. */
function MembersWindow() {
  const openRef = useRef<DialogOpener | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          openRef.current?.(null);
        }}
      >
        Members
      </button>
      <ChannelMembers
        workspaceSlug={SLUG}
        channelId={CHANNEL}
        canManagePublicChannel={false}
        openRef={openRef}
      />
    </>
  );
}

resetReconnectsAround();

const list = {
  name: 'the members of a channel',
  url: `${WORKSPACE}/channels/${CHANNEL}/members`,
  body: {
    members: [{ userId: ann.id, name: SECRET, role: 'MEMBER', canRemove: false }],
    canInvite: false,
    inviteCandidates: [],
  },
  ui: <MembersWindow />,
  opener: /Members/,
  useEvents,
  shown: SECRET,
};

reconnectTests(list);

describe('what a person was doing next to the list that left (UL-1115)', () => {
  it('keeps the person chosen for an invitation', async () => {
    const user = userEvent.setup();
    const recipient = () => screen.getByRole('button', { name: /Invite someone/ });
    const shown = await openReconnectingList({
      ...list,
      body: {
        ...list.body,
        canInvite: true,
        inviteCandidates: [{ userId: id('a2'), name: 'Boris' }],
      },
    });
    await user.click(recipient());
    await user.click(await screen.findByRole('option', { name: 'Boris' }));
    expect(recipient()).toHaveAccessibleName(/Boris/);

    await shown.reconnect();
    await shown.answer('broken');
    await waitFor(() => {
      expect(shown.isShown()).toBe(false);
    });
    await shown.reconnect();
    await shown.answer('good');
    await waitFor(() => {
      expect(recipient()).toHaveAccessibleName(/Boris/);
    });
  });

  it('forgets the chosen person once the window is closed', async () => {
    const user = userEvent.setup();
    await openReconnectingList({
      ...list,
      body: {
        ...list.body,
        canInvite: true,
        inviteCandidates: [{ userId: id('a2'), name: 'Boris' }],
      },
    });
    const recipient = () => screen.getByRole('button', { name: /Invite someone/ });
    await user.click(recipient());
    await user.click(await screen.findByRole('option', { name: 'Boris' }));
    expect(recipient()).toHaveAccessibleName(/Boris/);

    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    await waitFor(() => {
      expect(recipient()).not.toHaveAccessibleName(/Boris/);
    });
  });
});
