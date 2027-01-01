import { createStore } from 'zustand';

/**
 * The task keys typed on the decisions page, by decision, and whose field has the focus. Kept above
 * the log: that leaves the screen while nothing confirms it (UL-1115), and the text must not.
 */
export const createTypedKeys = () =>
  createStore<{ texts: Record<string, string>; focused: string | null }>()(() => ({
    texts: {},
    focused: null,
  }));

export type TypedKeys = ReturnType<typeof createTypedKeys>;
