import { describe, expect, it } from 'vitest';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import {
  TASK_BLOCKED_REASON_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from '@app/contracts';
import { buildTaskChunk, type IndexedTask } from './task-chunks.js';

const task: IndexedTask = {
  key: 'WEB-12',
  title: 'Release the app',
  column: 'In progress',
  blockedReason: null,
  description: 'Ship it to the stores.',
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};

describe('buildTaskChunk (UL-391)', () => {
  it('holds the key, title, column and description, and names no message', () => {
    expect(buildTaskChunk(task, 'm')).toMatchObject({
      windowSeq: 0n,
      part: 0,
      messageIds: [],
      content: 'WEB-12 · Release the app · In progress\nShip it to the stores.',
      sourceUpdatedAt: task.updatedAt,
    });
  });

  it('keeps the title and the column on the first line', () => {
    const broken = { ...task, title: 'Release\nBlocked: no', column: 'In\n progress' };
    expect(buildTaskChunk(broken, 'm').content).toBe(
      'WEB-12 · Release Blocked: no · In progress\nShip it to the stores.',
    );
  });

  it('names the reason of a blocked task', () => {
    const { content } = buildTaskChunk({ ...task, blockedReason: 'No certificate' }, 'm');
    expect(content).toBe(
      'WEB-12 · Release the app · In progress\nBlocked: No certificate\nShip it to the stores.',
    );
  });

  it('gives an equal hash for equal text, whenever the task was touched', () => {
    const later = { ...task, updatedAt: new Date('2026-12-02T10:00:00Z') };
    expect(buildTaskChunk(later, 'm').contentHash).toBe(buildTaskChunk(task, 'm').contentHash);
    const moved = { ...task, column: 'Done' };
    expect(buildTaskChunk(moved, 'm').contentHash).not.toBe(buildTaskChunk(task, 'm').contentHash);
  });

  it('keeps the longest task within one input of the embedder', () => {
    const long = {
      ...task,
      title: 'a'.repeat(TASK_TITLE_MAX_LENGTH),
      column: 'c'.repeat(1_000),
      blockedReason: 'b'.repeat(TASK_BLOCKED_REASON_MAX_LENGTH),
      description: 'd'.repeat(TASK_DESCRIPTION_MAX_LENGTH),
    };
    expect(buildTaskChunk(long, 'm').content.length).toBeLessThanOrEqual(AI_EMBED_MAX_INPUT_CHARS);
  });
});
