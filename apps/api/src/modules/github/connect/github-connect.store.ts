import { GithubRepositoryCandidateSchema } from '@app/contracts';
import { z } from 'zod';

/** What a started flow needs until GitHub sends the browser back; keyed by the random `state`. */
const ConnectStateSchema = z.object({
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  /** For the return address, taken from the route the admin was checked on. */
  slug: z.string().min(1),
  key: z.string().min(1),
  /** The secret of the cookie in the browser that started the flow. */
  nonce: z.string().min(1),
  /** PKCE. */
  verifier: z.string().min(1),
  /** The person has been sent to the App's installation page: do not send them there again. */
  installTried: z.boolean(),
});

export type ConnectState = z.infer<typeof ConnectStateSchema>;

/** A returned flow, waiting for the signed-in person to finish it; the code stays here. */
const ConnectTicketSchema = ConnectStateSchema.extend({ code: z.string().min(1) });

export type ConnectTicket = z.infer<typeof ConnectTicketSchema>;

/** The repositories one admin may connect to one project. */
const ConnectChoiceSchema = z.object({
  candidates: z.array(GithubRepositoryCandidateSchema),
  truncated: z.boolean(),
});

export type ConnectChoice = z.infer<typeof ConnectChoiceSchema>;

export const STATE_TTL_MS = 10 * 60_000;
/** Shorter than the ten minutes GitHub keeps a code: the web spends the ticket at once. */
export const TICKET_TTL_MS = 2 * 60_000;
export const CHOICE_TTL_MS = 15 * 60_000;

/** The Redis commands the store needs, narrow enough for a test to fake. */
export interface ConnectRedis {
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  getDel(key: string): Promise<string | null>;
}

const stateKey = (state: string) => `gh:connect:state:${state}`;
const ticketKey = (ticket: string) => `gh:connect:ticket:${ticket}`;
const choiceKey = (projectId: string, userId: string) => `gh:connect:choice:${projectId}:${userId}`;

/**
 * The connect flow in Redis, so both api replicas see it. States and tickets are read and deleted
 * in one command (`GETDEL`): of two requests with the same one, only one gets it.
 */
export class GithubConnectStore {
  constructor(private readonly redis: ConnectRedis) {}

  saveState(state: string, data: ConnectState): Promise<unknown> {
    return this.redis.set(stateKey(state), JSON.stringify(data), { PX: STATE_TTL_MS });
  }

  /**
   * Spends the state only for the browser that holds its nonce: a state seen by somebody else
   * cannot end the person's attempt. The record never changes, so the nonce read first is the
   * nonce of what `GETDEL` then hands to a single caller.
   */
  async takeState(state: string, nonce: string): Promise<ConnectState | null> {
    const found = parsed(await this.redis.get(stateKey(state)), ConnectStateSchema);
    if (found?.nonce !== nonce) return null;
    return parsed(await this.redis.getDel(stateKey(state)), ConnectStateSchema);
  }

  saveTicket(ticket: string, data: ConnectTicket): Promise<unknown> {
    return this.redis.set(ticketKey(ticket), JSON.stringify(data), { PX: TICKET_TTL_MS });
  }

  async takeTicket(ticket: string): Promise<ConnectTicket | null> {
    return parsed(await this.redis.getDel(ticketKey(ticket)), ConnectTicketSchema);
  }

  saveChoice(projectId: string, userId: string, data: ConnectChoice): Promise<unknown> {
    const key = choiceKey(projectId, userId);
    return this.redis.set(key, JSON.stringify(data), { PX: CHOICE_TTL_MS });
  }

  async readChoice(projectId: string, userId: string): Promise<ConnectChoice | null> {
    return parsed(await this.redis.get(choiceKey(projectId, userId)), ConnectChoiceSchema);
  }
}

/** An entry of another shape (an older deploy) counts as absent: the person starts again. */
function parsed<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  return raw === null ? null : (schema.safeParse(JSON.parse(raw)).data ?? null);
}
