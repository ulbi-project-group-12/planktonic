import { describe, expect, it } from 'vitest';
import { queueConnection } from './queue-connection.js';

describe('queueConnection', () => {
  it('turns the offline queue off for the api, so add() fails fast while Redis is down', () => {
    expect(queueConnection('redis://127.0.0.1:56379/1', 'producer', 'api:a:bullmq')).toEqual({
      url: 'redis://127.0.0.1:56379/1',
      connectionName: 'api:a:bullmq',
      enableOfflineQueue: false,
    });
  });

  it('leaves the worker connection to BullMQ defaults (offline queue on, no retry cap)', () => {
    const options = queueConnection('redis://redis:6379', 'worker', 'worker:w:bullmq');
    expect(options).toEqual({ url: 'redis://redis:6379', connectionName: 'worker:w:bullmq' });
    expect(options).not.toHaveProperty('maxRetriesPerRequest');
  });
});
