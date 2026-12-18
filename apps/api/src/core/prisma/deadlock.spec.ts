import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import { isDeadlockError, withDeadlockRetry } from './deadlock.js';

function knownRequestError(
  code: string,
  cause?: { originalCode?: string; kind?: string },
): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: '7.10.1',
    ...(cause ? { meta: { driverAdapterError: { name: 'DriverAdapterError', cause } } } : {}),
  });
}

describe('isDeadlockError', () => {
  it('recognizes Prisma ORM write conflicts (P2034)', () => {
    expect(isDeadlockError(knownRequestError('P2034'))).toBe(true);
  });

  it('recognizes a raw-query PostgreSQL 40P01 (P2010 with driverAdapterError cause)', () => {
    expect(
      isDeadlockError(
        knownRequestError('P2010', { originalCode: '40P01', kind: 'TransactionWriteConflict' }),
      ),
    ).toBe(true);
  });

  it('does not treat other database or application errors as deadlocks', () => {
    expect(isDeadlockError(knownRequestError('P2010', { originalCode: '23505' }))).toBe(false);
    expect(isDeadlockError(knownRequestError('P2028'))).toBe(false);
    expect(isDeadlockError(new Error('40P01'))).toBe(false);
    expect(
      isDeadlockError(
        new Prisma.PrismaClientUnknownRequestError('40P01', { clientVersion: '7.10.1' }),
      ),
    ).toBe(false);
  });
});

describe('withDeadlockRetry', () => {
  it('re-runs the whole operation after a 40P01 and returns the first committed result', async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(knownRequestError('P2010', { originalCode: '40P01' }))
      .mockRejectedValueOnce(knownRequestError('P2034'))
      .mockResolvedValueOnce('committed');

    await expect(withDeadlockRetry(operation)).resolves.toBe('committed');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('gives up after the bounded retries and rethrows the deadlock', async () => {
    const operation = vi.fn<() => Promise<string>>().mockRejectedValue(knownRequestError('P2034'));

    await expect(withDeadlockRetry(operation)).rejects.toMatchObject({ code: 'P2034' });
    expect(operation).toHaveBeenCalledTimes(4);
  });

  it('does not retry a non-deadlock failure', async () => {
    const operation = vi.fn<() => Promise<string>>().mockRejectedValue(new Error('boom'));

    await expect(withDeadlockRetry(operation)).rejects.toThrow('boom');
    expect(operation).toHaveBeenCalledOnce();
  });
});
