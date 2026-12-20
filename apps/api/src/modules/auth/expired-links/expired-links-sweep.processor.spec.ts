import type { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExpiredLinksSweepProcessor,
  SWEEP_EXPIRED_LINKS_BATCH,
  SWEEP_EXPIRED_LINKS_EVERY_MS,
} from './expired-links-sweep.processor.js';
import type { ExpiredLinksRepository } from './expired-links.repository.js';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const DAY_BEFORE = new Date('2026-12-19T12:00:00.000Z');

function setup() {
  const links = {
    deletePasswordResets: vi.fn<ExpiredLinksRepository['deletePasswordResets']>(),
    deleteSignInLinks: vi.fn<ExpiredLinksRepository['deleteSignInLinks']>(),
  };
  links.deletePasswordResets.mockResolvedValue(0);
  links.deleteSignInLinks.mockResolvedValue(0);
  const queue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined) };
  const processor = new ExpiredLinksSweepProcessor(
    links as unknown as ExpiredLinksRepository,
    queue as unknown as Queue,
  );
  return { processor, links, queue };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ExpiredLinksSweepProcessor', () => {
  it('deletes the links of both kinds that expired more than a day ago, batch after batch', async () => {
    const { processor, links } = setup();
    links.deletePasswordResets
      .mockResolvedValueOnce(SWEEP_EXPIRED_LINKS_BATCH)
      .mockResolvedValueOnce(3);
    links.deleteSignInLinks.mockResolvedValueOnce(2);

    await expect(processor.process()).resolves.toEqual({
      outcome: 'swept',
      passwordResets: SWEEP_EXPIRED_LINKS_BATCH + 3,
      signInLinks: 2,
    });
    expect(links.deletePasswordResets).toHaveBeenCalledTimes(2);
    expect(links.deletePasswordResets).toHaveBeenCalledWith(DAY_BEFORE, SWEEP_EXPIRED_LINKS_BATCH);
    expect(links.deleteSignInLinks).toHaveBeenCalledExactlyOnceWith(
      DAY_BEFORE,
      SWEEP_EXPIRED_LINKS_BATCH,
    );
  });

  it('schedules itself every hour', () => {
    const { processor, queue } = setup();
    processor.onApplicationBootstrap();
    expect(queue.upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'expired-links-sweep',
      { every: SWEEP_EXPIRED_LINKS_EVERY_MS },
      { name: 'sweep' },
    );
  });
});
