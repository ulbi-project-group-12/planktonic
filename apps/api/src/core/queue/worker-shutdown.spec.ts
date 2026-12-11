import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  armShutdownDeadline,
  SHUTDOWN_TIMEOUT_EXIT_CODE,
  type ShutdownProcess,
} from './worker-shutdown.js';

function fakeProcess() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  const proc = Object.assign(emitter, { exit }) as unknown as ShutdownProcess & EventEmitter;
  return { proc, exit };
}

function arm(proc: ShutdownProcess, timeoutMs = 1_000) {
  const onSignal = vi.fn();
  const onTimeout = vi.fn();
  const disarm = armShutdownDeadline({ timeoutMs, onSignal, onTimeout, proc });
  return { onSignal, onTimeout, disarm };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('armShutdownDeadline', () => {
  it('does nothing until a shutdown signal arrives', () => {
    const { proc, exit } = fakeProcess();
    const { onSignal } = arm(proc);
    vi.advanceTimersByTime(60_000);
    expect(onSignal).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'on %s exits with code 1 once the timeout passes',
    (signal) => {
      const { proc, exit } = fakeProcess();
      const { onSignal, onTimeout } = arm(proc, 1_000);

      proc.emit(signal);
      expect(onSignal).toHaveBeenCalledWith(signal, 1_000);
      vi.advanceTimersByTime(999);
      expect(exit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledWith(1_000);
      expect(exit).toHaveBeenCalledWith(SHUTDOWN_TIMEOUT_EXIT_CODE);
      expect(SHUTDOWN_TIMEOUT_EXIT_CODE).not.toBe(0);
    },
  );

  it('arms one timer for repeated signals', () => {
    const { proc, exit } = fakeProcess();
    const { onSignal } = arm(proc, 1_000);

    proc.emit('SIGTERM');
    vi.advanceTimersByTime(600);
    proc.emit('SIGINT');
    vi.advanceTimersByTime(400);

    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('never keeps the process alive: the timer is unref-ed', () => {
    const { proc } = fakeProcess();
    const unref = vi.fn();
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockReturnValue({ unref } as unknown as NodeJS.Timeout);
    arm(proc);
    proc.emit('SIGTERM');
    expect(setTimeoutSpy).toHaveBeenCalledOnce();
    expect(unref).toHaveBeenCalledOnce();
  });

  it('disarm removes the listeners and clears an armed timer', () => {
    const { proc, exit } = fakeProcess();
    const { disarm } = arm(proc, 1_000);
    proc.emit('SIGTERM');
    disarm();
    vi.advanceTimersByTime(5_000);
    expect(exit).not.toHaveBeenCalled();
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  });
});
