import { randomBytes } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type CreateUploadUrlBody,
  FILE_MAX_SIZE_BYTES,
  FILE_SIGN_URL_TTL_SECONDS,
  FILE_UPLOAD_URL_TTL_SECONDS,
  type FileDownloadQuery,
  type FileDownloadResponse,
  type FileResponse,
  isAllowedFileType,
  isInlineFileType,
  type SignedFile,
  type SignFilesResponse,
  type UploadUrlResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { canonicalType, SNIFF_BYTES, sniffFileType } from './file-sniffer.js';
import { isImage, previewKeyOf } from './image-previews.js';
import {
  COMPLETE_LEASE_SECONDS,
  type DownloadTargetRow,
  type FileRow,
  FilesRepository,
} from './files.repository.js';

function toResponse(row: FileRow): FileResponse {
  return {
    id: row.id,
    channelId: row.channelId,
    taskId: row.taskId,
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
 * unguessable even to someone who knows the ids, so a leaked prefix lists nothing useful. The
 * owner segment is `ch/{channelId}` for a channel upload (UL-261) and `task/{taskId}` for a task
 * one (UL-286), so a prefix never mixes the two kinds.
 */
export function storageKeyOf(workspaceId: string, owner: string, fileId: string): string {
  return `ws/${workspaceId}/${owner}/${fileId}/${randomBytes(16).toString('base64url')}`;
}

/** The owner segment of a channel upload's object key. */
export function channelOwnerOf(channelId: string): string {
  return `ch/${channelId}`;
}

/** The owner segment of a task upload's object key (UL-286). */
export function taskOwnerOf(taskId: string): string {
  return `task/${taskId}`;
}

/**
 * The task id of an upload body known to carry no channel: the contract's exactly-one refinement
 * makes it defined, so the fall-through never happens for a body that passed validation.
 */
function taskIdOf(body: CreateUploadUrlBody): string {
  if (body.taskId === undefined) throw new Error('upload body without an owner');
  return body.taskId;
}

/**
 * The owner segment of a file row's object key. The `files_one_upload_owner` CHECK keeps exactly
 * one of the two ids, so the fall-through is a broken invariant, never user input.
 */
function ownerOf(file: FileRow): string {
  if (file.channelId !== null) return channelOwnerOf(file.channelId);
  if (file.taskId !== null) return taskOwnerOf(file.taskId);
  throw new Error('file row without an upload owner');
}

/**
 * Where the browser PUTs the bytes of a file (UL-261): never its `storageKey`. A presigned PUT
 * stays valid for its whole lifetime and signs only the length and type, so a link to the served
 * key would let the uploader replace checked bytes with others of the same length after
 * `complete`. `complete` copies this object to `storageKey` and checks the copy, which no link
 * can write. Under `uploads/`, so a lifecycle rule can sweep what a failed cleanup leaves.
 */
export function uploadKeyOf(storageKey: string): string {
  return `uploads/${storageKey}`;
}

// Where the preview worker stores a preview (UL-266); the feed signs the same keys (UL-265).
export { previewKeyOf };

/**
 * An attached, READY file with a live owner: the only kind a download or a batch link serves.
 * The owner is a live message (UL-264) or a task (UL-286): a deleted task drops the attachment
 * row itself, so a task owner in hand is always live.
 */
function isServable(
  file: DownloadTargetRow | null | undefined,
): file is DownloadTargetRow &
  ({ message: { channelId: string; deletedAt: null } } | { task: { projectId: string } }) {
  if (file?.status !== 'READY') return false;
  if (file.message !== null) return file.message.deletedAt === null;
  return file.task !== null;
}

/**
 * Whether `sign` may serve this file to the current request at all, before the channel or project
 * check. A support session gets the images of messages only (UL-894, ADR-0007 §7.3): not the files
 * of tasks and not other types. Which channels it reads (PUBLIC) is the access layer's rule.
 */
function isSignable(file: DownloadTargetRow): boolean {
  if (!ActorContext.isImpersonating()) return true;
  return file.message !== null && isInlineFileType(file.mime);
}

/** The life of the links of one answer. */
interface LinkTerm {
  expiresIn: number;
  /** Set in a support session: every link counts from it, however long the signing takes. */
  signingDate?: Date;
  /** What the answer says. */
  expiresAt: Date;
}

/**
 * The life of links made now: `usual` seconds, but in a support session never past the session's
 * end (UL-894), since a link cannot be recalled. There the end is absolute: all links share one
 * signing date, a whole second as the store counts it, so none dies after the session or before
 * `expiresAt`. An unknown end leaves no life at all.
 */
function linkTerm(usual: number): LinkTerm {
  const now = Date.now();
  const impersonation = ActorContext.impersonation();
  if (impersonation === null) {
    return { expiresIn: usual, expiresAt: new Date(now + usual * 1000) };
  }
  const from = Math.floor(now / 1000) * 1000;
  const left = Math.floor(((impersonation.endsAt?.getTime() ?? 0) - from) / 1000);
  const expiresIn = Math.max(0, Math.min(usual, left));
  return {
    expiresIn,
    signingDate: new Date(from),
    expiresAt: new Date(from + expiresIn * 1000),
  };
}

/** Whether links of this term are dead already: a support session that ends now gets none. */
function isOver(term: LinkTerm): boolean {
  return term.signingDate !== undefined && Date.now() >= term.expiresAt.getTime();
}

/**
 * The answer of `complete` for a file it already finished: READY as it is, REJECTED as 409, and an
 * image waiting for the worker's previews (UL-266) as it is. Null for a file still to be checked.
 */
function completedResponse(file: FileRow): FileResponse | null {
  if (file.status === 'READY') return toResponse(file);
  if (file.status === 'REJECTED') throw apiError(409, 'file.rejected');
  return file.completedAt === null ? null : toResponse(file);
}

/** Another `complete` holds the file, or this call's lease ran out: retry shortly (UL-261). */
function completing() {
  return apiError(409, 'file.completing');
}

/**
 * The time `complete` gives its storage calls together: half the lease
 * (COMPLETE_LEASE_SECONDS), so they are aborted long before another call may claim the file.
 */
export const COMPLETE_STORAGE_BUDGET_MS = (COMPLETE_LEASE_SECONDS * 1000) / 2;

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
 * - the type: only allowed types get a link, and `complete` reads the magic bytes (UL-262): the
 *   row then holds the type the server found, not the one the browser sent;
 * - the key: made here, so a client cannot write over another object; and the PUT goes to an
 *   upload key that `complete` copies to the served key before checking it, so bytes swapped in
 *   after the checks are never served (uploadKeyOf);
 * - someone else's file id: `complete` answers 404 to anyone but the uploader.
 */
@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);

  constructor(
    private readonly repository: FilesRepository,
    private readonly access: AccessService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * The channel owner of an upload (UL-261): read access decides 404 vs 403 exactly as a message
   * send would. `assertCanRead` answers 404 for a channel the user may not even see.
   */
  private async channelUploadOwner(
    user: { id: string },
    channelId: string,
  ): Promise<{ workspaceId: string; channelId: string; taskId: null; key: string }> {
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'file.upload_forbidden');
    }
    return {
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      taskId: null,
      key: channelOwnerOf(channel.id),
    };
  }

  /**
   * The task owner of an upload (UL-286): the write right of the task's project, like editing
   * the task itself. A task in a project whose tasks the user may not read is "not found".
   */
  private async taskUploadOwner(
    user: { id: string },
    taskId: string,
  ): Promise<{ workspaceId: string; channelId: null; taskId: string; key: string }> {
    const scope = await this.repository.findTaskScope(taskId);
    if (
      scope === null ||
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
      }))
    ) {
      throw apiError(404, 'task.not_found');
    }
    if (!(await this.access.can(user, 'project.task.write', scope))) {
      throw apiError(403, 'file.upload_forbidden');
    }
    return {
      workspaceId: scope.workspaceId,
      channelId: null,
      taskId,
      key: taskOwnerOf(taskId),
    };
  }

  /**
   * A PENDING file and a presigned PUT for it, for exactly one upload owner (UL-286): a channel
   * or a task. 404 for a channel the user cannot read or a task whose project they cannot read
   * tasks of (no existence leak), 403 when they may read but not write there (archived, DM with
   * a deactivated peer, or a project they only read), 413 over the limit.
   */
  async createUploadUrl(userId: string, body: CreateUploadUrlBody): Promise<UploadUrlResponse> {
    const user = { id: userId };
    const owner =
      body.channelId !== undefined
        ? await this.channelUploadOwner(user, body.channelId)
        : await this.taskUploadOwner(user, taskIdOf(body));
    if (body.size > FILE_MAX_SIZE_BYTES) throw tooLarge();
    const mime = canonicalType(body.mime);
    if (!isAllowedFileType(mime)) throw apiError(415, 'file.type_not_allowed');

    const id = await this.repository.nextId();
    const row = await this.repository.create({
      id,
      workspaceId: owner.workspaceId,
      channelId: owner.channelId,
      taskId: owner.taskId,
      uploaderId: userId,
      storageKey: storageKeyOf(owner.workspaceId, owner.key, id),
      name: body.name,
      size: body.size,
      mime,
    });
    const expiresAt = new Date(Date.now() + FILE_UPLOAD_URL_TTL_SECONDS * 1000);
    const uploadUrl = await this.storage.presignPut({
      key: uploadKeyOf(row.storageKey),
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
   * limit and content of the declared type, REJECTED otherwise (413 over the limit, 409 another
   * size, 415 other content). The upload (uploadKeyOf) is first copied to a key of this attempt
   * alone, the checks read that copy, and the settle makes it the file's `storage_key`; the upload
   * object is deleted after the settle, best effort. Only the uploader may complete; anyone else
   * gets 404. Idempotent: a READY file is returned again.
   *
   * One call at a time copies and checks a file: it first claims a lease on the row
   * (`claimCompletion`, COMPLETE_LEASE_SECONDS), and its settle applies only while that lease is
   * still its own. A call that finds the file claimed by another answers 409 `file.completing`,
   * which a client retries; one whose lease ran out settles nothing and answers the same, never
   * READY. Once a call settled the row, no later one writes the served key. No connection is held
   * while the object is copied and read.
   *
   * An image that passes stays PENDING with an outbox event for the worker (UL-266), which sets
   * READY once its previews exist; completing it again returns it as it is.
   */
  async complete(userId: string, fileId: string): Promise<FileResponse> {
    const file = await this.repository.findById(fileId);
    if (file?.uploaderId !== userId) throw apiError(404, 'file.not_found');
    const finished = completedResponse(file);
    if (finished !== null) return finished;

    const user = { id: userId };
    if (file.channelId !== null) {
      const channel = await this.access.assertCanRead(user, file.channelId);
      if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
        throw apiError(403, 'file.upload_forbidden');
      }
    } else if (file.taskId !== null) {
      const scope = await this.repository.findTaskScope(file.taskId);
      if (
        scope === null ||
        !(await this.access.can(user, 'project.task.write', {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
        }))
      ) {
        throw apiError(403, 'file.upload_forbidden');
      }
    }

    const lease = await this.repository.claimCompletion(file.id);
    if (lease === null) {
      // Settled or completed since the read above, or another call holds a live lease.
      const current = await this.repository.findById(file.id);
      if (current === null) throw apiError(404, 'file.not_found');
      const done = completedResponse(current);
      if (done !== null) return done;
      throw completing();
    }
    const signal = AbortSignal.timeout(COMPLETE_STORAGE_BUDGET_MS);
    try {
      return await this.checkUpload(file, lease, signal);
    } catch (error) {
      // A check that refused the file (an HttpException) frees it at once; after a settle this
      // changes nothing. A storage failure or an abort keeps the lease until it runs out: an
      // aborted CopyObject may still finish in the store, though only onto this call's own key.
      if (error instanceof HttpException && !signal.aborted) {
        await this.repository.releaseCompletion(file.id, lease).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * The copy and the checks of a PENDING, never completed file under the call's `lease`
   * (`complete`). The upload is copied to a key of this attempt alone (`storageKeyOf`, a fresh
   * random tail) and the checks read that copy; the settle that is fenced by the lease writes it
   * as the file's `storage_key`. So no copy of another attempt, a late one included, can ever
   * reach the key a file is served from: it lands on its own orphan key. The upload object is
   * deleted only after the settle, so a retry still finds it. The storage calls share `signal`,
   * which aborts them well before the lease runs out.
   */
  private async checkUpload(
    file: FileRow,
    lease: Date,
    signal: AbortSignal,
  ): Promise<FileResponse> {
    // Before any settle the row still holds the key the upload link was made for (uploadKeyOf).
    const upload = uploadKeyOf(file.storageKey);
    const attempt = storageKeyOf(file.workspaceId, ownerOf(file), file.id);
    // No upload object: nothing was PUT yet (or the TTL of uploads/ removed it).
    if (!(await this.storage.copy(upload, attempt, signal))) {
      throw apiError(409, 'file.not_uploaded');
    }
    // An attempt that settles nothing leaves no object behind, best effort; a copy that never
    // returned (aborted) cannot be cleaned up here, and its orphan waits for a cleanup job.
    const discard = () => this.storage.remove(attempt).catch(() => undefined);
    const lost = async () => {
      await discard();
      return completing();
    };

    const head = await this.storage.head(attempt, signal);
    if (head === null) {
      await discard();
      throw apiError(409, 'file.not_uploaded');
    }

    if (head.size > FILE_MAX_SIZE_BYTES || head.size !== file.size) {
      // The stored size, not the declared one: the row then says what is really in the bucket.
      const size = Math.min(head.size, 2 ** 31 - 1);
      const rejected = await this.repository.settle(file.id, lease, 'REJECTED', size);
      if (!rejected) throw await lost();
      await discard();
      throw head.size > FILE_MAX_SIZE_BYTES ? tooLarge() : apiError(409, 'file.size_mismatch');
    }

    const detected = await sniffFileType(
      await this.storage.readStart(attempt, SNIFF_BYTES, signal),
      file.mime,
    );
    if (detected === null) {
      const rejected = await this.repository.settle(file.id, lease, 'REJECTED', head.size);
      if (!rejected) throw await lost();
      await discard();
      throw apiError(415, 'file.type_mismatch');
    }

    // Images stay PENDING: the worker decodes them, writes the previews and sets READY (UL-266).
    // The event is written in the same transaction as the completion, so it is never lost.
    const applied = isImage(detected)
      ? await this.repository.completeImage(file.id, lease, attempt, head.size, detected, (tx) =>
          this.outbox.add(tx, 'file.uploaded', { fileId: file.id }),
        )
      : await this.repository.settle(file.id, lease, 'READY', head.size, detected, attempt);
    // The lease ran out meanwhile: another call may be checking the file. Never READY on this.
    if (!applied) throw await lost();
    await this.storage.remove(upload).catch(() => undefined);
    const settled = await this.repository.findById(file.id);
    if (settled === null) throw apiError(404, 'file.not_found');
    return toResponse(settled);
  }

  /**
   * The one rule of who may read an attached file (architecture §9 "Download", UL-286): a file of
   * a message follows its channel (`channel.read`, ADR-0006), a file of a task follows the task's
   * project (`project.task.read`). Both `download` and the batch `sign` go through here, so the
   * two branches live in exactly one place.
   */
  private async canReadAttachment(user: { id: string }, file: DownloadTargetRow): Promise<boolean> {
    if (file.message !== null) {
      return this.access.can(user, 'channel.read', { channelId: file.message.channelId });
    }
    if (file.task !== null) {
      return this.access.can(user, 'project.task.read', {
        workspaceId: file.workspaceId,
        projectId: file.task.projectId,
      });
    }
    return false;
  }

  /**
   * A short presigned GET of an attached file (UL-264, architecture §9 "Download"). The rights
   * are checked on every call, because the link itself cannot be revoked: the file's message must
   * be in a channel the caller may read, otherwise 403. A file that is not attached to a live
   * message (still in a composer, rejected, its message deleted) is 404 for everyone; task
   * attachments come with phase 8. Raster images may open inline, anything else (SVG included)
   * is sent as an attachment, with the type the api checked.
   */
  async download(
    userId: string,
    fileId: string,
    as?: FileDownloadQuery['as'],
  ): Promise<FileDownloadResponse> {
    const file = await this.repository.findDownloadTarget(fileId);
    if (file == null || (file.message === null && file.task === null)) {
      throw apiError(404, 'file.not_found');
    }
    if (!(await this.canReadAttachment({ id: userId }, file))) {
      throw apiError(403, 'file.download_forbidden');
    }
    if (!isServable(file)) throw apiError(404, 'file.not_found');

    // FILE_DOWNLOAD_URL_TTL_SECONDS: the contracts' 120 s unless the environment shortens it (UL-273).
    const term = linkTerm(this.config.get('FILE_DOWNLOAD_URL_TTL_SECONDS', { infer: true }));
    if (isOver(term)) throw apiError(403, 'file.download_forbidden');
    const url = await this.signOriginal(file, term, as === 'attachment');
    if (isOver(term)) throw apiError(403, 'file.download_forbidden');
    return { url, expiresAt: term.expiresAt.toISOString() };
  }

  /**
   * Links for many files at once (UL-265, architecture §9 "Files"), for the images of a feed page.
   * The same rule as `download`, applied to the batch without N+1: one query for the files with
   * their messages, one look-up of the channels the caller may read (ADR-0002 §4), then signing,
   * which is local. A file the caller may not have is `unavailable`, like a missing one: the
   * answer never tells whether a foreign id exists, and one bad id does not fail the others.
   *
   * The one POST a support session may call (UL-894): it gets images of PUBLIC channels only
   * (`isSignable`, and the look-up lists no other channel for it), for no longer than the session
   * lasts (`linkTerm`); every other file is `unavailable`.
   */
  async sign(userId: string, ids: readonly string[]): Promise<SignFilesResponse> {
    const unique = [...new Set(ids)];
    const files = new Map(
      (await this.repository.findDownloadTargets(unique)).map((file) => [file.id, file]),
    );
    const servable = [...files.values()].filter((file) => isServable(file) && isSignable(file));
    const user = { id: userId };
    // One look-up of the readable channels covers every message file (ADR-0002 §4) — and runs
    // only when the batch has any: a batch of task files never waits for a list it does not
    // use, just as `download` skips it for a task file (UL-765). Task files check
    // `canReadAttachment` once per distinct project, memoized, so a feed page of one
    // project costs one pair of role reads, not one per file. Kept as a promise and awaited inside
    // each element, so a failed look-up degrades the message files only, never the task files.
    const readableChannels: Promise<Set<string>> = servable.some((file) => file.message !== null)
      ? this.access.listAllReadableChannelIds(user).then((channelIds) => new Set(channelIds))
      : Promise.resolve(new Set<string>());
    // Handled per element below; this keeps a batch without message waiters from an unhandled
    // rejection.
    readableChannels.catch(() => undefined);
    // The promise is memoized, not its result: the files are signed in parallel, so a stored
    // boolean would still let every file of one project start its own check before any ended.
    const readableProjects = new Map<string, Promise<boolean>>();
    const taskReadable = (file: DownloadTargetRow & { task: { projectId: string } }) => {
      const key = `${file.workspaceId}/${file.task.projectId}`;
      let readable = readableProjects.get(key);
      if (readable === undefined) {
        readable = this.canReadAttachment(user, file);
        readableProjects.set(key, readable);
      }
      return readable;
    };

    // One term for the whole answer: its `expiresAt` and every link come from the same numbers.
    const term = linkTerm(FILE_SIGN_URL_TTL_SECONDS);
    const signed = await Promise.all(
      unique.map(async (id): Promise<SignedFile> => {
        // Every element is isolated (UL-765): an exception inside one — a dropped connection in
        // the channel or project check, a race with a deleted row — degrades that id to the same answer a
        // foreign one gives instead of failing the whole batch and stripping the other files of
        // their links.
        try {
          const file = files.get(id);
          if (!isServable(file) || !isSignable(file)) return { id, status: 'unavailable' };
          const readable =
            file.message !== null
              ? (await readableChannels).has(file.message.channelId)
              : await taskReadable(file as DownloadTargetRow & { task: { projectId: string } });
          if (!readable || isOver(term)) return { id, status: 'unavailable' };
          return { id, status: 'signed', ...(await this.signWithPreviews(file, term)) };
        } catch (error) {
          this.logger.warn(
            `sign: file ${id} degraded to unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { id, status: 'unavailable' };
        }
      }),
    );
    // The session ran out while some file was checked or signed: every link of the answer is dead,
    // the ones signed in time too.
    const answer = isOver(term)
      ? unique.map((id): SignedFile => ({ id, status: 'unavailable' }))
      : signed;
    return { files: answer, expiresAt: term.expiresAt.toISOString() };
  }

  /**
   * The original: inline for a raster image unless `forceAttachment` (UL-269), an attachment
   * otherwise, with the checked type.
   */
  private signOriginal(
    file: FileRow,
    { expiresIn, signingDate }: LinkTerm,
    forceAttachment = false,
  ): Promise<string> {
    return this.storage.presignGet({
      key: file.storageKey,
      expiresIn,
      signingDate,
      downloadName: file.name,
      disposition: !forceAttachment && isInlineFileType(file.mime) ? 'inline' : 'attachment',
      contentType: file.mime,
    });
  }

  /**
   * The original and, for a raster image, its two previews: the worker's webp files once it
   * recorded the image's size (UL-266), the original itself until then.
   */
  private async signWithPreviews(
    file: DownloadTargetRow,
    term: LinkTerm,
  ): Promise<{ url: string; thumbUrl: string | null; previewUrl: string | null }> {
    const url = await this.signOriginal(file, term);
    if (!isInlineFileType(file.mime)) return { url, thumbUrl: null, previewUrl: null };
    if (file.width === null) return { url, thumbUrl: url, previewUrl: url };

    const preview = (variant: 'thumb_320' | 'preview_1280') =>
      this.storage.presignGet({
        key: previewKeyOf(file.storageKey, variant),
        expiresIn: term.expiresIn,
        signingDate: term.signingDate,
        downloadName: file.name.replace(/\.[^.]*$/, '') + '.webp',
        disposition: 'inline',
        contentType: 'image/webp',
      });
    const [thumbUrl, previewUrl] = await Promise.all([
      preview('thumb_320'),
      preview('preview_1280'),
    ]);
    return { url, thumbUrl, previewUrl };
  }
}
