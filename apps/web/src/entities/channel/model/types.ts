/**
 * Aliases of the real UL-178 shapes so entity consumers keep one import point.
 * `ChannelSummary` is the api's ChannelResponse; `CreateChannelRequest` is the generated
 * request body (the contract's parsed type marks `description` required through .default).
 */
export type { ChannelResponse as ChannelSummary } from '@app/contracts';
export type { ChannelCreateBody as CreateChannelRequest } from '@/shared/api';
