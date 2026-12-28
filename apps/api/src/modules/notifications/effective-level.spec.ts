import { describe, expect, it } from 'vitest';
import { NOTIFICATION_LEVELS } from '@app/contracts';
import { effectiveLevel } from './effective-level.js';

describe('effectiveLevel (UL-349)', () => {
  it.each(
    NOTIFICATION_LEVELS.flatMap((channel) =>
      [...NOTIFICATION_LEVELS, undefined].map((project) => ({ channel, project })),
    ),
  )('channel $channel wins over project $project', ({ channel, project }) => {
    expect(effectiveLevel({ channel, project })).toEqual({ level: channel, source: 'CHANNEL' });
  });

  it.each(NOTIFICATION_LEVELS)('project %s applies when the channel has none', (project) => {
    expect(effectiveLevel({ project })).toEqual({ level: project, source: 'PROJECT' });
  });

  it('is the default when neither is set', () => {
    expect(effectiveLevel({})).toEqual({ level: 'ALL', source: 'DEFAULT' });
  });
});
