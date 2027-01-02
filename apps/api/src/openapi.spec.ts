import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportOpenApi } from './openapi.js';

// vitest.config.ts sets NODE_ENV=test and URLs no service listens on, so this also proves the
// export needs neither a database nor Redis.
let directory: string;
let text: string;
let document: {
  openapi: string;
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components?: { schemas?: Record<string, unknown> };
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'openapi-'));
  await exportOpenApi(join(directory, 'a.json'));
  await exportOpenApi(join(directory, 'b.json'));
  text = await readFile(join(directory, 'a.json'), 'utf8');
  document = JSON.parse(text) as typeof document;
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('pnpm openapi:export', () => {
  it('is deterministic', async () => {
    expect(await readFile(join(directory, 'b.json'), 'utf8')).toBe(text);
  });

  it('describes every route of AppModule, debug routes excluded', () => {
    expect(document.openapi).toMatch(/^3\.0\./);
    const operations = Object.entries(document.paths).flatMap(([path, item]) =>
      Object.entries(item).map(
        ([method, operation]) => `${method} ${path} ${String(operation.operationId)}`,
      ),
    );
    expect(operations.sort()).toEqual([
      'delete /api/admin/impersonations/{impersonationId} Admin_stopImpersonation',
      'delete /api/admin/mode Admin_exitMode',
      'delete /api/auth/linked-accounts/github Auth_unlinkGithub',
      'delete /api/auth/sessions Auth_revokeOtherSessions',
      'delete /api/auth/sessions/{sessionId} Auth_revokeSession',
      'delete /api/channels/{channelId}/messages/{messageId} Messages_delete',
      'delete /api/channels/{channelId}/messages/{messageId}/reactions/{emoji} Reactions_remove',
      'delete /api/channels/{channelId}/messages/{messageId}/replies/{replyId} Threads_delete',
      'delete /api/channels/{channelId}/messages/{messageId}/saved SavedMessage_remove',
      'delete /api/channels/{channelId}/notification-level NotificationLevel_reset',
      'delete /api/channels/{channelId}/pins/{messageId} Pins_unpin',
      'delete /api/me/push-devices/{id} PushDevices_remove',
      'delete /api/scheduled-messages/{scheduledMessageId} ScheduledMessages_delete',
      'delete /api/users/me/dnd Dnd_clear',
      'delete /api/users/me/telegram Telegram_unlink',
      'delete /api/workspaces/{slug}/ai-settings WorkspaceAiSettings_remove',
      'delete /api/workspaces/{slug}/channels/{channelId}/invites/{inviteId} Channel_revokeInvite',
      'delete /api/workspaces/{slug}/channels/{channelId}/members/{userId} Channel_removeMember',
      'delete /api/workspaces/{slug}/members/{userId} Workspace_removeMember',
      'delete /api/workspaces/{slug}/projects/{key}/decisions/{decisionId}/tasks/{taskKey} Decision_unlinkTask',
      'delete /api/workspaces/{slug}/projects/{key}/github/repository Github_disconnectRepository',
      'delete /api/workspaces/{slug}/projects/{key}/members/{userId} Project_removeMember',
      'delete /api/workspaces/{slug}/projects/{key}/notification-level ProjectNotificationLevel_reset',
      'delete /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/checklist/{itemId} TaskChecklist_delete',
      'delete /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/files/{fileId} TaskFiles_detach',
      'delete /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/linked-messages/{messageId} TaskLinkedMessages_unlink',
      'delete /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/pull-requests/{pullRequestId} TaskPullRequests_unlink',
      'get /api/admin/ai/models Admin_aiModels',
      'get /api/admin/audit Admin_audit',
      'get /api/admin/mode Admin_mode',
      'get /api/admin/settings Admin_settings',
      'get /api/admin/stats Admin_stats',
      'get /api/admin/users Admin_users',
      'get /api/admin/users/{userId} Admin_user',
      'get /api/admin/workspaces Admin_workspaces',
      'get /api/admin/workspaces/{workspaceId} Admin_workspace',
      'get /api/ai/requests/{requestId} AiRequest_get',
      'get /api/auth/github Auth_startGithub',
      'get /api/auth/github/callback Auth_githubCallback',
      'get /api/auth/impersonation Auth_impersonation',
      'get /api/auth/linked-accounts Auth_listLinkedAccounts',
      'get /api/auth/me Auth_me',
      'get /api/auth/passkeys Auth_passkeyList',
      'get /api/auth/reauth Auth_reauthStatus',
      'get /api/auth/sessions Auth_listSessions',
      'get /api/auth/two-factor Auth_twoFactorStatus',
      'get /api/auth/web-providers Auth_webProviders',
      'get /api/channels/{channelId}/messages Messages_list',
      'get /api/channels/{channelId}/messages/{messageId}/replies Threads_list',
      'get /api/channels/{channelId}/notification-level NotificationLevel_get',
      'get /api/channels/{channelId}/pins Pins_list',
      'get /api/channels/{channelId}/saved-messages SavedMessage_listInChannel',
      'get /api/config/mobile Config_mobile',
      'get /api/files/{fileId}/download Files_download',
      'get /api/health Health_live',
      'get /api/health/ready Health_ready',
      'get /api/notifications Notification_list',
      'get /api/notifications/unread-count Notification_getUnreadCount',
      'get /api/push/config Push_config',
      'get /api/scheduled-messages ScheduledMessages_list',
      'get /api/users/me/dnd Dnd_get',
      'get /api/users/me/telegram Telegram_status',
      'get /api/users/me/work-hours WorkHours_get',
      'get /api/workspaces Workspace_list',
      'get /api/workspaces/{slug} Workspace_getBySlug',
      'get /api/workspaces/{slug}/ai-settings WorkspaceAiSettings_get',
      'get /api/workspaces/{slug}/channels/{channelId} Channel_getById',
      'get /api/workspaces/{slug}/channels/{channelId}/invites Channel_listInvites',
      'get /api/workspaces/{slug}/channels/{channelId}/members Channel_listMembers',
      'get /api/workspaces/{slug}/direct-messages Channel_listDirectMessages',
      'get /api/workspaces/{slug}/group-conversations Channel_listGroupConversations',
      'get /api/workspaces/{slug}/invites Invite_list',
      'get /api/workspaces/{slug}/members Workspace_listMembers',
      'get /api/workspaces/{slug}/my-mentions Mention_listMine',
      'get /api/workspaces/{slug}/my-tasks Task_listMine',
      'get /api/workspaces/{slug}/presence Workspace_getPresence',
      'get /api/workspaces/{slug}/projects Project_list',
      'get /api/workspaces/{slug}/projects/{key} Project_getByKey',
      'get /api/workspaces/{slug}/projects/{key}/assignees Task_listAssignees',
      'get /api/workspaces/{slug}/projects/{key}/board Board_get',
      'get /api/workspaces/{slug}/projects/{key}/channels Channel_list',
      'get /api/workspaces/{slug}/projects/{key}/columns BoardColumn_list',
      'get /api/workspaces/{slug}/projects/{key}/decisions Decision_list',
      'get /api/workspaces/{slug}/projects/{key}/decisions/{decisionId} Decision_getById',
      'get /api/workspaces/{slug}/projects/{key}/github Github_getConnection',
      'get /api/workspaces/{slug}/projects/{key}/member-candidates Project_listMemberCandidates',
      'get /api/workspaces/{slug}/projects/{key}/members Project_listMembers',
      'get /api/workspaces/{slug}/projects/{key}/notification-level ProjectNotificationLevel_get',
      'get /api/workspaces/{slug}/projects/{key}/standup Standup_getSettings',
      'get /api/workspaces/{slug}/projects/{key}/standup/runs Standup_listRuns',
      'get /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate} Standup_getRun',
      'get /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/summary Standup_getSummary',
      'get /api/workspaces/{slug}/projects/{key}/tasks Task_list',
      'get /api/workspaces/{slug}/projects/{key}/tasks/mentions Task_mentions',
      'get /api/workspaces/{slug}/projects/{key}/tasks/{taskKey} Task_getByKey',
      'get /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/decisions Task_listDecisions',
      'get /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/events Task_listEvents',
      'get /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/linked-messages TaskLinkedMessages_list',
      'get /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/pull-requests TaskPullRequests_list',
      'get /api/workspaces/{slug}/saved-messages SavedMessage_list',
      'get /api/workspaces/{slug}/search/messages Search_messages',
      'patch /api/admin/ai/models/{id} Admin_updateAiModel',
      'patch /api/channels/{channelId}/messages/{messageId} Messages_update',
      'patch /api/channels/{channelId}/messages/{messageId}/replies/{replyId} Threads_update',
      'patch /api/notifications/read-all Notification_markAllRead',
      'patch /api/notifications/{id}/read Notification_markRead',
      'patch /api/scheduled-messages/{scheduledMessageId} ScheduledMessages_update',
      'patch /api/users/me Users_updateMe',
      'patch /api/workspaces/{slug} Workspace_update',
      'patch /api/workspaces/{slug}/channels/{channelId} Channel_update',
      'patch /api/workspaces/{slug}/channels/{channelId}/members/{userId} Channel_updateMemberRole',
      'patch /api/workspaces/{slug}/members/{userId}/role Workspace_changeMemberRole',
      'patch /api/workspaces/{slug}/projects/{key} Project_update',
      'patch /api/workspaces/{slug}/projects/{key}/github Github_updateConnection',
      'patch /api/workspaces/{slug}/projects/{key}/members/{userId}/role Project_changeMemberRole',
      'patch /api/workspaces/{slug}/projects/{key}/tasks/{taskKey} Task_update',
      'patch /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/checklist/{itemId} TaskChecklist_update',
      'post /api/admin/ai/gate/release Admin_releaseAiGate',
      'post /api/admin/ai/models/catalog/refresh Admin_refreshAiCatalog',
      'post /api/admin/ai/models/{id}/breaker Admin_setAiModelBreaker',
      'post /api/admin/audit/export Admin_auditExport',
      'post /api/admin/impersonations Admin_startImpersonation',
      'post /api/admin/mode Admin_enterMode',
      'post /api/admin/settings/restore Admin_restoreSetting',
      'post /api/admin/users/{userId}/ban Admin_banUser',
      'post /api/admin/users/{userId}/sign-out Admin_signOutUser',
      'post /api/admin/users/{userId}/unban Admin_unbanUser',
      'post /api/admin/workspaces/{workspaceId}/ownership Admin_transferWorkspace',
      'post /api/ai/requests AiRequest_create',
      'post /api/ai/requests/{requestId}/cancel AiRequest_cancel',
      'post /api/auth/apple Auth_appleSignIn',
      'post /api/auth/apple/android/complete Auth_appleAndroidComplete',
      'post /api/auth/apple/android/start Auth_appleAndroidStart',
      'post /api/auth/apple/nonce Auth_appleNonce',
      'post /api/auth/email-link Auth_requestEmailLink',
      'post /api/auth/email-link/verify Auth_verifyEmailLink',
      'post /api/auth/github/complete Auth_githubComplete',
      'post /api/auth/github/link Auth_startGithubLink',
      'post /api/auth/github/link/complete Auth_completeGithubLink',
      'post /api/auth/github/native/complete Auth_completeGithubNative',
      'post /api/auth/github/native/link/complete Auth_completeGithubNativeLink',
      'post /api/auth/github/native/link/start Auth_startGithubNativeLink',
      'post /api/auth/github/native/start Auth_startGithubNative',
      'post /api/auth/google Auth_googleSignIn',
      'post /api/auth/google/nonce Auth_googleNonce',
      'post /api/auth/impersonation/exchange Auth_exchangeImpersonation',
      'post /api/auth/impersonation/stop Auth_stopImpersonation',
      'post /api/auth/login Auth_login',
      'post /api/auth/login/passkey Auth_passkeyLogin',
      'post /api/auth/login/passkey/options Auth_passkeyLoginOptions',
      'post /api/auth/login/two-factor Auth_twoFactorLogin',
      'post /api/auth/login/two-factor/recovery Auth_twoFactorRecoveryRequest',
      'post /api/auth/login/two-factor/recovery/cancel Auth_twoFactorRecoveryCancel',
      'post /api/auth/logout Auth_logout',
      'post /api/auth/passkeys Auth_passkeyRegister',
      'post /api/auth/passkeys/registration-options Auth_passkeyRegistrationOptions',
      'post /api/auth/passkeys/{id}/delete Auth_passkeyDelete',
      'post /api/auth/password-reset/confirm Auth_confirmPasswordReset',
      'post /api/auth/password-reset/request Auth_requestPasswordReset',
      'post /api/auth/reauth Auth_reauth',
      'post /api/auth/reauth/code Auth_reauthSendCode',
      'post /api/auth/refresh Auth_refresh',
      'post /api/auth/register Auth_register',
      'post /api/auth/two-factor/confirm Auth_twoFactorSetupConfirm',
      'post /api/auth/two-factor/disable Auth_twoFactorDisable',
      'post /api/auth/two-factor/recovery-codes Auth_twoFactorRecoveryCodes',
      'post /api/auth/two-factor/setup Auth_twoFactorSetupStart',
      'post /api/auth/verify-email Auth_confirmEmailVerification',
      'post /api/auth/verify-email/resend Auth_resendEmailVerification',
      'post /api/channels/{channelId}/messages Messages_create',
      'post /api/channels/{channelId}/messages/{messageId}/forward Messages_forward',
      'post /api/channels/{channelId}/messages/{messageId}/replies Threads_create',
      'post /api/channels/{channelId}/read Channel_markRead',
      'post /api/channels/{channelId}/scheduled-messages ScheduledMessages_create',
      'post /api/files/sign Files_sign',
      'post /api/files/upload-url Files_createUploadUrl',
      'post /api/files/{fileId}/complete Files_complete',
      'post /api/invites/accept Invite_accept',
      'post /api/invites/preview Invite_preview',
      'post /api/invites/{inviteId}/revoke Invite_revoke',
      'post /api/me/push-devices PushDevices_register',
      'post /api/push/test Push_test',
      'post /api/push/unsubscribe Push_unsubscribe',
      'post /api/scheduled-messages/{scheduledMessageId}/send ScheduledMessages_sendNow',
      'post /api/users/me/telegram/link Telegram_startLink',
      'post /api/workspaces Workspace_create',
      'post /api/workspaces/{slug}/ai-settings/test WorkspaceAiSettings_test',
      'post /api/workspaces/{slug}/channels/{channelId}/invites Channel_createInvite',
      'post /api/workspaces/{slug}/channels/{channelId}/invites/{inviteId}/accept Channel_acceptInvite',
      'post /api/workspaces/{slug}/channels/{channelId}/leave Channel_leave',
      'post /api/workspaces/{slug}/channels/{channelId}/voice/token Voice_createToken',
      'post /api/workspaces/{slug}/direct-messages Channel_openDirectMessage',
      'post /api/workspaces/{slug}/group-conversations Channel_createGroupConversation',
      'post /api/workspaces/{slug}/invites Invite_create',
      'post /api/workspaces/{slug}/members/{userId}/ownership Workspace_transferOwnership',
      'post /api/workspaces/{slug}/projects Project_create',
      'post /api/workspaces/{slug}/projects/{key}/channels Channel_create',
      'post /api/workspaces/{slug}/projects/{key}/decisions Decision_create',
      'post /api/workspaces/{slug}/projects/{key}/decisions/{decisionId}/supersede Decision_supersede',
      'post /api/workspaces/{slug}/projects/{key}/github/connect Github_startConnect',
      'post /api/workspaces/{slug}/projects/{key}/github/connect/complete Github_completeConnect',
      'post /api/workspaces/{slug}/projects/{key}/leave Project_leave',
      'post /api/workspaces/{slug}/projects/{key}/members Project_addMember',
      'post /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/summary Standup_generateSummary',
      'post /api/workspaces/{slug}/projects/{key}/tasks Task_create',
      'post /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/checklist TaskChecklist_add',
      'post /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/files TaskFiles_attach',
      'post /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/move Task_move',
      'put /api/admin/ai/models/order Admin_reorderAiModels',
      'put /api/admin/settings/{key} Admin_updateSetting',
      'put /api/channels/{channelId}/messages/{messageId}/reactions/{emoji} Reactions_add',
      'put /api/channels/{channelId}/messages/{messageId}/saved SavedMessage_save',
      'put /api/channels/{channelId}/notification-level NotificationLevel_set',
      'put /api/channels/{channelId}/pins/{messageId} Pins_pin',
      'put /api/push/subscriptions Push_subscribe',
      'put /api/users/me/dnd Dnd_set',
      'put /api/users/me/work-hours WorkHours_set',
      'put /api/workspaces/{slug}/ai-settings WorkspaceAiSettings_save',
      'put /api/workspaces/{slug}/projects/{key}/decisions/{decisionId}/tasks/{taskKey} Decision_linkTask',
      'put /api/workspaces/{slug}/projects/{key}/github/repository Github_connectRepository',
      'put /api/workspaces/{slug}/projects/{key}/notification-level ProjectNotificationLevel_set',
      'put /api/workspaces/{slug}/projects/{key}/standup Standup_updateSettings',
      'put /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/answer Standup_submitAnswer',
      'put /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/linked-messages/{messageId} TaskLinkedMessages_link',
      'put /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/pull-requests TaskPullRequests_link',
    ]);
  });

  it('documents the workspace creation contract and bearer authentication', () => {
    expect(document.paths['/api/workspaces']?.post).toMatchObject({
      security: [{ bearer: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { required: ['name', 'slug'] } } },
      },
      responses: {
        201: {
          content: { 'application/json': { schema: { required: ['id', 'name', 'slug'] } } },
        },
        400: {},
        401: {},
        409: {},
      },
    });
  });

  it('documents task patching with optimistic locking', () => {
    interface JsonSchema {
      required?: string[];
      properties?: Record<string, unknown>;
    }
    interface Operation {
      requestBody?: {
        content?: Record<string, { schema?: JsonSchema }>;
      };
      responses?: Record<string, { content?: Record<string, { schema?: JsonSchema }> }>;
    }
    const operation = document.paths['/api/workspaces/{slug}/projects/{key}/tasks/{taskKey}']
      ?.patch as unknown as Operation | undefined;

    const requestSchema = operation?.requestBody?.content?.['application/json']?.schema;
    expect(requestSchema?.required).toEqual(['version']);
    expect(requestSchema?.properties?.version).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 2147483647,
    });
    expect(Object.keys(requestSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(['title', 'description', 'columnId']),
    );

    expect(Object.keys(operation?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
    );
    const conflictRequired =
      operation?.responses?.['409']?.content?.['application/json']?.schema?.required;
    expect(conflictRequired).toEqual(
      expect.arrayContaining(['statusCode', 'code', 'message', 'error', 'task']),
    );
  });

  it('takes bodies, queries and responses from the contracts', () => {
    const messages = document.paths['/api/channels/{channelId}/messages'];
    expect(messages?.post).toMatchObject({
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              // UL-263: the body may be empty when files are attached (a refine checks one of the
              // two), so it is optional on the wire and has no minLength.
              required: ['clientMsgId'],
              properties: {
                body: { type: 'string', maxLength: 4000 },
                attachmentIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              },
            },
          },
        },
      },
      responses: {
        201: {
          content: {
            'application/json': {
              schema: {
                required: [
                  'id',
                  'channelId',
                  'authorId',
                  'clientMsgId',
                  'body',
                  'createdAt',
                  'version',
                  'editedAt',
                  'deletedAt',
                  'deletedByModerator',
                  'seq',
                ],
                properties: { createdAt: { type: 'string', format: 'date-time' } },
              },
            },
          },
        },
      },
    });
    expect(messages?.get).toMatchObject({
      parameters: [
        { name: 'channelId', in: 'path', required: true, schema: { format: 'uuid' } },
        { name: 'afterSeq', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'beforeSeq', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'aroundSeq', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'aroundMessageId', in: 'query', required: false, schema: { format: 'uuid' } },
        { name: 'limit', in: 'query', required: false, schema: { type: 'string' } },
      ],
      responses: {
        200: {
          content: {
            'application/json': {
              schema: {
                required: ['messages', 'hasMore'],
                properties: { messages: { type: 'array' } },
              },
            },
          },
        },
      },
    });
    const errorSchema = (operation: unknown, status: number) =>
      (operation as { responses: Record<number, { content: Record<string, { schema: unknown }> }> })
        .responses[status]?.content['application/json']?.schema;
    // A failed contract, or a file that cannot be attached (`message.attachment_invalid`, UL-881).
    expect(errorSchema(messages?.post, 400)).toMatchObject({
      anyOf: [
        { required: ['statusCode', 'code', 'message', 'issues'] },
        { required: ['statusCode', 'code', 'message', 'error'] },
      ],
    });
    expect(errorSchema(messages?.post, 403)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(errorSchema(messages?.post, 404)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(errorSchema(messages?.post, 409)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(errorSchema(messages?.get, 400)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'issues'],
    });
    const messageUpdate = document.paths['/api/channels/{channelId}/messages/{messageId}'];
    expect(messageUpdate?.patch).toMatchObject({
      parameters: [
        { name: 'channelId', in: 'path', required: true, schema: { format: 'uuid' } },
        { name: 'messageId', in: 'path', required: true, schema: { format: 'uuid' } },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              required: ['body', 'version'],
              properties: {
                body: { type: 'string', minLength: 1, maxLength: 4000 },
                version: { type: 'integer', minimum: 1 },
              },
            },
          },
        },
      },
      responses: {
        200: {
          content: {
            'application/json': {
              schema: {
                required: [
                  'id',
                  'channelId',
                  'authorId',
                  'clientMsgId',
                  'body',
                  'createdAt',
                  'version',
                  'editedAt',
                  'deletedAt',
                  'deletedByModerator',
                  'seq',
                ],
              },
            },
          },
        },
      },
    });
    expect(errorSchema(messageUpdate?.patch, 403)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(errorSchema(messageUpdate?.patch, 404)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(errorSchema(messageUpdate?.patch, 409)).toMatchObject({
      required: ['statusCode', 'code', 'message', 'error'],
    });
    expect(document.paths['/api/health']?.get).toMatchObject({
      responses: {
        200: {
          content: {
            'application/json': {
              schema: { required: ['status', 'info', 'error', 'details', 'instanceId'] },
            },
          },
        },
      },
    });
  });

  it('documents bearer authentication for the current user route', () => {
    expect(document.paths['/api/auth/me']?.get).toMatchObject({
      security: [{ bearer: [] }],
    });
  });

  it('documents the GitHub OAuth flow failure statuses', () => {
    const responsesOf = (path: string) =>
      Object.keys(document.paths[path]?.post?.responses ?? {}).sort();

    expect(responsesOf('/api/auth/github/complete')).toEqual(['200', '400', '401', '429', '503']);
    expect(responsesOf('/api/auth/github/link')).toEqual(['200', '400', '429', '503']);
    expect(responsesOf('/api/auth/google/nonce')).toEqual(['200', '429', '503']);
    expect(responsesOf('/api/auth/google')).toEqual(['200', '400', '401', '403', '429', '503']);
    expect(responsesOf('/api/auth/apple/nonce')).toEqual(['200', '429', '503']);
    expect(responsesOf('/api/auth/apple')).toEqual(['200', '400', '401', '403', '429', '503']);
    expect(responsesOf('/api/auth/apple/android/start')).toEqual(['200', '400', '429', '503']);
    // Apple's return URL, not a client route.
    expect(document.paths['/api/auth/apple/android-callback']).toBeUndefined();
    expect(responsesOf('/api/auth/apple/android/complete')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '429',
      '503',
    ]);
    expect(responsesOf('/api/auth/github/native/start')).toEqual(['200', '400', '429', '503']);
    expect(responsesOf('/api/auth/github/native/complete')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '429',
      '502',
      '503',
    ]);
    expect(responsesOf('/api/auth/github/link/complete')).toEqual([
      '200',
      '400',
      '401',
      '409',
      '429',
      '503',
    ]);
    expect(responsesOf('/api/auth/github/native/link/start')).toEqual(['200', '400', '429', '503']);
    expect(responsesOf('/api/auth/github/native/link/complete')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '409',
      '429',
      '502',
      '503',
    ]);
  });

  it('documents the passkey routes (UL-530)', () => {
    const responsesOf = (path: string) =>
      Object.keys(document.paths[path]?.post?.responses ?? {}).sort();

    expect(responsesOf('/api/auth/login/passkey')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '429',
      '503',
    ]);
    expect(responsesOf('/api/auth/login/passkey/options')).toEqual(['200', '429', '503']);
    // Authenticated: a failed check is a 403, so clients do not refresh and resend a spent challenge.
    expect(responsesOf('/api/auth/passkeys')).toEqual(['201', '400', '401', '403', '409', '503']);
    expect(responsesOf('/api/auth/passkeys/registration-options')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '409',
      '429',
      '503',
    ]);
    expect(responsesOf('/api/auth/passkeys/{id}/delete')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
    ]);
    expect(document.paths['/api/auth/passkeys']?.get).toMatchObject({ security: [{ bearer: [] }] });
  });

  it('documents a wrong factor on authenticated two-factor routes as 403, not 401', () => {
    // A 401 makes clients refresh the token and retry, spending two attempts per guess.
    for (const path of [
      '/api/auth/two-factor/confirm',
      '/api/auth/two-factor/disable',
      '/api/auth/two-factor/recovery-codes',
      // UL-484: a wrong password or code of the re-authentication is a 403 for the same reason.
      '/api/auth/reauth',
    ]) {
      const responses = document.paths[path]?.post?.responses as
        Record<string, { content?: Record<string, { schema?: unknown }> }> | undefined;
      expect(Object.keys(responses ?? {}).sort()).toEqual([
        '200',
        '400',
        '401',
        '403',
        '409',
        '429',
      ]);
      expect(responses?.['403']?.content?.['application/json']?.schema).toMatchObject({
        required: ['statusCode', 'code', 'message', 'error'],
      });
    }
  });

  it('carries the 426 of the minimum app version as a shared component (UL-493)', () => {
    const schemas = document.components?.schemas ?? {};
    expect(schemas).toHaveProperty('AppUpdateRequiredResponse');
    expect(schemas).toHaveProperty('MobilePlatform');
    expect(JSON.stringify(schemas.AppUpdateRequiredResponse)).toContain(
      '"$ref":"#/components/schemas/MobilePlatform"',
    );
    // Any route can answer it; no operation lists it, so the web's error types stay as they were.
    expect(text).not.toMatch(/"426"/);
  });

  it('names the token pair of every sign-in and refresh (UL-586)', () => {
    // An anonymous shared schema is named after the operation that sorts first, so one more
    // sign-in route renames the model in the native clients. A new route that returns an access
    // token answers with TokenPair (or NativeTokenPair) and is added here.
    const answers: Record<string, string> = {};
    for (const item of Object.values(document.paths)) {
      for (const operation of Object.values(item)) {
        const responses = operation.responses as Record<
          string,
          { content?: Record<string, { schema?: { $ref?: string } }> }
        >;
        for (const [status, response] of Object.entries(responses)) {
          const schema = response.content?.['application/json']?.schema;
          const name = schema?.$ref?.replace('#/components/schemas/', '');
          const resolved = name ? document.components?.schemas?.[name] : schema;
          if (!JSON.stringify(resolved ?? {}).includes('"accessToken"')) continue;
          answers[`${String(operation.operationId)} ${status}`] = name ?? 'anonymous';
        }
      }
    }
    expect(answers).toEqual({
      'Auth_appleAndroidComplete 200': 'TokenPair',
      'Auth_appleSignIn 200': 'TokenPair',
      'Auth_completeGithubNative 200': 'NativeTokenPair',
      // Not a pair: an access token with its expiry, and no refresh token exists.
      'Auth_exchangeImpersonation 200': 'anonymous',
      'Auth_githubComplete 200': 'TokenPair',
      'Auth_googleSignIn 200': 'TokenPair',
      'Auth_login 200': 'TokenPair',
      'Auth_passkeyLogin 200': 'TokenPair',
      'Auth_refresh 200': 'TokenPair',
      'Auth_twoFactorLogin 200': 'TokenPair',
      'Auth_verifyEmailLink 200': 'TokenPair',
    });
    expect(document.components?.schemas?.TokenPair).toMatchObject({
      required: ['accessToken'],
      properties: { accessToken: { type: 'string' } },
    });
    expect(document.components?.schemas?.NativeTokenPair).toMatchObject({
      required: ['accessToken', 'refreshToken'],
    });
  });

  it('holds only OpenAPI 3.0 schemas with resolvable references', () => {
    expect(text).not.toContain('"$schema"');
    expect(text).not.toContain('"$defs"');
    expect(text).not.toContain('"definitions"');
    expect(text).not.toContain('"const"');
    const refs = [...text.matchAll(/"\$ref": "([^"]+)"/g)].map(([, ref]) => ref ?? '');
    for (const ref of refs) {
      expect(ref).toMatch(/^#\/components\/schemas\//);
      expect(document.components?.schemas).toHaveProperty(ref.split('/').at(-1) ?? '');
    }
  });
});
