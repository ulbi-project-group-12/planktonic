import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { NotificationLevelWriteRepository } from './notification-level-write.repository.js';
import type { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationLevelService } from './notification-level.service.js';

const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';

function setup(readable: boolean, stillReadable = true) {
  const assertCanRead = readable
    ? vi.fn().mockResolvedValue({})
    : vi.fn().mockRejectedValue(apiError(404, 'channel.not_found'));
  const find = vi.fn().mockResolvedValue('MENTIONS');
  const save = vi.fn().mockResolvedValue(stillReadable);
  const service = new NotificationLevelService(
    { assertCanRead } as unknown as AccessService,
    { find } as unknown as NotificationLevelRepository,
    { save } as unknown as NotificationLevelWriteRepository,
  );
  return { service, assertCanRead, find, save };
}

describe('NotificationLevelService (UL-348)', () => {
  it('reads and writes the caller own level after the read check', async () => {
    const { service, assertCanRead, save } = setup(true);

    await expect(service.get(BOB, CHANNEL)).resolves.toEqual({ level: 'MENTIONS' });
    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).resolves.toEqual({ level: 'NONE' });

    expect(assertCanRead).toHaveBeenCalledWith({ id: BOB }, CHANNEL);
    expect(save).toHaveBeenCalledWith(BOB, CHANNEL, 'NONE', expect.any(Function));
  });

  it('answers 404 when the access ends between the check and the write', async () => {
    const { service } = setup(true, false);

    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('touches nothing for a channel the caller cannot read', async () => {
    const { service, find, save } = setup(false);

    await expect(service.get(BOB, CHANNEL)).rejects.toMatchObject({ status: 404 });
    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).rejects.toMatchObject({
      status: 404,
    });
    expect(find).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
