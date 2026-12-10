import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SentryModule } from '@sentry/nestjs/setup';
import { mayReadEnvFile, ROOT_ENV_FILE } from './core/config/env-file.js';
import { validateEnv } from './core/config/env.js';
import { AuditModule } from './core/audit/audit.module.js';
import { InstanceModule } from './core/instance/instance.module.js';
import { LoggingModule } from './core/logging/logging.module.js';
import { MetricsModule } from './core/metrics/metrics.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { ChannelsModule } from './modules/channels/channels.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { MobileModule } from './modules/mobile/mobile.module.js';
import { MessagesModule } from './modules/messages/messages.module.js';
import { RealtimeModule } from './modules/realtime/realtime.module.js';
import { TasksModule } from './modules/tasks/tasks.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { WorkspaceModule } from './modules/workspace/workspace.module.js';

@Module({
  imports: [
    // Names an error event by its route pattern (`GET /api/channels/:channelId`), never the raw
    // url. The SDK itself starts in instrument.ts; without SENTRY_DSN this module does nothing.
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
      // Only the repo-root .env, resolved from the module location rather than the current
      // directory, and the same file the Prisma CLI reads (core/config/env-file.ts).
      envFilePath: ROOT_ENV_FILE,
      // Production containers and every test or verification run (NODE_ENV=test) read the
      // exported environment only: no env file is ever loaded there, so a test never picks up
      // a developer's .env.
      ignoreEnvFile: !mayReadEnvFile(),
    }),
    InstanceModule,
    LoggingModule,
    MetricsModule,
    PrismaModule,
    AuditModule,
    // Before AuthModule: its global guard (the minimum app version, UL-493) must run before the
    // auth guard, so an outdated app gets 426 rather than 401. Global guards run in the order
    // their modules are registered; app-version.e2e-spec.ts checks it.
    MobileModule,
    AuthModule,
    ChannelsModule,
    HealthModule,
    MessagesModule,
    RealtimeModule,
    TasksModule,
    UsersModule,
    WorkspaceModule,
  ],
})
export class AppModule {}
