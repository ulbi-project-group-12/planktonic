import { render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Conceal, useFocusFromMenu, useIsConcealed, WaitingNote } from './conceal';

function Told() {
  return <output>{useIsConcealed() ? 'concealed' : 'shown'}</output>;
}

const ui = (isConcealed: boolean) => (
  <>
    <Conceal isConcealed={isConcealed} className="p-2">
      <input aria-label="inside" />
      <Told />
    </Conceal>
    <input aria-label="outside" />
  </>
);

it('keeps its content mounted, with the typed text, and tells it', () => {
  const { rerender } = render(ui(false));
  const input = screen.getByLabelText<HTMLInputElement>('inside');
  input.value = 'typed';
  rerender(ui(true));
  expect(screen.getByLabelText('inside')).toBe(input);
  expect(input).toHaveValue('typed');
  expect(input.parentElement).toHaveClass('invisible', 'p-2');
  expect(screen.getByRole('status')).toHaveTextContent('concealed');
  rerender(ui(false));
  expect(input.parentElement).not.toHaveClass('invisible');
});

it.each([
  [true, false],
  [false, true],
  [false, false],
])('tells what is inside both: around %s, inner %s', (around, inner) => {
  render(
    <Conceal isConcealed={around}>
      <Conceal isConcealed={inner}>
        <Told />
      </Conceal>
    </Conceal>,
  );
  expect(screen.getByRole('status')).toHaveTextContent(around || inner ? 'concealed' : 'shown');
});

it('gives the focus back, unless it is somewhere else by then', () => {
  const { rerender } = render(ui(false));
  const [inside, outside] = [screen.getByLabelText('inside'), screen.getByLabelText('outside')];
  inside.focus();
  rerender(ui(true));
  // What a browser does to a focused element that is hidden.
  inside.blur();
  rerender(ui(false));
  expect(inside).toHaveFocus();

  rerender(ui(true));
  outside.focus();
  rerender(ui(false));
  expect(outside).toHaveFocus();
});

it('keeps the place of a note that is not shown, and does not read it out', () => {
  const note = (isShown: boolean) => <WaitingNote isShown={isShown}>Wait</WaitingNote>;
  const { rerender } = render(note(false));
  expect(screen.getByText('Wait')).toHaveClass('invisible');
  expect(screen.getByText('Wait')).toHaveAttribute('aria-hidden', 'true');
  rerender(note(true));
  // Another element in the live region: a change of class alone is not announced.
  expect(screen.getByRole('status')).toHaveTextContent('Wait');
  expect(screen.getByText('Wait')).not.toHaveClass('invisible');
  expect(screen.getByText('Wait')).not.toHaveAttribute('aria-hidden');
});

it.each([
  ['the outer one first, back first', [true, false], [true, true], [false, true]],
  ['the outer one first, back last', [true, false], [true, true], [true, false]],
  ['the inner one first, back first', [false, true], [true, true], [true, false]],
  ['the inner one first, back last', [false, true], [true, true], [false, true]],
])('two nested ones that hide at different times give the focus back: %s', (_name, ...steps) => {
  const nested = ([around, inner]: readonly boolean[]) => (
    <Conceal isConcealed={around!}>
      <Conceal isConcealed={inner!}>
        <input aria-label="inside" />
      </Conceal>
    </Conceal>
  );
  const { rerender } = render(nested([false, false]));
  const input = screen.getByLabelText('inside');
  // As a browser does it, and jsdom does not: nothing hidden takes the focus.
  const focus = vi.spyOn(input, 'focus').mockImplementation(() => {
    if (!input.closest('.invisible')) HTMLElement.prototype.focus.call(input);
  });
  input.focus();
  for (const step of steps) {
    rerender(nested(step));
    // One is still hidden.
    input.blur();
  }
  expect(document.body).toHaveFocus();
  rerender(nested([false, false]));
  expect(input).toHaveFocus();
  focus.mockRestore();
});

describe('the focus of a menu that closes', () => {
  function Menu() {
    const openerRef = useRef<HTMLButtonElement>(null);
    const onClose = useFocusFromMenu(openerRef);
    return (
      <>
        <button ref={openerRef}>opener</button>
        <button
          onClick={() => {
            const event = new Event('close', { cancelable: true });
            onClose(event);
            if (!event.defaultPrevented) openerRef.current?.focus();
          }}
        >
          close
        </button>
      </>
    );
  }
  const place = (around: boolean, inner: boolean) => (
    <>
      <Conceal isConcealed={around}>
        {around ? <button data-slot="unconfirmed-retry">retry around</button> : null}
        <Conceal isConcealed={inner}>
          <Menu />
          {inner && !around ? <button data-slot="unconfirmed-retry">retry</button> : null}
        </Conceal>
      </Conceal>
      <button>elsewhere</button>
    </>
  );
  const button = (name: string) => screen.getByRole('button', { name });

  it.each([
    [false, true, 'retry'],
    [true, false, 'retry around'],
    [true, true, 'retry around'],
  ])('goes to Retry, then to the opener (around %s, inner %s)', (around, inner, retry) => {
    const { rerender } = render(place(around, inner));
    button('close').click();
    expect(button(retry)).toHaveFocus();
    rerender(place(false, false));
    expect(button('opener')).toHaveFocus();
  });

  it('goes to the opener when nothing is hidden', () => {
    render(place(false, false));
    button('close').click();
    expect(button('opener')).toHaveFocus();
  });

  it('stays where the person has put it meanwhile', () => {
    render(place(false, true));
    button('elsewhere').focus();
    button('close').click();
    expect(button('elsewhere')).toHaveFocus();
  });
});
