import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeThread, onOpenThreadChange, openThread, useOpenThread } from './thread';
import { useThreadLink } from './thread-link';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const OTHER_ROOT = '00000000-0000-7000-8000-000000000004';
const REPLY = '00000000-0000-7000-8000-00000000000a';
const PAGE = `/workspaces/team/channels/${CHANNEL}`;

function visit(address: string) {
  window.history.replaceState(null, '', address);
}

function follow() {
  return renderHook(() => ({ link: useThreadLink(CHANNEL), open: useOpenThread(CHANNEL) }));
}

const address = () => `${window.location.pathname}${window.location.search}`;

beforeEach(() => {
  closeThread();
  visit(PAGE);
});

describe('useThreadLink (UL-841)', () => {
  it('opens the thread of the address and names the reply', () => {
    visit(`${PAGE}?thread=${ROOT.toUpperCase()}&message=${REPLY}`);
    const { result } = follow();

    expect(result.current).toEqual({ link: { rootId: ROOT, replyId: REPLY }, open: ROOT });
  });

  it.each(['', '?thread=nope', `?message=${REPLY}`])('opens nothing for "%s"', (query) => {
    visit(`${PAGE}${query}`);
    const { result } = follow();

    expect(result.current).toEqual({ link: null, open: null });
    expect(address()).toBe(`${PAGE}${query}`);
  });

  it('drops the thread from the address once it is closed, so the same link opens it again', () => {
    visit(`${PAGE}?thread=${ROOT}&message=${REPLY}&x=1`);
    const { result, rerender } = follow();

    act(() => {
      closeThread();
    });
    expect(address()).toBe(`${PAGE}?x=1`);
    rerender();
    expect(result.current).toEqual({ link: null, open: null });

    visit(`${PAGE}?thread=${ROOT}&message=${REPLY}`);
    rerender();
    expect(result.current.open).toBe(ROOT);
  });

  it('drops it when another thread is opened, and leaves that one open', () => {
    visit(`${PAGE}?thread=${ROOT}`);
    const { result } = follow();

    act(() => {
      openThread(CHANNEL, OTHER_ROOT);
    });

    expect(address()).toBe(PAGE);
    expect(result.current.open).toBe(OTHER_ROOT);
  });

  it('closes the thread when the address goes back to the channel without it', () => {
    visit(`${PAGE}?thread=${ROOT}`);
    const { result, rerender } = follow();
    expect(result.current.open).toBe(ROOT);

    // Browser Back, then Forward.
    visit(PAGE);
    rerender();
    expect(result.current.open).toBeNull();
    expect(address()).toBe(PAGE);
    visit(`${PAGE}?thread=${ROOT}`);
    rerender();
    expect(result.current.open).toBe(ROOT);
  });

  it('keeps the thread open when only the linked reply changes', () => {
    visit(`${PAGE}?thread=${ROOT}&message=${REPLY}`);
    const { result, rerender } = follow();
    const changes: unknown[] = [];
    const unsubscribe = onOpenThreadChange((open) => changes.push(open));

    visit(`${PAGE}?thread=${ROOT}`);
    rerender();
    unsubscribe();

    expect(result.current).toEqual({ link: { rootId: ROOT, replyId: null }, open: ROOT });
    expect(changes).toEqual([]);
  });

  it('leaves an address that names another thread by the time this one closes', () => {
    visit(`${PAGE}?thread=${ROOT}`);
    follow();
    const next = `${PAGE}?thread=${OTHER_ROOT}`;
    visit(next);

    act(() => {
      closeThread();
    });

    expect(address()).toBe(next);
  });

  it('stops following the thread once the page is left', () => {
    visit(`${PAGE}?thread=${ROOT}`);
    const { unmount } = follow();

    unmount();
    closeThread();

    expect(address()).toBe(`${PAGE}?thread=${ROOT}`);
  });
});
