import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { QueueDebugService } from './queue-debug.service.js';

function service(env: { NODE_ENV: string; QUEUE_DEBUG: boolean }) {
  const add = vi.fn((_name: string, data: unknown) => Promise.resolve({ id: '7', data }));
  const queue = { add } as never;
  const config = { get: (key: keyof typeof env) => env[key] } as unknown as ConfigService;
  return { add, debug: new QueueDebugService(queue, 'api-1', config as never) };
}

describe('QueueDebugService', () => {
  it('enqueues nothing while QUEUE_DEBUG is off outside tests', async () => {
    const { add, debug } = service({ NODE_ENV: 'production', QUEUE_DEBUG: false });
    await expect(debug.enqueuePing()).resolves.toBeNull();
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    { NODE_ENV: 'production', QUEUE_DEBUG: true },
    { NODE_ENV: 'test', QUEUE_DEBUG: false },
  ])('enqueues a ping naming the api instance (%j)', async (env) => {
    const { add, debug } = service(env);
    await expect(debug.enqueuePing()).resolves.toEqual({ jobId: '7', requestedBy: 'api-1' });
    expect(add).toHaveBeenCalledWith('ping', {
      requestedBy: 'api-1',
      requestedAt: expect.any(String) as string,
    });
  });
});
