import { act, screen } from '@testing-library/react';
import { type RefObject, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { Modal } from '@/shared/ui';
import { type DialogOpener, useExternalOpen } from './use-external-open';

const openRef: RefObject<DialogOpener | null> = { current: null };

function Settings() {
  const [open, setOpen] = useState(false);
  useExternalOpen(openRef, open, () => {
    setOpen(true);
  });
  return (
    <Modal isShown={open} title="Settings">
      <button type="button">Archive</button>
    </Modal>
  );
}

function Header({ canManage }: { canManage: boolean }) {
  return (
    <header>
      <button type="button">More</button>
      {canManage ? <Settings /> : null}
    </header>
  );
}

describe('useExternalOpen (UL-853)', () => {
  // Archiving takes the right to manage away, and the open dialog with it.
  it('returns the focus when the dialog is taken away while it is open', async () => {
    const { rerender } = renderWithIntl(<Header canManage />);
    const more = screen.getByRole('button', { name: 'More' });
    act(() => {
      openRef.current?.(more);
    });
    act(() => {
      screen.getByRole('button', { name: 'Archive' }).focus();
    });

    rerender(<Header canManage={false} />);
    // Radix moves the focus in a timer after its dialog is gone.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });
});
