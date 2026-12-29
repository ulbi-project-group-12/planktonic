import type { SearchLimits } from '../../core/prisma/search-limits.js';

/** The search did not finish in its time. Never answered as "nothing found". */
export class SearchTimeoutError extends Error {
  override readonly name = 'SearchTimeoutError';
}

/** Other searches held every connection of the search pool. */
export class SearchBusyError extends Error {
  override readonly name = 'SearchBusyError';
}

/**
 * The time one search may still spend on the search pool, shared by its queries there (UL-907). The
 * lookups on the pool of the app (workspace, access, names of mentions) are not limited by it.
 */
export class SearchBudget {
  private readonly endsAt: number;

  constructor(private readonly limits: Pick<SearchLimits, 'budgetMs' | 'minStepMs'>) {
    this.endsAt = performance.now() + limits.budgetMs;
  }

  /** Whole milliseconds for the next query; throws when too few are left to start one. */
  next(): number {
    const left = Math.floor(this.endsAt - performance.now());
    if (left < this.limits.minStepMs) throw new SearchTimeoutError('The search ran out of time');
    return left;
  }

  /** Throws when the time is up: an answer that came too late is a time-out too. */
  check(): void {
    if (performance.now() >= this.endsAt) throw new SearchTimeoutError('The search ended too late');
  }
}
