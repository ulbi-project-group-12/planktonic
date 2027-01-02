import { z } from 'zod';

/**
 * Every error code the api sends, with its English fallback text (UL-452). The api speaks English
 * only; a client shows the error in its own language by looking the code up in its `errors`
 * dictionary and falls back to `message` for a code it does not know yet. `{name}` placeholders
 * are filled from the error's `params`.
 *
 * A code is a stable contract: rename one only together with every client dictionary. Add new
 * codes here, never inline at a throw site.
 */
export const ERROR_MESSAGES = {
  // Generic codes, one per HTTP status: the api falls back to these when a throw site names none.
  'request.invalid': 'Bad request',
  'request.conflict': 'Conflict',
  'request.too_many': 'Too many requests',
  // A per-user rate limit (UL-417): the body carries `retryAfterMs`, see `RateLimitedResponse`.
  'request.rate_limited': 'Too many requests, retry later',
  'request.too_large': 'Payload too large',
  'request.failed': 'Request failed',
  'resource.not_found': 'Not found',
  'resource.gone': 'Gone',
  'access.forbidden': 'Forbidden',
  'server.internal': 'Internal server error',
  'service.unavailable': 'Service unavailable',
  'service.maintenance': 'The service is in maintenance; changes are paused',

  // A request that failed its contract: the top-level code of every validation 400.
  'validation.failed': 'Validation failed',
  // Codes of single validation issues (`issues[].code`), mapped from zod issues.
  'validation.required': 'Required',
  'validation.invalid_type': 'Expected {expected}',
  'validation.too_short': 'Must be at least {minimum} characters',
  'validation.too_long': 'Must be at most {maximum} characters',
  'validation.too_small': 'Must be at least {minimum}',
  'validation.too_big': 'Must be at most {maximum}',
  'validation.too_few_items': 'Must have at least {minimum} items',
  'validation.too_many_items': 'Must have at most {maximum} items',
  'validation.invalid_email': 'Invalid email address',
  'validation.invalid_format': 'Invalid format',
  'validation.invalid_value': 'Invalid value',
  'validation.unrecognized_keys': 'Unrecognized keys: {keys}',
  'validation.null_character': 'Must not contain a null character',
  'validation.empty_update': 'At least one field must be provided',
  'validation.invalid': 'Invalid input',

  // Native apps (UL-493): `X-Client` / `X-App-Version` that the api cannot serve.
  'app.update_required': 'Update the app to version {minVersion} or later to continue',
  'app.client_invalid': 'X-Client must be ios or android',
  'app.version_invalid': 'X-App-Version must be a version like 1.4.0',

  // Web push (UL-361).
  'push.not_configured': 'Push notifications are not set up on this server',

  'auth.unauthorized': 'Unauthorized',
  'auth.invalid_credentials': 'Invalid email or password',
  'auth.account_blocked': 'The account is blocked',
  'auth.too_many_login_attempts': 'Too many login attempts',
  'auth.email_taken': 'Email is already in use',
  'auth.registration_closed': 'Registration is closed',
  'auth.registration_invite_required': 'Registration needs a valid invitation',
  'auth.email_domain_not_allowed': 'Registration with this email domain is not allowed',
  'auth.password_too_short': 'Password must be at least {minimum} characters long',
  'auth.password_compromised':
    'This password is too common or has appeared in a data breach. Choose another one.',
  'auth.passwords_mismatch': 'Passwords must match',
  'auth.password_reset_invalid': 'This password reset link is invalid or has expired',
  'auth.password_reset_unavailable': 'Password reset is unavailable',
  'auth.too_many_password_reset_requests': 'Too many password reset letters requested',
  'auth.too_many_password_reset_attempts': 'Too many password reset attempts',
  'auth.email_link_invalid': 'This sign-in link or code is invalid or has expired',
  'auth.too_many_email_link_requests': 'Too many sign-in letters requested',
  'auth.too_many_email_link_attempts': 'Too many sign-in attempts',
  'auth.email_link_unavailable': 'Sign-in by email is unavailable',
  'auth.email_verification_invalid': 'This confirmation link is invalid or has expired',
  'auth.email_verification_used': 'This confirmation link has already been used',
  'auth.too_many_email_verification_requests': 'Too many confirmation letters requested',
  'auth.email_verification_unavailable': 'Email confirmation is unavailable',
  'auth.email_not_verified': 'Confirm your email address to continue',
  'auth.session_not_found': 'Session not found',
  'auth.github_unavailable': 'Sign-in with GitHub is unavailable',
  'auth.github_state_invalid': 'This GitHub sign-in attempt is invalid or has expired',
  'auth.github_upstream': 'GitHub answered with an error',
  'auth.github_no_verified_email': 'The GitHub account has no verified primary email address',
  'auth.github_no_deliverable_email':
    'GitHub did not provide a verified email address that can receive mail',
  'auth.github_cancelled': 'GitHub authorization was cancelled',
  'auth.github_email_unverified': 'Confirm your email address before signing in with GitHub',
  'auth.github_ticket_invalid': 'This GitHub sign-in attempt is invalid or has expired',
  'auth.github_unlinked':
    'This GitHub account was unlinked; sign in another way and link it again in the settings',
  'auth.github_account_taken': 'This GitHub account is already linked to another user',
  'auth.github_email_ambiguous':
    'The GitHub email addresses match more than one account here; sign in another way and link GitHub in the settings',
  'auth.github_unlink_locked_out':
    'Unlinking GitHub would lock you out: set a password first, email sign-in is unavailable',
  'auth.account_not_linked': 'No such linked account',
  'auth.too_many_github_requests': 'Too many GitHub sign-in attempts',
  'auth.external_unavailable': 'This sign-in method is unavailable',
  'auth.external_token_invalid': 'The sign-in token is invalid or has expired',
  'auth.external_no_verified_email': 'The account has no verified email address',
  'auth.external_email_unverified': 'Confirm your email address before signing in this way',
  'auth.external_email_ambiguous':
    'The email address matches more than one account here; sign in another way',
  'auth.external_unlinked':
    'This account was unlinked; sign in another way and link it again in the settings',
  'auth.external_account_taken': 'This account is already linked to another user',
  'auth.too_many_external_requests': 'Too many sign-in attempts',
  'auth.two_factor_required': 'Two-factor authentication required',
  'auth.two_factor_invalid': 'Invalid authentication code',
  'auth.two_factor_challenge_invalid': 'This sign-in attempt is invalid or has expired',
  'auth.two_factor_already_enabled': 'Two-factor authentication is already enabled',
  'auth.two_factor_password_required': 'Set a password before enabling two-factor authentication',
  'auth.two_factor_not_enabled': 'Two-factor authentication is not enabled',
  'auth.two_factor_setup_not_started': 'Two-factor setup has not been started',
  'auth.two_factor_setup_expired': 'Two-factor setup has expired; start it again',
  'auth.too_many_two_factor_attempts': 'Too many authentication code attempts',
  'auth.two_factor_recovery_unavailable': 'Account recovery is not available for this account',
  'auth.two_factor_recovery_completed': 'This recovery has already finished',
  'auth.two_factor_recovery_cancel_invalid': 'This cancellation link is invalid or has expired',
  'auth.too_many_two_factor_recovery_requests': 'Too many recovery requests',
  // Re-authentication of the current session (UL-484).
  'auth.reauth_required': 'Confirm it is you to continue',
  'auth.reauth_invalid': 'Incorrect password or code',
  'auth.reauth_method_unavailable': 'This account confirms it is you another way',
  'auth.reauth_code_unavailable': 'Confirmation codes by email are unavailable',
  'auth.too_many_reauth_attempts': 'Too many confirmation attempts',
  'auth.too_many_reauth_codes': 'Too many confirmation codes requested',
  'auth.passkey_invalid': 'The passkey could not be verified',
  'auth.recent_sign_in_required': 'Sign in again to continue',
  'auth.passkey_not_found': 'Passkey not found',
  'auth.passkey_limit_reached': 'Too many passkeys on this account',
  'auth.passkeys_unavailable': 'Passkeys are unavailable',
  'auth.too_many_passkey_requests': 'Too many passkey attempts',

  'user.time_zone_invalid': 'Expected an IANA time zone like Europe/Berlin',
  // Telegram (UL-354): linking needs the bot, which a server may not run.
  'telegram.unavailable': 'Telegram is unavailable on this server',

  // "Do not disturb" for a period (UL-351).
  'dnd.until_in_past': 'Must be in the future',
  'dnd.until_too_far': 'Must be at most 7 days ahead',
  'dnd.until_not_allowed': 'Only allowed with preset "until"',
  // Working hours (UL-352).
  'work_hours.days_repeated': 'Days must not repeat',
  'work_hours.end_before_start': 'The end must be after the start',
  // Platform admin (ADR-0007).
  'platform.two_factor_required': 'Turn on two-factor authentication to use the platform admin',
  'platform.admin_has_no_workspace_roles':
    'A platform admin account cannot create or join workspaces',
  'platform.admin_mode_required':
    'Confirm with your authentication code to open the platform admin',
  'admin.user_not_found': 'User not found',
  'admin.user_protected': 'A platform admin cannot be banned or signed out',
  'admin.workspace_not_found': 'Workspace not found',
  'admin.workspace_owner_active': 'The owner of the workspace is not blocked',
  'settings.unknown_key': 'Unknown setting',
  'settings.env_only': 'This setting is set only in the environment',
  'settings.locked_by_env': 'This setting is set in the environment and cannot be changed here',
  'settings.reason_required': 'Give a reason for this change',
  'settings.invalid_value': 'Invalid setting value',
  'settings.not_restorable': 'This journal record cannot be restored',
  'settings.not_applied': 'Nothing reads this setting yet, so it cannot be changed',
  'impersonation.read_only': 'Signed in as the user for support: nothing can be changed',
  'impersonation.forbidden': 'Not available while signed in as the user for support',
  'impersonation.target_forbidden':
    'Support cannot sign in as this account (a platform admin, yourself or a deactivated user)',
  'impersonation.already_active': 'You are already signed in as a user; stop that first',
  'impersonation.handoff_invalid': 'This sign-in ticket is unknown, used or expired',
  'impersonation.not_found': 'No such active sign-in as a user',
  'platform.two_factor_locked':
    'Two-factor authentication cannot be turned off while the account is a platform admin',

  'push_device.not_found': 'Push device not found',

  'workspace.not_found': 'Workspace not found',
  'workspace.slug_invalid': 'Expected a workspace slug like my-team',
  'workspace.slug_reserved': 'This slug is reserved',
  'workspace.slug_taken': 'This slug is already taken',
  'workspace.member_not_found': 'Workspace member not found',
  'workspace.member_remove_forbidden': 'Member removal forbidden',
  'workspace.role_change_forbidden': 'Role change forbidden',
  'workspace.member_changed': 'Workspace member changed concurrently',
  'workspace.update_forbidden': 'Workspace update forbidden',
  'workspace.transfer_forbidden': 'Only the owner can transfer the workspace to another member',

  'project.not_found': 'Project not found',
  'project.key_invalid': 'Expected a project key like WEB',
  'project.key_taken': 'This key is already taken',
  'project.create_forbidden': 'Project creation forbidden',
  'project.member_list_forbidden': 'Project member list forbidden',
  'project.member_add_forbidden': 'Adding project members forbidden',
  'project.member_remove_forbidden': 'Removing project members forbidden',
  'project.member_role_change_forbidden': 'Changing project member role forbidden',
  'project.member_not_found': 'Project member not found',
  'project.leave_forbidden': 'Leaving this project is not allowed',
  'project.already_member': 'This user is already a project member',
  'project.update_forbidden': 'Project update forbidden',
  'project.version_conflict': 'The project has been changed by someone else',

  'task.not_found': 'Task not found',
  'task.read_forbidden': 'Task read forbidden',
  'task.write_forbidden': 'Task write forbidden',
  'task.version_conflict': 'The task has been changed by someone else',
  'task.client_request_id_reused': 'clientRequestId was already used to create a task',
  'task.source_message_forbidden': 'Task creation from this message is forbidden',
  'task.checklist_item_not_found': 'Checklist item not found',
  'task.checklist_full': 'The checklist has reached its item limit',
  'task.checklist_client_request_id_reused':
    'clientRequestId was already used to add a checklist item with another text',
  'task.column_not_in_project': 'The column does not belong to the project of the task',
  'task.assignee_not_member': 'The assignee must be a member of the project',
  'task.link_message_forbidden': 'Linking this message to the task is forbidden',
  'task.linked_message_not_found': 'Linked message not found',
  'task.move_neighbor_invalid': 'A move neighbor is not a task of the target column',
  'task.move_neighbors_not_adjacent': 'The move neighbors are not next to each other',
  'task.attachment_invalid': 'The file cannot be attached to the task',
  'task.attachment_not_found': 'The file is not attached to the task',

  'decision.not_found': 'Decision not found',
  'decision.read_forbidden': 'Decision read forbidden',
  'decision.write_forbidden': 'Decision write forbidden',
  'decision.source_message_forbidden': 'A decision cannot be saved from this message',
  'decision.already_superseded': 'The decision has already been replaced',
  'decision.too_many_tasks': 'The decision has too many linked tasks',
  'decision.client_request_id_reused':
    'clientRequestId was already used to save a decision with other content',

  'ticket.key_invalid': 'Expected a ticket key like UL-12',

  'github.manage_forbidden': 'Only project and workspace admins can connect GitHub',
  'github.state_invalid': 'This GitHub connection attempt is invalid or has expired',
  'github.authorization_cancelled': 'GitHub authorization was cancelled',
  'github.installation_requested': 'An organization owner must approve the app on GitHub first',
  'github.installation_missing': 'The app is not installed on any GitHub account you can access',
  'github.installation_suspended': 'The app is suspended on every GitHub account you can access',
  'github.upstream_failed': 'GitHub did not answer as expected',
  'github.repo_not_accessible': 'This repository cannot be connected',
  'github.project_already_connected': 'This project already has a repository',
  'github.repo_already_connected': 'This repository is already connected to another project',
  'github.repo_changed': 'Another repository is connected to this project now',
  'github.not_connected': 'No repository is connected to this project',
  'github.pull_request_url_invalid': 'This is not the address of a GitHub pull request',
  'github.pull_request_other_repo': 'This pull request is not of the repository connected here',
  'github.pull_request_not_found': 'The connected repository has no such pull request',
  'github.notify_channel_invalid': 'Pick an active channel of this project that you can read',

  'standup.manage_forbidden': 'Standup settings change forbidden',
  'standup.version_conflict': 'The standup settings have been changed by someone else',
  'standup.channel_invalid': 'Pick an active public channel of this project',
  'standup.local_time_invalid': 'Expected a time like 09:30',
  'standup.days_duplicate': 'Days must not repeat',
  'standup.run_not_found': 'Standup day not found',
  'standup.answer_forbidden': 'Only project members answer the standup',
  'standup.answer_unavailable': 'This standup day takes no answers',
  'standup.answer_changed': 'The answer changed since the form was loaded',
  'standup.answer_too_long': 'The answers together do not fit into one message',
  'standup.summary_no_answers': 'This standup day has no answers to summarize',
  'standup.summary_unavailable': 'The standup channel is archived: no new summary can be made',

  'channel.not_found': 'Channel not found',
  'channel.dm_self': 'You cannot open a direct message with yourself',
  'channel.name_taken': 'This name is already taken',
  'channel.create_forbidden': 'Channel creation forbidden',
  'channel.invite_forbidden': 'Channel invitation forbidden',
  'channel.invite_recipient_not_found': 'Active project member not found',
  'channel.invite_already_member': 'User already belongs to the channel',
  'channel.member_not_found': 'Channel member not found',
  'channel.member_remove_forbidden': 'Removing this channel member is forbidden',
  'channel.member_role_change_forbidden': 'Changing this channel member role is forbidden',
  'channel.last_admin': 'The last channel admin cannot be demoted',
  'channel.update_forbidden': 'Channel update forbidden',
  'channel.client_request_id_reused':
    'clientRequestId was already used to create a group conversation',

  'message.client_msg_id_reused': 'clientMsgId was already used for another message',
  'message.send_forbidden': 'Message sending forbidden',
  'message.not_found': 'Message not found',
  'notification.not_found': 'Notification not found',
  'message.edit_forbidden': 'Message editing forbidden',
  'message.delete_forbidden': 'Message deletion forbidden',
  'message.version_conflict': 'The message has been edited by someone else',
  'message.attachment_invalid':
    'A file cannot be attached: it is not yours, not uploaded, from another channel or already sent',
  'message.react_forbidden': 'Reacting to messages in this channel is forbidden',
  'message.forward_forbidden': 'Forwarding this message there is forbidden',
  'pin.forbidden': 'Pinning messages in this channel is forbidden',
  'pin.limit_reached': 'A channel holds at most {maximum} pinned messages',

  'scheduled_message.not_found': 'Scheduled message not found',
  'scheduled_message.limit_reached': 'At most {maximum} messages may wait to be sent',
  'scheduled_message.send_at_invalid':
    'The send time must be in the future and at most a year ahead',
  'scheduled_message.sending': 'The scheduled message is being sent right now',
  'scheduled_message.expired': 'The server could not send the message in time',
  'scheduled_message.already_sent':
    'Another version of this message is already in the channel; this text was not sent',
  'file.not_found': 'File not found',
  'file.too_large': 'Files may be at most {maximum} bytes',
  'file.upload_forbidden': 'File upload is forbidden',
  'file.not_uploaded': 'The file has not been uploaded yet',
  'file.size_mismatch': 'The uploaded file does not match its declared size',
  'file.rejected': 'The file was rejected',
  'file.download_forbidden': 'You may not download this file',
  'file.type_not_allowed': 'Files of this type cannot be uploaded',
  'file.type_mismatch': 'The file content does not match its type',
  'file.completing': 'The file is being checked by another request; try again shortly',

  'thread.nested_reply': 'A thread reply cannot have replies of its own',

  'invite.not_found': 'Invite not found',
  'invite.expired': 'Invite has expired',
  'invite.consumed': 'Invite has already been used',
  'invite.revoked': 'Invite has been revoked',
  'invite.create_forbidden': 'Invitation creation forbidden',
  'invite.list_forbidden': 'Invitation list forbidden',
  'invite.revoke_forbidden': 'Invitation revocation forbidden',
  'invite.accept_forbidden': 'Invitation acceptance forbidden',

  'voice.unavailable': 'Voice rooms are unavailable',
  'voice.channel_archived': 'The channel is archived: its voice room is closed',

  // The search was cut off by its time limit (UL-907): a narrower one may finish.
  'search.timeout': 'The search took too long',

  // The AI assistant (UL-383). `ai.queue_timeout`, `ai.generation_failed`, `ai.source_gone` and
  // `ai.provider_*` end a request in ERROR (`AiRequest.error`); the others are answers of the `/ai/requests` routes.
  // `ai.disabled` (the admin's switch `ai.enabled`, UL-868) is both.
  'ai.request_not_found': 'AI request not found',
  'ai.request_already_finished': 'The AI request has already finished',
  // The shared daily quota of the server (body: `AiQuotaExhaustedResponse`), not the per-user
  // limit `request.rate_limited`: clients show the two with different texts.
  'ai.quota_exhausted': 'The daily AI limit is reached',
  // The daily token budgets (body: `AiTokenBudgetExhaustedResponse`, UL-386): the user's own, and the
  // one everybody in the workspace shares.
  'ai.token_budget_exhausted': 'Your AI budget for today is spent',
  'ai.workspace_token_budget_exhausted': 'The AI budget of the workspace for today is spent',
  // The daily number of requests (body: `AiDailyRequestsExhaustedResponse`, UL-1074), whose twice again.
  'ai.daily_requests_exhausted': 'You have reached your AI request limit for today',
  'ai.workspace_daily_requests_exhausted':
    'The workspace has reached its AI request limit for today',
  'ai.disabled': 'The AI assistant is switched off',
  'ai.queue_timeout': 'The AI request waited too long in the queue',
  'ai.generation_failed': 'The AI could not prepare an answer',
  // The first message of the thread the request was about was deleted (UL-935).
  'ai.source_gone': 'The discussion was deleted',
  // The workspace's own provider (UL-537).
  'ai.provider_unauthorized': 'The AI provider rejected the access key',
  'ai.provider_unreachable': 'The AI provider is unreachable',
  'ai.provider_model_not_found': 'The AI provider has no such model',
  'ai.provider_timeout': 'The AI provider did not answer in time',
  'ai.provider_refused': 'The AI provider refused the request',
  // Its settings: answers of `/workspaces/:slug/ai-settings`, the last two on a field of the form.
  'ai.own_provider_unavailable': 'This server does not take an AI provider of a workspace',
  'ai.provider_url_not_allowed': 'Expected a public https address of the AI provider',
  'ai.provider_key_required': 'The stored key cannot be kept: enter the access key again',
} as const satisfies Record<string, string>;

export type ErrorCode = keyof typeof ERROR_MESSAGES;

export const ERROR_CODES = Object.keys(ERROR_MESSAGES) as [ErrorCode, ...ErrorCode[]];

export const ErrorCode = z.enum(ERROR_CODES).meta({
  id: 'ErrorCode',
  description:
    'Stable machine code of an error. Clients translate it; `message` is the English fallback.',
});

/** Values a client substitutes into the translated text (`{minimum}`, `{keys}`, ...). */
export const ErrorParams = z.record(z.string(), z.union([z.string(), z.number()])).meta({
  id: 'ErrorParams',
  description: 'Values for the placeholders of the translated text, e.g. `{ "minimum": 8 }`.',
});

export type ErrorParams = z.infer<typeof ErrorParams>;

/** The English text of `code` with its `{placeholders}` filled from `params`. */
export function errorMessage(code: ErrorCode, params?: ErrorParams): string {
  const template: string = ERROR_MESSAGES[code];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder,
  );
}

/** Whether a string is a known error code (e.g. one carried in a zod refine's `params.code`). */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_MESSAGES, value);
}

/** One failed check of a request: `path` names the field, `code` says what is wrong with it. */
export const ValidationIssue = z.object({
  path: z.string(),
  code: ErrorCode,
  params: ErrorParams.optional(),
  message: z.string(),
});

export type ValidationIssue = z.infer<typeof ValidationIssue>;

/**
 * `400` from the api's global validation pipe (`apps/api/src/app.setup.ts`) when a body, query or
 * param fails its contract: one issue per failed check, `path` dot-joined (`body`, `a.0.b`, `''` for
 * the value itself). Forms map `issues` onto their fields.
 */
export const ValidationErrorResponse = z.object({
  statusCode: z.literal(400),
  code: z.literal('validation.failed'),
  message: z.string(),
  issues: z.array(ValidationIssue),
});

export type ValidationErrorResponse = z.infer<typeof ValidationErrorResponse>;

/**
 * Any other error the api raises (`404` channel not found, `409` key used for another message,
 * ...): Nest's default body plus `code` and, when the text has placeholders, `params`.
 */
export const HttpErrorResponse = z.object({
  statusCode: z.number().int(),
  code: ErrorCode,
  params: ErrorParams.optional(),
  message: z.string(),
  error: z.string(),
});

export type HttpErrorResponse = z.infer<typeof HttpErrorResponse>;

/** A field conflict (`409`): the error plus the issue on the field that clashes. */
export function fieldConflictIssue<const Path extends string>(path: Path, code: ErrorCode) {
  return { path, code, message: errorMessage(code) };
}
