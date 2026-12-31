import { z } from 'zod';
import { HttpErrorResponse, ValidationIssue } from './errors.js';
import { ChannelUnreadSchema } from './read-state.js';
import { WorkspaceSlugParamsSchema } from './workspace.js';
import { BlockedMemberMarkSchema } from './workspace-member.js';

/** Channel address in URLs: its uuid (the name can change, the id cannot). */
export const ChannelId = z.uuid().brand<'ChannelId'>();

export type ChannelId = z.infer<typeof ChannelId>;

export const ChannelType = z.enum(['PUBLIC', 'PRIVATE', 'DM', 'GROUP']);

export type ChannelType = z.infer<typeof ChannelType>;

export const CHANNEL_NAME_MAX_LENGTH = 80;
export const CHANNEL_DESCRIPTION_MAX_LENGTH = 1_000;

const NUL = '\u0000';

/** Shared channel name rules: trimmed, non-empty, limited length, no NUL (UL-178, UL-180). */
export const ChannelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(CHANNEL_NAME_MAX_LENGTH)
  .refine((name) => !name.includes(NUL), {
    error: 'Name must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/** Shared channel description rules: trimmed, limited length, no NUL (UL-178, UL-180). */
export const ChannelDescriptionSchema = z
  .string()
  .trim()
  .max(CHANNEL_DESCRIPTION_MAX_LENGTH)
  .refine((description) => !description.includes(NUL), {
    error: 'Description must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * Body of `POST` a channel of a project: `PUBLIC` (the default) or `PRIVATE` (UL-179). `DM` and
 * `GROUP` are not project channels and are never created here.
 */
export const CreateChannelRequestSchema = z.object({
  type: z.enum(['PUBLIC', 'PRIVATE']).default('PUBLIC'),
  name: ChannelNameSchema,
  description: ChannelDescriptionSchema.default(''),
});

export type CreateChannelRequest = z.infer<typeof CreateChannelRequestSchema>;

export const ChannelResponseSchema = z.object({
  id: z.uuidv7(),
  name: z.string(),
  description: z.string(),
  type: ChannelType,
  archivedAt: z.iso.datetime().nullable(),
});

export type ChannelResponse = z.infer<typeof ChannelResponseSchema>;

/**
 * The other participant of a direct message (UL-181), as each participant sees it. `active` is
 * false once that person is deactivated or no longer in the workspace: the conversation stays
 * readable, but nobody can post in it until they are back.
 */
export const DirectMessagePeerSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
  active: z.boolean(),
});

export type DirectMessagePeer = z.infer<typeof DirectMessagePeerSchema>;

/**
 * `POST /api/workspaces/:slug/direct-messages`: open the caller's DM with another active member of
 * the workspace, creating it on first use. One DM per pair of people per workspace (ADR-0003
 * `dm_key`), so both participants, even opening it at the same moment, get the same channel.
 */
export const OpenDirectMessageRequestSchema = z.object({ userId: z.uuid() });

export type OpenDirectMessageRequest = z.infer<typeof OpenDirectMessageRequestSchema>;

export const OpenDirectMessageResponseSchema = z.object({ channelId: z.uuidv7() });

export type OpenDirectMessageResponse = z.infer<typeof OpenDirectMessageResponseSchema>;

/**
 * Most people a creator can add to a group besides themselves, so a group has at most 50 members.
 * Bounds the participant lock query and the `channel_members` rows one request can create.
 */
export const GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS = 49;

/**
 * `clientRequestId` makes the call idempotent (UL-1038): a repeat with the same id and people returns
 * the group made by the first call, and the same id with other people is refused
 * (`GroupConversationKeyUsedResponseSchema`). Without it, or with `null`, which generated clients may
 * send for an unset field, every call makes a new group: two groups of the same people are fine.
 */
export const CreateGroupConversationRequestSchema = z.object({
  userIds: z
    .array(z.uuid())
    .min(2)
    .max(GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'Select distinct participants',
    }),
  clientRequestId: z.uuid().nullish(),
});

export type CreateGroupConversationRequest = z.infer<typeof CreateGroupConversationRequestSchema>;

export const CreateGroupConversationResponseSchema = OpenDirectMessageResponseSchema;

export type CreateGroupConversationResponse = z.infer<typeof CreateGroupConversationResponseSchema>;

/**
 * The key of the request has already made a group, and not one this request can open: it was made of
 * other people, or its author has left it since. `channelId` is that group while the author can read
 * it, so that a client can say which one exists.
 */
export const GroupConversationKeyUsedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('channel.client_request_id_reused'),
  channelId: z.uuidv7().nullable(),
});

export type GroupConversationKeyUsedResponse = z.infer<
  typeof GroupConversationKeyUsedResponseSchema
>;

/** `GET /api/workspaces/:slug/direct-messages`: the caller's DMs in the workspace, newest first. */
export const ListDirectMessagesResponseSchema = z.array(
  OpenDirectMessageResponseSchema.extend({
    peer: DirectMessagePeerSchema,
    ...ChannelUnreadSchema.shape,
  }),
);

export type ListDirectMessagesResponse = z.infer<typeof ListDirectMessagesResponseSchema>;

/** The caller's groups, newest first, with the other participants in each group. */
export const ListGroupConversationsResponseSchema = z.array(
  CreateGroupConversationResponseSchema.extend({
    participants: z.array(DirectMessagePeerSchema),
    ...ChannelUnreadSchema.shape,
  }),
);

export type ListGroupConversationsResponse = z.infer<typeof ListGroupConversationsResponseSchema>;

export const ChannelDetailsResponseSchema = ChannelResponseSchema.extend({
  canManageChannel: z.boolean(),
  /**
   * The key of the project this channel belongs to (UL-283), `null` for `DM` and `GROUP`, which
   * live in the workspace outside any project. Lets the client prefill the project when a
   * channel discussion turns into a task.
   */
  projectKey: z.string().nullable(),
  directMessagePeer: DirectMessagePeerSchema.optional(),
  /** For a `GROUP` (UL-182): the participants other than the caller, as the group list names them. */
  groupParticipants: z.array(DirectMessagePeerSchema).optional(),
});

export type ChannelDetailsResponse = z.infer<typeof ChannelDetailsResponseSchema>;

/** A project channel in the sidebar list: the channel and the caller's unread state (UL-229). */
export const ChannelListItemSchema = ChannelResponseSchema.extend(ChannelUnreadSchema.shape);

export type ChannelListItem = z.infer<typeof ChannelListItemSchema>;

export const ListChannelsResponseSchema = z.array(ChannelListItemSchema);

export type ListChannelsResponse = z.infer<typeof ListChannelsResponseSchema>;

/**
 * Body of `PATCH /workspaces/:slug/channels/:channelId` (UL-180). All fields are optional, but at
 * least one must be present. `archived` accepts only `true`: unarchiving is a separate product
 * decision (ADR-0002 §5).
 */
export const UpdateChannelRequestSchema = z
  .strictObject({
    name: ChannelNameSchema.optional(),
    description: ChannelDescriptionSchema.optional(),
    archived: z.literal(true).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequestSchema>;

/**
 * Path params of `GET /workspaces/:slug/channels/:channelId`. The slug scopes the lookup, so an id
 * minted under one workspace answers 404 under another.
 */
export const ChannelIdParamsSchema = WorkspaceSlugParamsSchema.extend({ channelId: z.uuid() });

export type ChannelIdParams = z.infer<typeof ChannelIdParamsSchema>;

const ChannelMemberRoleSchema = z.enum(['ADMIN', 'MEMBER']);

export const ChannelMembersResponseSchema = z.object({
  canInvite: z.boolean(),
  inviteCandidates: z.array(z.object({ userId: z.uuid(), name: z.string() })),
  members: z.array(
    z.object({
      userId: z.uuid(),
      name: z.string(),
      role: ChannelMemberRoleSchema,
      canRemove: z.boolean(),
      blocked: BlockedMemberMarkSchema,
    }),
  ),
});

export type ChannelMembersResponse = z.infer<typeof ChannelMembersResponseSchema>;

export const ChannelMemberParamsSchema = ChannelIdParamsSchema.extend({ userId: z.uuid() });

export type ChannelMemberParams = z.infer<typeof ChannelMemberParamsSchema>;

export const UpdateChannelMemberRoleRequestSchema = z.object({
  role: ChannelMemberRoleSchema,
});

export type UpdateChannelMemberRoleRequest = z.infer<typeof UpdateChannelMemberRoleRequestSchema>;

export const ChannelInviteParamsSchema = ChannelIdParamsSchema.extend({ inviteId: z.uuid() });

export type ChannelInviteParams = z.infer<typeof ChannelInviteParamsSchema>;

export const CreateChannelInviteRequestSchema = z.object({
  recipientId: z.uuid(),
});

export type CreateChannelInviteRequest = z.infer<typeof CreateChannelInviteRequestSchema>;

export const ChannelInviteResponseSchema = z.object({
  id: z.uuidv7(),
  recipientId: z.uuid(),
  expiresAt: z.iso.datetime(),
});

export type ChannelInviteResponse = z.infer<typeof ChannelInviteResponseSchema>;

/** A pending (unaccepted, unexpired) invitation, as channel admins see it (UL-462). */
export const ChannelPendingInviteSchema = ChannelInviteResponseSchema.extend({
  recipientName: z.string(),
});

export type ChannelPendingInvite = z.infer<typeof ChannelPendingInviteSchema>;

export const ListChannelInvitesResponseSchema = z.array(ChannelPendingInviteSchema);

export type ListChannelInvitesResponse = z.infer<typeof ListChannelInvitesResponseSchema>;

export const ChannelNameConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('channel.name_taken'),
  issues: z.array(ValidationIssue.extend({ path: z.literal('name') })).min(1),
});

export type ChannelNameConflictResponse = z.infer<typeof ChannelNameConflictResponseSchema>;
