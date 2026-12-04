import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { connection, notFound } = vi.hoisted(() => ({
  connection: vi.fn(() => Promise.resolve()),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/server', () => ({ connection }));
vi.mock('next/navigation', () => ({ notFound }));

const { assertPrototypesEnabled, PrototypeLayout } = await import('./prototype-layout');

describe('assertPrototypesEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'production');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answers 404 in a built app without the flag', async () => {
    vi.stubEnv('ENABLE_PROTOTYPES', '');
    await expect(assertPrototypesEnabled()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledOnce();
  });

  it('waits for the request before reading the flag', async () => {
    vi.stubEnv('ENABLE_PROTOTYPES', 'true');
    await assertPrototypesEnabled();
    expect(connection).toHaveBeenCalledOnce();
    expect(notFound).not.toHaveBeenCalled();
  });

  it('renders the children when the flag is on', async () => {
    vi.stubEnv('ENABLE_PROTOTYPES', 'true');
    await expect(PrototypeLayout({ children: 'stand' })).resolves.toBe('stand');
  });
});
