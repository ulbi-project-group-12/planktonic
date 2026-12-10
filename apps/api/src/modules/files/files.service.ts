import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type CreateUploadUrlBody,
  FILE_MAX_SIZE_BYTES,
  FILE_UPLOAD_URL_TTL_SECONDS,
  type FileDownloadResponse,
  type FileResponse,
  isInlineFileType,
  type UploadUrlResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { type FileRow, FilesRepository } from './files.repository.js';

function toResponse(row: FileRow): FileResponse {
  return {
    id: row.id,
    channelId: row.channelId,
    uploaderId: row.uploaderId,
    name: row.name,
    size: row.size,
    mime: row.mime,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * The object key of a file: made here, never from the user's input. The random tail keeps a key
 * unguessable even to someone who knows the ids, so a leaked prefix lists nothing useful.
 */
export function storageKeyOf(workspaceId: string, channelId: string, fileId: string): string {
  return `ws/${workspaceId}/ch/${channelId}/${fileId}/${randomBytes(16).toString('base64url')}`;
}

function tooLarge() {
  return apiError(413, 'file.too_large', { params: { maximum: FILE_MAX_SIZE_BYTES } });
}

/**
 * Uploads into a channel (UL-261, architecture §9 "Upload"): the api signs a PUT, the browser
 * sends the bytes straight to S3, and `complete` checks what actually arrived. The api never
 * proxies a file.
 *
 * Where a client can lie, and what holds:
 * - the size: declared ≤ 25 MiB on `upload-url`, signed into the PUT as Content-Length (the store
 *   refuses another length), and checked again on `complete` with HeadObject;
 * - the type: signed as Content-Type, but only the client's claim (UL-262 reads the bytes);
 * - the key: made here, so a client cannot write over another object;
 * - someone else's file id: `complete` answers 404 to anyone but the uploader.
 */
@Injectable()
export class FilesService {
  constructor(
    private readonly repository: FilesRepository,
    private readonly access: AccessService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * A PENDING file and a presigned PUT for it. 404 for a channel the user cannot read (no
   * existence leak), 403 when they may read but not write there (archived, DM with a deactivated
   * peer), 413 over the limit.
   */
  async createUploadUrl(userId: string, body: CreateUploadUrlBody): Promise<UploadUrlResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, body.channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'file.upload_forbidden');
    }
    if (body.size > FILE_MAX_SIZE_BYTES) throw tooLarge();

    const id = await this.repository.nextId();
    const row = await this.repository.create({
      id,
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      uploaderId: userId,
      storageKey: storageKeyOf(channel.workspaceId, channel.id, id),
      name: body.name,
      size: body.size,
      mime: body.mime,
    });
    const expiresAt = new Date(Date.now() + FILE_UPLOAD_URL_TTL_SECONDS * 1000);
    const uploadUrl = await this.storage.presignPut({
      key: row.storageKey,
      contentType: row.mime,
      contentLength: row.size,
      expiresIn: FILE_UPLOAD_URL_TTL_SECONDS,
    });
    return {
      file: toResponse(row),
      uploadUrl,
      uploadHeaders: { 'Content-Type': row.mime },
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Checks the stored object and settles the file: READY when it has the declared size within the
   * limit, REJECTED otherwise (413 over the limit, 409 another size). Only the uploader may
   * complete; anyone else gets 404. Idempotent: a READY file is returned again.
   */
  async complete(userId: string, fileId: string): Promise<FileResponse> {
    const file = await this.repository.findById(fileId);
    if (file?.uploaderId !== userId) throw apiError(404, 'file.not_found');
    if (file.status === 'READY') return toResponse(file);
    if (file.status === 'REJECTED') throw apiError(409, 'file.rejected');

    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, file.channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'file.upload_forbidden');
    }

    const head = await this.storage.head(file.storageKey);
    if (head === null) throw apiError(409, 'file.not_uploaded');

    if (head.size > FILE_MAX_SIZE_BYTES || head.size !== file.size) {
      // The stored size, not the declared one: the row then says what is really in the bucket.
      const size = Math.min(head.size, 2 ** 31 - 1);
      await this.repository.settle(file.id, 'REJECTED', size);
      throw head.size > FILE_MAX_SIZE_BYTES ? tooLarge() : apiError(409, 'file.size_mismatch');
    }

    const settled = await this.repository.settle(file.id, 'READY', head.size);
    if (!settled) throw apiError(404, 'file.not_found');
    if (settled.status === 'REJECTED') throw apiError(409, 'file.rejected');
    return toResponse(settled);
  }

  /**
   * A short presigned GET of an attached file (UL-264, architecture §9 "Download"). The rights
   * are checked on every call, because the link itself cannot be revoked: the file's message must
   * be in a channel the caller may read, otherwise 403. A file that is not attached to a live
   * message (still in a composer, rejected, its message deleted) is 404 for everyone; task
   * attachments come with phase 8. Raster images may open inline, anything else (SVG included)
   * is sent as an attachment, with the type the api checked.
   */
  async download(userId: string, fileId: string): Promise<FileDownloadResponse> {
    const file = await this.repository.findDownloadTarget(fileId);
    if (file?.message == null) throw apiError(404, 'file.not_found');
    const channelId = file.message.channelId;
    if (!(await this.access.can({ id: userId }, 'channel.read', { channelId }))) {
      throw apiError(403, 'file.download_forbidden');
    }
    if (file.status !== 'READY' || file.message.deletedAt !== null) {
      throw apiError(404, 'file.not_found');
    }

    // FILE_DOWNLOAD_URL_TTL_SECONDS: the contracts' 120 s unless the environment shortens it.
    const ttl = this.config.get('FILE_DOWNLOAD_URL_TTL_SECONDS', { infer: true });
    const expiresAt = new Date(Date.now() + ttl * 1000);
    const url = await this.storage.presignGet({
      key: file.storageKey,
      expiresIn: ttl,
      downloadName: file.name,
      disposition: isInlineFileType(file.mime) ? 'inline' : 'attachment',
      contentType: file.mime,
    });
    return { url, expiresAt: expiresAt.toISOString() };
  }
}
