import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WorkerEnv } from '../../core/config/worker-env.js';
import { AiProvider, aiProviderConfigFromEnv } from './ai-provider.js';
import { AiRequestsController } from './ai-requests.controller.js';
import { AiRequestsService } from './ai-requests.service.js';

/** The AI assistant's REST surface (phase 13). The worker side is `AiWorkerModule` below. */
@Module({
  controllers: [AiRequestsController],
  providers: [AiRequestsService],
})
export class AiModule {}

/**
 * Worker side (UL-382): the chat client built from OPENAI_BASE_URL, OPENAI_API_KEY and
 * AI_CHAT_MODEL. Imported by WorkerModule only: the api never holds the LLM key, and its env
 * schema does not even read these variables (core/config/worker-env.ts).
 */
@Module({
  providers: [
    {
      provide: AiProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService<WorkerEnv, true>) =>
        new AiProvider(
          aiProviderConfigFromEnv({
            OPENAI_BASE_URL: config.get('OPENAI_BASE_URL', { infer: true }),
            OPENAI_API_KEY: config.get('OPENAI_API_KEY', { infer: true }),
            AI_CHAT_MODEL: config.get('AI_CHAT_MODEL', { infer: true }),
          }),
        ),
    },
  ],
  exports: [AiProvider],
})
export class AiWorkerModule {}
