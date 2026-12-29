'use client';

import { createContext, use, type ReactNode } from 'react';

/** Draws the mark of one source; its number is one of those the caller listed. */
type RenderCitation = (n: number) => ReactNode;

const CitationsContext = createContext<RenderCitation | null>(null);

function CitationsProvider({ render, children }: { render: RenderCitation; children: ReactNode }) {
  return <CitationsContext value={render}>{children}</CitationsContext>;
}

/**
 * A mark in a rendered text. The drawing comes through a context and not through the components
 * map: a new function there would be a new component, and a link would be replaced under a press.
 */
function Citation({ n, children }: { n: number; children: ReactNode }) {
  const render = use(CitationsContext);
  return render ? render(n) : children;
}

export { Citation, CitationsProvider, type RenderCitation };
