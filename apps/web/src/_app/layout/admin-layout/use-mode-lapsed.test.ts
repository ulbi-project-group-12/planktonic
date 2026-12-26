import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useModeLapsed } from './use-mode-lapsed';

afterEach(() => {
  vi.useRealTimers();
});

describe('useModeLapsed', () => {
  it('sets no timer once both of its moments are behind', () => {
    vi.useFakeTimers();
    const answeredAt = Date.now() - 60_000;
    const expiresAt = new Date(answeredAt - 1).toISOString();

    const { result } = renderHook(() => useModeLapsed({ expiresAt, answeredAt, failed: false }));
    expect(result.current).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
