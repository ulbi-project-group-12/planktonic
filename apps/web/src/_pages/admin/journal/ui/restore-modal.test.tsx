import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AdminHiddenContext } from '@/entities/platform-admin';
import { server } from '@/shared/api-mocks-node';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import type { AuditEntry } from '../model/audit-groups';
import { RestoreModal } from './restore-modal';

const entry = { id: 'a', targetId: 'some.key' } as AuditEntry;
const modal = (hidden: boolean) => (
  <AdminHiddenContext value={hidden}>
    <RestoreModal entry={entry} onClose={() => undefined} />
  </AdminHiddenContext>
);

describe('RestoreModal', () => {
  it('leaves the screen while the admin content is hidden, and keeps what was typed', () => {
    const { rerender } = renderWithApi(modal(false));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'typed reason' } });

    rerender(modal(true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    rerender(modal(false));

    expect(screen.getByRole('textbox')).toHaveValue('typed reason');
  });

  it('fails at once without a network, keeps the reason and can be closed (UL-843)', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<RestoreModal entry={entry} onClose={onClose} />);
    await user.type(screen.getByRole('textbox'), 'typed reason');
    const network = goOffline(server);
    await user.click(screen.getByRole('button', { name: 'Restore' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Check your internet connection and try again.',
    );
    expect(screen.getByRole('textbox')).toHaveValue('typed reason');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(await network.comeBack()).toEqual([]);
  });
});
