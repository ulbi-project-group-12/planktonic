import { Injectable } from '@nestjs/common';
import type { DndStatusResponse, SetDndRequest } from '@app/contracts';
import { DndRepository } from './dnd.repository.js';
import { activeDndUntil, presetEndsAt } from './quiet-time.js';

/** "Do not disturb" for a period (UL-351): read, switch on until a moment, switch off. */
@Injectable()
export class DndService {
  constructor(private readonly repository: DndRepository) {}

  async get(userId: string, now: Date = new Date()): Promise<DndStatusResponse> {
    const dndUntil = await this.repository.getUntil(userId);
    return toStatus(dndUntil, now);
  }

  /**
   * Switches it on until the moment the request names. `tz` is the user's zone, for "until
   * morning". A new period replaces the current one, shorter or longer.
   */
  async set(
    userId: string,
    tz: string,
    body: SetDndRequest,
    now: Date = new Date(),
  ): Promise<DndStatusResponse> {
    // The contract has already checked that `until` is present, in the future and within reach.
    const until =
      body.preset === 'until' ? new Date(body.until ?? '') : presetEndsAt(body.preset, tz, now);
    await this.repository.setUntil(userId, until);
    return toStatus(until, now);
  }

  async clear(userId: string): Promise<DndStatusResponse> {
    await this.repository.setUntil(userId, null);
    return { until: null };
  }
}

function toStatus(dndUntil: Date | null, now: Date): DndStatusResponse {
  return { until: activeDndUntil({ dndUntil }, now)?.toISOString() ?? null };
}
