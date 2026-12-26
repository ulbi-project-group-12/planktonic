import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  CreateUploadUrlBody,
  FileDownloadQuery,
  FileDownloadResponse,
  FileIdParams,
  FileResponse,
  HttpErrorResponse,
  RateLimitedResponse,
  SignFilesBody,
  SignFilesResponse,
  UploadUrlResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { FilesService } from './files.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in FilesService. */
@Controller('files')
@RequireAccess({ kind: 'authenticated' })
export class FilesController {
  constructor(private readonly filesService: FilesService) {}

  @Post('upload-url')
  @HttpCode(201)
  @RateLimit('upload')
  @ApiZodResponse(201, 'A PENDING file and the presigned PUT for its bytes', UploadUrlResponse)
  @ApiZodResponse(400, 'The body failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Uploading to this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  @ApiZodResponse(413, 'The declared size is over the limit', HttpErrorResponse)
  @ApiZodResponse(415, 'Files of the declared type are not allowed', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Over the per-user upload limit; `Retry-After` and `retryAfterMs` say when to retry',
    RateLimitedResponse,
  )
  createUploadUrl(
    @Body({ schema: CreateUploadUrlBody }) body: CreateUploadUrlBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<UploadUrlResponse> {
    return this.filesService.createUploadUrl(user.id, body);
  }

  @Post(':fileId/complete')
  @HttpCode(200)
  @ApiZodResponse(200, 'The READY file', FileResponse)
  @ApiZodResponse(400, 'The file id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Uploading to this channel is no longer allowed', HttpErrorResponse)
  @ApiZodResponse(404, 'No such file of the caller', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'Not uploaded yet, another size than declared, or rejected earlier',
    HttpErrorResponse,
  )
  @ApiZodResponse(413, 'The stored object is over the limit', HttpErrorResponse)
  @ApiZodResponse(415, 'The content is not of the declared type', HttpErrorResponse)
  complete(
    @Param({ schema: FileIdParams }) { fileId }: FileIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FileResponse> {
    return this.filesService.complete(user.id, fileId);
  }

  @Get(':fileId/download')
  @HttpCode(200)
  @ApiZodResponse(
    200,
    'A presigned GET of the file, valid for FILE_DOWNLOAD_URL_TTL_SECONDS',
    FileDownloadResponse,
  )
  @ApiZodResponse(400, 'The file id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, "The caller may not read the file's channel", HttpErrorResponse)
  @ApiZodResponse(404, 'No such file attached to a live message', HttpErrorResponse)
  download(
    @Param({ schema: FileIdParams }) { fileId }: FileIdParams,
    @Query({ schema: FileDownloadQuery }) { as }: FileDownloadQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<FileDownloadResponse> {
    return this.filesService.download(user.id, fileId, as);
  }

  @Post('sign')
  @HttpCode(200)
  @ApiZodResponse(
    200,
    'Links for every requested file the caller may read; `unavailable` for the rest',
    SignFilesResponse,
  )
  @ApiZodResponse(
    400,
    'The body failed its contract (at most FILE_SIGN_MAX_IDS ids)',
    ValidationErrorResponse,
  )
  sign(
    @Body({ schema: SignFilesBody }) body: SignFilesBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<SignFilesResponse> {
    return this.filesService.sign(user.id, body.ids);
  }
}
