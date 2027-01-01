import type { Prisma } from '../../generated/prisma/client.js';
import { AiOwnSlotBusyError } from './ai-errors.js';
import { AI_CHAT_GATE_KEY, type AiSharedLimits } from './provider-gate.js';

/** What the queue and the limits have to know of the own AI provider of a workspace (UL-950). */
export const ownProviderSelect = {
  enabled: true,
  version: true,
  rpmLimit: true,
  dailyTokenBudget: true,
} satisfies Prisma.WorkspaceAiSettingsSelect;

export type OwnProviderFacts = Prisma.WorkspaceAiSettingsGetPayload<{
  select: typeof ownProviderSelect;
}>;

/** The gate the chat requests of a workspace wait at. */
export interface ChatGate {
  key: string;
  /** Those of the own provider; without them the gate takes `ai.shared_limits`. */
  limits?: AiSharedLimits;
  /** The own provider, when the workspace has one that is switched on. */
  own: OwnProviderFacts | null;
}

/** As good as none: the provider's own 429 is the limit then. */
const NO_LIMIT = 1_000_000_000;

/**
 * The gate of a workspace: a closed gate of the shared provider holds nobody back who does not use it,
 * and the 429 of an own provider holds only its workspace. The key names the version of the settings,
 * so a pause never outlives the provider that asked for it.
 *
 * It says where to wait, not where a text goes: that is decided for each call (`AiOwnProviders`).
 */
export function chatGateOf(
  workspaceId: string,
  settings: OwnProviderFacts | null | undefined,
): ChatGate {
  if (!settings?.enabled) return { key: AI_CHAT_GATE_KEY, own: null };
  return {
    key: `chat:ws:${workspaceId}:${settings.version}`,
    limits: { rpm: settings.rpmLimit ?? NO_LIMIT, rpd: NO_LIMIT, backgroundShare: 1 },
    own: settings,
  };
}

/** How long a job sleeps that finds no free slot for an own provider. */
export const OWN_SLOT_WAIT_MS = 3_000;

/** A workspace that has not asked for a slot for this long waits for none any more. */
const SLOT_WAITER_GONE_MS = 4 * OWN_SLOT_WAIT_MS;

/**
 * The jobs of one worker that may ask own providers at the same time: `max`, and one for each
 * workspace. A server that never answers would else fill the worker, and hold up everybody.
 *
 * A free slot goes to the workspace that has waited longest, and one that had its turn waits behind the
 * others. So a workspace waits for no more than one job of each that came before it.
 */
export class OwnProviderSlots {
  private readonly taken = new Set<string>();
  /** When each waiting workspace asked last, the one that has waited longest first. */
  private readonly waiting = new Map<string, number>();

  constructor(private readonly max: number) {}

  take(workspaceId: string): boolean {
    // Its own job is at work: its turn is now.
    if (this.taken.has(workspaceId)) return false;
    const now = Date.now();
    for (const [id, askedAt] of this.waiting) {
      if (now - askedAt > SLOT_WAITER_GONE_MS) this.waiting.delete(id);
    }
    const line = [...this.waiting.keys()];
    const place = line.indexOf(workspaceId);
    const ahead = place === -1 ? line.length : place;
    if (this.taken.size + ahead >= this.max) {
      // Keeps its place in the map when it is there.
      this.waiting.set(workspaceId, now);
      return false;
    }
    this.waiting.delete(workspaceId);
    this.taken.add(workspaceId);
    return true;
  }

  free(workspaceId: string): void {
    this.taken.delete(workspaceId);
  }

  /** The place of one job, which may learn only during its run that it needs one. */
  placeOf(workspaceId: string): OwnProviderPlace {
    return new OwnProviderPlace(this, workspaceId);
  }
}

/** Taken once however often the job asks, and never again after {@link leave}. */
export class OwnProviderPlace {
  private state: 'none' | 'taken' | 'left' = 'none';

  constructor(
    private readonly slots: OwnProviderSlots,
    private readonly workspaceId: string,
  ) {}

  take(): boolean {
    if (this.state === 'none' && this.slots.take(this.workspaceId)) this.state = 'taken';
    return this.state === 'taken';
  }

  /** Before an own provider is asked. Throws {@link AiOwnSlotBusyError}: the job has to wait. */
  require(): void {
    if (!this.take()) throw new AiOwnSlotBusyError();
  }

  /** At the end of the job. What it has left behind may still run, and gets no place any more. */
  leave(): void {
    if (this.state === 'taken') this.slots.free(this.workspaceId);
    this.state = 'left';
  }
}
