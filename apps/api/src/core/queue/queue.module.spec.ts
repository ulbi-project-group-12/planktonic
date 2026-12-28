import { expect, it } from 'vitest';
import { DEFAULT_JOB_OPTIONS } from './queue.module.js';

it('bounds the finished jobs a queue keeps, failed ones too, by age and by count', () => {
  expect(DEFAULT_JOB_OPTIONS).toEqual({
    removeOnComplete: { age: 86_400, count: 1000 },
    removeOnFail: { age: 14 * 86_400, count: 1000 },
  });
});
