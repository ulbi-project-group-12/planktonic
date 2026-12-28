import { describe, expect, it, vi } from 'vitest';
import { ProjectKey, WorkspaceSlug } from '@app/contracts';
import type { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { NotificationLevelWriteRepository } from './notification-level-write.repository.js';
import type { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationLevelService } from './notification-level.service.js';

const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';

const PROJECT = '0193b3a0-7c1e-7000-8000-000000000012';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000010';
const IDS = { projectId: PROJECT, workspaceId: WORKSPACE };
const ADDRESS = {
  slug: WorkspaceSlug.parse('alpha'),
  key: ProjectKey.parse('WEB'),
};

function setup(readable: boolean, stillReadable = true) {
  const assertCanRead = readable
    ? vi.fn().mockResolvedValue({})
    : vi.fn().mockRejectedValue(apiError(404, 'channel.not_found'));
  const can = vi.fn().mockResolvedValue(readable);
  const findWithSource = vi.fn().mockResolvedValue({ level: 'MENTIONS', source: 'PROJECT' });
  const findProjectLevel = vi.fn().mockResolvedValue({ level: 'ALL', source: 'DEFAULT' });
  const findProject = vi.fn().mockResolvedValue(IDS);
  const saveChannel = vi.fn().mockResolvedValue(stillReadable);
  const saveProject = vi.fn().mockResolvedValue(stillReadable);
  const service = new NotificationLevelService(
    { assertCanRead, can } as unknown as AccessService,
    { findWithSource, findProjectLevel, findProject } as unknown as NotificationLevelRepository,
    { saveChannel, saveProject } as unknown as NotificationLevelWriteRepository,
  );
  return {
    service,
    assertCanRead,
    can,
    findWithSource,
    findProjectLevel,
    findProject,
    saveChannel,
    saveProject,
  };
}

describe('NotificationLevelService (UL-348)', () => {
  it('reads and writes the caller own level after the read check', async () => {
    const { service, assertCanRead, saveChannel } = setup(true);

    await expect(service.get(BOB, CHANNEL)).resolves.toEqual({
      level: 'MENTIONS',
      source: 'PROJECT',
    });
    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).resolves.toEqual({
      level: 'NONE',
      source: 'CHANNEL',
    });
    await service.reset(BOB, CHANNEL);

    expect(assertCanRead).toHaveBeenCalledWith({ id: BOB }, CHANNEL);
    expect(saveChannel.mock.calls).toEqual([
      [BOB, CHANNEL, 'NONE', expect.any(Function)],
      [BOB, CHANNEL, null, expect.any(Function)],
    ]);
  });

  it('answers 404 when the access ends between the check and the write', async () => {
    const { service } = setup(true, false);

    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.reset(BOB, CHANNEL)).rejects.toMatchObject({ status: 404 });
  });

  it('touches nothing for a channel the caller cannot read', async () => {
    const { service, findWithSource, saveChannel } = setup(false);

    await expect(service.get(BOB, CHANNEL)).rejects.toMatchObject({ status: 404 });
    await expect(service.set(BOB, CHANNEL, { level: 'NONE' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.reset(BOB, CHANNEL)).rejects.toMatchObject({ status: 404 });
    expect(findWithSource).not.toHaveBeenCalled();
    expect(saveChannel).not.toHaveBeenCalled();
  });
});

describe('NotificationLevelService, projects (UL-349)', () => {
  it('reads, stores and removes the caller own level of a project they can see', async () => {
    const { service, can, saveProject } = setup(true);

    await expect(service.getForProject(BOB, ADDRESS)).resolves.toEqual({
      level: 'ALL',
      source: 'DEFAULT',
    });
    await expect(service.setForProject(BOB, ADDRESS, { level: 'NONE' })).resolves.toEqual({
      level: 'NONE',
      source: 'PROJECT',
    });
    await service.resetForProject(BOB, ADDRESS);

    expect(can).toHaveBeenCalledTimes(3);
    expect(can).toHaveBeenCalledWith({ id: BOB }, 'project.read', IDS);
    expect(saveProject.mock.calls).toEqual([
      [BOB, IDS, 'NONE', expect.any(Function)],
      [BOB, IDS, null, expect.any(Function)],
    ]);
  });

  it('answers 404 when the access ends between the check and the write', async () => {
    const { service } = setup(true, false);

    for (const call of [
      () => service.setForProject(BOB, ADDRESS, { level: 'NONE' }),
      () => service.resetForProject(BOB, ADDRESS),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 404,
        response: { code: 'project.not_found' },
      });
    }
  });

  it.each(['hidden', 'missing'])(
    'answers 404 for a %s project and touches nothing',
    async (why) => {
      const { service, findProject, findProjectLevel, saveProject } = setup(why === 'missing');
      if (why === 'missing') findProject.mockResolvedValue(null);

      for (const call of [
        service.getForProject(BOB, ADDRESS),
        service.setForProject(BOB, ADDRESS, { level: 'NONE' }),
        service.resetForProject(BOB, ADDRESS),
      ]) {
        await expect(call).rejects.toMatchObject({
          status: 404,
          response: { code: 'project.not_found' },
        });
      }
      expect(findProjectLevel).not.toHaveBeenCalled();
      expect(saveProject).not.toHaveBeenCalled();
    },
  );
});
