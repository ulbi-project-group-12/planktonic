import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AdminHiddenContext } from '@/entities/platform-admin';
import { renderWithApi } from '@/shared/lib/testing';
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
});
