import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { UnconfirmedNotice } from './unconfirmed-notice';

const retry = vi.fn();
const onFocusLost = vi.fn();
const ui = (isFailed: boolean, isReading: boolean, waits?: string) => (
  <UnconfirmedNotice
    unconfirmed={{ isFailed, isReading, retry }}
    loading="Loading"
    failed="Failed"
    waits={waits}
    className=""
    onFocusLost={onFocusLost}
  />
);

it('says what is going on, and what waits for it', () => {
  const { rerender } = renderWithIntl(ui(false, true));
  const notice = screen.getByTestId('unconfirmed-notice');
  expect(notice).toHaveTextContent(/^LoadingRetry$/);
  rerender(ui(true, false, 'Save later'));
  expect(notice).toHaveTextContent(/^FailedSave laterRetry$/);
});

it('takes the class of what waits as it is given', () => {
  renderWithIntl(
    <UnconfirmedNotice
      unconfirmed={{ isFailed: true, isReading: false, retry }}
      loading="Loading"
      failed="Failed"
      waits="Save later"
      waitsClassName="desktop-s:hidden"
      className=""
      onFocusLost={onFocusLost}
    />,
  );
  expect(screen.getByText('Save later')).toHaveClass('desktop-s:hidden');
});

it('can be pressed while it reads, and gives its focus away when it goes', async () => {
  const { rerender } = renderWithIntl(ui(true, true));
  const button = screen.getByRole('button', { name: 'Retry' });
  expect(button).toHaveAttribute('aria-busy', 'true');
  await userEvent.click(button);
  expect(retry).toHaveBeenCalledOnce();
  expect(button).toHaveFocus();
  rerender(<p>Back</p>);
  await act(() => Promise.resolve());
  expect(onFocusLost).toHaveBeenCalledOnce();
});
