export interface SearchLimits {
  /** The time of all queries of one search on the search pool together. */
  budgetMs: number;
  /** With less than this left the next query of the search does not start. */
  minStepMs: number;
  /** Connections of one process that serve searches, apart from the pool of everything else. */
  poolSize: number;
  /** How long a search waits for one of them. */
  poolWaitMs: number;
}

/** What a message search may take from the database (UL-907). */
export const SEARCH_LIMITS: SearchLimits = {
  budgetMs: 3000,
  minStepMs: 500,
  poolSize: 3,
  poolWaitMs: 1000,
};

/** DI token of the limits, so a test can reach them quickly. */
export const SEARCH_LIMITS_TOKEN = Symbol('SEARCH_LIMITS');
