import { z } from 'zod';
import { HttpErrorResponse, ValidationIssue } from './errors.js';
import { WorkspaceSlugParamsSchema } from './workspace.js';

/** Channel address in URLs: its uuid (the name can change, the id cannot). */
export const ChannelId = z.uuid().brand<'ChannelId'>();

export type ChannelId = z.infer<typeof ChannelId>;

export const ChannelType = z.enum(['PUBLIC', 'PRIVATE', 'DM', 'GROUP']);

export type ChannelType = z.infer<typeof ChannelType>;

export const CHANNEL_NAME_MAX_LENGTH = 80;
export const CHANNEL_DESCRIPTION_MAX_LENGTH = 1_000;

/** Body of the project channel creation request. */
export const CreateChannelRequestSchema = z.object({
  type: z.enum(['PUBLIC', 'PRIVATE']).default('PUBLIC'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(CHANNEL_NAME_MAX_LENGTH)
    .refine((name) => !name.includes('\u0000'), {
      error: 'Name must not contain a null character',
      params: { code: 'validation.null_character' },
    }),
  description: z
    .string()
    .trim()
    .max(CHANNEL_DESCRIPTION_MAX_LENGTH)
    .refine((description) => !description.includes('\u0000'), {
      error: 'Description must not contain a null character',
      params: { code: 'validation.null_character' },
    })
    .default(''),
});

export type CreateChannelRequest = z.infer<typeof CreateChannelRequestSchema>;

export const ChannelResponseSchema = z.object({
  id: z.uuidv7(),
  name: z.string(),
  description: z.string(),
  type: ChannelType,
});

export type ChannelResponse = z.infer<typeof ChannelResponseSchema>;

export const ListChannelsResponseSchema = z.array(ChannelResponseSchema);

export type ListChannelsResponse = z.infer<typeof ListChannelsResponseSchema>;

/**
 * Path params of `GET /workspaces/:slug/channels/:channelId`. The slug scopes the lookup, so an id
 * minted under one workspace answers 404 under another.
 */
export const ChannelIdParamsSchema = WorkspaceSlugParamsSchema.extend({ channelId: z.uuid() });

export type ChannelIdParams = z.infer<typeof ChannelIdParamsSchema>;

export const ChannelMembersResponseSchema = z.object({
  canInvite: z.boolean(),
  inviteCandidates: z.array(z.object({ userId: z.uuid(), name: z.string() })),
  members: z.array(
    z.object({
      userId: z.uuid(),
      name: z.string(),
      role: z.enum(['ADMIN', 'MEMBER']),
      canRemove: z.boolean(),
    }),
  ),
});

export type ChannelMembersResponse = z.infer<typeof ChannelMembersResponseSchema>;

export const ChannelMemberParamsSchema = ChannelIdParamsSchema.extend({ userId: z.uuid() });

export type ChannelMemberParams = z.infer<typeof ChannelMemberParamsSchema>;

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

export const ChannelNameConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('channel.name_taken'),
  issues: z.array(ValidationIssue.extend({ path: z.literal('name') })).min(1),
});

export type ChannelNameConflictResponse = z.infer<typeof ChannelNameConflictResponseSchema>;
