import { describe, expect, it } from 'vitest';
import { AttachTaskFileRequestSchema, TaskFileSchema } from './task-file.js';
import { TaskFileParamsSchema } from './task.js';

const taskFile = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  uploaderId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2',
  name: 'screenshot.png',
  size: 12345,
  mime: 'image/png',
  status: 'READY',
  width: 800,
  height: 600,
  createdAt: '2026-12-10T12:00:00.000Z',
};

describe('TaskFileSchema', () => {
  it('accepts a ready image with dimensions', () => {
    expect(TaskFileSchema.parse(taskFile)).toEqual(taskFile);
  });

  it('accepts null dimensions for a non-image', () => {
    const file = { ...taskFile, mime: 'application/pdf', width: null, height: null };
    expect(TaskFileSchema.parse(file)).toEqual(file);
  });

  it('rejects a negative size', () => {
    expect(TaskFileSchema.safeParse({ ...taskFile, size: -1 }).success).toBe(false);
  });
});

describe('AttachTaskFileRequestSchema', () => {
  it('accepts a file id', () => {
    const body = { fileId: taskFile.id };
    expect(AttachTaskFileRequestSchema.parse(body)).toEqual(body);
  });

  it('rejects extra keys and missing fileId', () => {
    expect(AttachTaskFileRequestSchema.safeParse({}).success).toBe(false);
    expect(AttachTaskFileRequestSchema.safeParse({ fileId: taskFile.id, x: 1 }).success).toBe(
      false,
    );
    expect(AttachTaskFileRequestSchema.safeParse({ fileId: 'nope' }).success).toBe(false);
  });
});

describe('TaskFileParamsSchema', () => {
  const params = {
    slug: 'team',
    key: 'WEB',
    taskKey: 'WEB-12',
    fileId: taskFile.id,
  };

  it('accepts the full task file path params', () => {
    expect(TaskFileParamsSchema.parse(params)).toEqual(params);
  });

  it('rejects a missing fileId', () => {
    const rest: Record<string, unknown> = { ...params };
    delete rest.fileId;
    expect(TaskFileParamsSchema.safeParse(rest).success).toBe(false);
  });
});
