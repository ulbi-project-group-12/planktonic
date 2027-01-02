/**
 * Every BullMQ queue, in one place (STACK §10 lists the planned ones). A name is `<area>.<job>`:
 * BullMQ keys are `bull:<name>:…`, so a name never contains `:`. The api enqueues through
 * `QueueModule.forFeature(name)`; the processor of a queue is a provider of `WorkerModule` only.
 */
export const QUEUES = {
  /** Diagnostic job behind QUEUE_DEBUG (UL-254): proves api → Redis → worker end to end. */
  debugPing: 'debug.ping',
  /** Opens a standup day (UL-371): one Job Scheduler per configuration, `standup:<configId>`. */
  standupRemind: 'standup.remind',
  /** The AI summary of a standup day (UL-407): one job per start, its id its token, plus the sweep. */
  standupSummarize: 'standup.summarize',
  /** Push notification for a new message (UL-497): api enqueues, the worker sends to APNs/FCM. */
  pushMessage: 'push.message',
  /** Every 2 s moves unrelayed outbox rows to their queues (UL-256, src/core/outbox). */
  outboxRelay: 'outbox.relay',
  /** Image previews and dimensions after `complete` (UL-266, modules/files). */
  filesProcess: 'files.process',
  /** Hourly sweep of orphaned files (UL-766): objects and rows of files never attached. */
  filesSweep: 'files.sweep',
  /** A task got a new assignee (UL-292): the notification of UL-345 starts here. */
  taskAssigned: 'task.assigned',
  /** A task became blocked (UL-305): the notification of UL-345 starts here. */
  taskBlocked: 'task.blocked',
  /** Hourly scan for deadlines within the next 24 hours (UL-309): writes `task.due_soon` events. */
  tasksDeadline: 'tasks.deadline',
  /** A task's deadline is near (UL-309): the notification of UL-345 starts here. */
  taskDueSoon: 'task.due_soon',
  /** Mention notifications (UL-341): a `mention.created` outbox event → `notify()` per person. */
  notifyMention: 'notify.mention',
  /** Thread digests (UL-347): a reply opens a 10-minute window, its delayed job notifies. */
  notifyDigest: 'notify.digest',
  /** A new notification (UL-356): which channels outside the app carry it and when, plus the sweep. */
  notifyDeliver: 'notify.deliver',
  /** One Telegram message per notification (UL-356): the worker checks, builds and sends it. */
  telegramSend: 'telegram.send',
  /** Scheduled messages (UL-201): one delayed job per version of a message, plus the sweep. */
  scheduledMessages: 'messages.scheduled',
  /** GitHub webhook deliveries (UL-318): the route enqueues, the worker processes (UL-319). */
  githubWebhook: 'github.webhook',
  /** Every 5 minutes: GitHub deliveries whose `github.webhook` job is lost (UL-1024). */
  githubDeliverySweep: 'github.delivery_sweep',
  /** Delayed two-factor account recovery (UL-486): one delayed completion job plus the sweep. */
  twoFactorRecovery: 'auth.two-factor-recovery',
  /** Hourly sweep of long-expired password reset and sign-in links (UL-811). */
  expiredLinksSweep: 'auth.expired-links-sweep',
  /** Hourly: deletes old rows of the service tables (UL-910, modules/retention). */
  retentionSweep: 'retention.sweep',
  /** Every chat call to the model (UL-384): one job per AI request, its id the request id. */
  aiGenerate: 'ai.generate',
  /** One small call to the own AI provider of a workspace, for its owner who waits (UL-1125). */
  aiProviderCheck: 'ai.provider_check',
  /** The AI search index (UL-387): windows of channel messages → `ai_chunks`. */
  aiIndex: 'ai.index',
  /** Every 6 h: the free models of the provider's catalog → `ai_models` (UL-547). */
  aiCatalogSync: 'ai.catalog_sync',
  /** Every minute: AI requests whose `ai.generate` job is lost (UL-847). */
  aiRequestSweep: 'ai.request_sweep',
  /** Durable LiveKit voice access revocations and their recovery sweep (UL-767, ADR-0010). */
  voiceAccess: 'voice.access',
  /** Letters to a user about a ban or an unban (UL-565, modules/admin). */
  accountLetter: 'account.letter',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
