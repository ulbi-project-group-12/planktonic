import type { AiModelRest } from './ai-model-rest.js';

/** For tests that are not about overloaded models: none of them rests. */
export const noModelRests = { leftMs: () => Promise.resolve(0) } as unknown as AiModelRest;
