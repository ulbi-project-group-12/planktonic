import { Injectable } from '@nestjs/common';
import {
  type WorkHours,
  type WorkHoursRequest,
  type WorkHoursResponse,
  WorkHoursSchema,
} from '@app/contracts';
import { WorkHoursRepository } from './work-hours.repository.js';

/** Working hours of the current user (UL-352). */
@Injectable()
export class WorkHoursService {
  constructor(private readonly repository: WorkHoursRepository) {}

  async get(userId: string): Promise<WorkHoursResponse> {
    return { workHours: toWorkHours(await this.repository.get(userId)) };
  }

  async set(userId: string, body: WorkHoursRequest): Promise<WorkHoursResponse> {
    const workHours = body.workHours ? normalize(body.workHours) : null;
    await this.repository.set(userId, workHours);
    return { workHours };
  }
}

/** Days sorted, so the stored value and the answer do not depend on the order of the clicks. */
function normalize(workHours: WorkHours): WorkHours {
  return { ...workHours, days: [...workHours.days].sort((a, b) => a - b) };
}

/**
 * The stored JSON as the contract's type. A value the contract no longer accepts reads as "not
 * set" (always allowed) rather than failing every delivery of the user.
 */
export function toWorkHours(stored: unknown): WorkHours | null {
  if (stored === null || stored === undefined) return null;
  const parsed = WorkHoursSchema.safeParse(stored);
  return parsed.success ? normalize(parsed.data) : null;
}
