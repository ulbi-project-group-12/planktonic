import { describe, expect, it } from 'vitest';
import { CreateUploadUrlBody } from './file.js';

const base = { name: 'report.pdf', size: 1000, mime: 'application/pdf' };
const channelId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const taskId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';

describe('CreateUploadUrlBody', () => {
  it('accepts a channel upload', () => {
    expect(CreateUploadUrlBody.parse({ ...base, channelId })).toEqual({ ...base, channelId });
  });

  it('accepts a task upload (UL-286)', () => {
    expect(CreateUploadUrlBody.parse({ ...base, taskId })).toEqual({ ...base, taskId });
  });

  it('rejects when neither owner is given', () => {
    expect(CreateUploadUrlBody.safeParse(base).success).toBe(false);
  });

  it('rejects when both owners are given', () => {
    expect(CreateUploadUrlBody.safeParse({ ...base, channelId, taskId }).success).toBe(false);
  });
});
