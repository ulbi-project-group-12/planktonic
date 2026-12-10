import { Module } from '@nestjs/common';
import { GithubAppService } from './github-app.service.js';

/**
 * The GitHub integration (phase 10, architecture §8). For now the App client only; installation,
 * webhooks and PR links build on `GithubAppService`.
 */
@Module({
  providers: [GithubAppService],
  exports: [GithubAppService],
})
export class GithubModule {}
