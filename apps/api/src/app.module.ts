import { Module } from '@nestjs/common';
import { SentryModule } from '@sentry/nestjs/setup';
import { AuditModule } from './core/audit/audit.module.js';
import { appConfigModule } from './core/config/config.module.js';
import { InstanceModule } from './core/instance/instance.module.js';
import { LoggingModule } from './core/logging/logging.module.js';
import { MetricsModule } from './core/metrics/metrics.module.js';
import { OutboxModule } from './core/outbox/outbox.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { MaintenanceModule } from './core/settings/maintenance.module.js';
import { SettingsModule } from './core/settings/settings.module.js';
import { QueueModule } from './core/queue/queue.module.js';
import { StorageModule } from './core/storage/storage.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AiModule } from './modules/ai/ai.module.js';
import { ImpersonationModule } from './modules/impersonation/impersonation.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { ChannelsModule } from './modules/channels/channels.module.js';
import { FilesModule } from './modules/files/files.module.js';
import { GithubModule } from './modules/github/github.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { MobileModule } from './modules/mobile/mobile.module.js';
import { MentionsModule } from './modules/mentions/mentions.module.js';
import { MessagesModule } from './modules/messages/messages.module.js';
import { NotificationCenterModule } from './modules/notifications/notification-center.module.js';
import { NotificationLevelModule } from './modules/notifications/notification-level.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { PinsModule } from './modules/pins/pins.module.js';
import { PushDevicesModule } from './modules/push-devices/push-devices.module.js';
import { PushModule } from './modules/push/push.module.js';
import { SavedMessagesModule } from './modules/saved/saved-messages.module.js';
import { QueueDebugModule } from './modules/queue-debug/queue-debug.module.js';
import { ReactionsModule } from './modules/reactions/reactions.module.js';
import { ReadStateModule } from './modules/read-state/read-state.module.js';
import { RealtimeModule } from './modules/realtime/realtime.module.js';
import { TelegramModule } from './modules/telegram/telegram.module.js';
import { StandupsModule } from './modules/standups/standups.module.js';
import { DecisionsModule } from './modules/decisions/decisions.module.js';
import { SearchModule } from './modules/search/search.module.js';
import { ScheduledMessagesModule } from './modules/scheduled-messages/scheduled-messages.module.js';
import { TasksModule } from './modules/tasks/tasks.module.js';
import { ThreadsModule } from './modules/threads/threads.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { VoiceModule } from './modules/voice/voice.module.js';
import { WorkspaceModule } from './modules/workspace/workspace.module.js';

/** The HTTP + Socket.IO app (main.ts). Background jobs run in `WorkerModule` (worker.ts). */
@Module({
  imports: [
    // Names an error event by its route pattern (`GET /api/channels/:channelId`), never the raw
    // url. The SDK itself starts in instrument.ts; without SENTRY_DSN this module does nothing.
    SentryModule.forRoot(),
    appConfigModule(),
    InstanceModule,
    LoggingModule,
    MetricsModule,
    PrismaModule,
    AuditModule,
    OutboxModule,
    SettingsModule,
    MaintenanceModule,
    // The api only enqueues: no processor is a provider here (UL-254, worker.module.ts).
    QueueModule.forRoot('producer'),
    StorageModule,
    // Before AuthModule: its global guard (the minimum app version, UL-493) must run before the
    // auth guard, so an outdated app gets 426 rather than 401. Global guards run in the order
    // their modules are registered; app-version.e2e-spec.ts checks it.
    MobileModule,
    AuthModule,
    AdminModule,
    ImpersonationModule,
    ChannelsModule,
    FilesModule,
    GithubModule,
    HealthModule,
    MentionsModule,
    MessagesModule,
    NotificationsModule,
    NotificationCenterModule,
    NotificationLevelModule,
    PinsModule,
    PushDevicesModule,
    PushModule,
    SavedMessagesModule,
    QueueDebugModule,
    ReactionsModule,
    ReadStateModule,
    RealtimeModule,
    ScheduledMessagesModule,
    StandupsModule,
    SearchModule,
    TasksModule,
    TelegramModule,
    DecisionsModule,
    AiModule,
    ThreadsModule,
    UsersModule,
    VoiceModule,
    WorkspaceModule,
  ],
})
export class AppModule {}
