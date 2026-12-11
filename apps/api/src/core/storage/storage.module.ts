import { Global, Module } from '@nestjs/common';
import { StorageService } from './storage.service.js';

/**
 * Object storage for the api and the worker (UL-260). Global: uploads, downloads and previews
 * all share the one pair of S3 clients. Nothing connects at startup; the first request does.
 */
@Global()
@Module({
  providers: [StorageService],
  exports: [StorageService],
})
export class StorageModule {}
