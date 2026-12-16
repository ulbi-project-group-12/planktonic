import { z } from 'zod';
import { FileStatus } from './file.js';

/**
 * A file attached to a task (UL-286), as the task answer lists it. The entries come in the
 * attach order. Download and preview links are not in here: the client signs them through
 * `POST /files/sign` and `GET /files/:fileId/download`, like the feed does (UL-264, UL-265).
 */
export const TaskFileSchema = z.object({
  id: z.uuid(),
  uploaderId: z.uuid(),
  name: z.string(),
  /** Bytes: the stored size once the file is settled. */
  size: z.number().int().nonnegative(),
  mime: z.string(),
  /** `READY` is the only servable state; an image may still be `PENDING` for its previews. */
  status: FileStatus,
  /** Displayed pixel size once the worker recorded it (UL-266); null otherwise. */
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  createdAt: z.iso.datetime(),
});

export type TaskFile = z.infer<typeof TaskFileSchema>;

/**
 * Body of `POST /workspaces/:slug/projects/:key/tasks/:taskKey/files` (UL-286): attaches a file
 * the caller uploaded for this task. The file must be the caller's own upload made with this
 * task as its owner, settled (`READY`, or a `PENDING` image whose bytes passed the checks) and
 * unattached. Anything else — a file nobody knows included — answers `400 task.attachment_invalid`,
 * so the answer never leaks whether a foreign file exists.
 */
export const AttachTaskFileRequestSchema = z.strictObject({
  fileId: z.uuid(),
});

export type AttachTaskFileRequest = z.infer<typeof AttachTaskFileRequestSchema>;
