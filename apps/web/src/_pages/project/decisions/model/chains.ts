import type { DecisionResponse } from '@app/contracts';

export interface ReplacedDecision {
  decision: DecisionResponse;
  /** The next link of the chain; its `supersedeReason` says why `decision` was replaced. */
  replacedBy: DecisionResponse;
}

export interface DecisionChain {
  /** The first decision of the chain: it stays the same when the chain grows. */
  rootId: string;
  current: DecisionResponse;
  /** What `current` replaced, newest first. */
  predecessors: ReplacedDecision[];
}

/**
 * Groups the project's decisions into chains of replacements (UL-379), in the order of the current
 * ones. A decision counts as replaced only when its replacement is in the list: if that one is
 * missing, the old decision stays on top rather than disappears. No decision is shown twice or
 * lost, even if the links are broken or run in a circle.
 */
export function buildDecisionChains(decisions: readonly DecisionResponse[]): DecisionChain[] {
  const byId = new Map(decisions.map((decision) => [decision.id, decision]));
  const replacedIds = new Set(decisions.map((decision) => decision.supersedes?.id));
  const seen = new Set<string>();
  const chains: DecisionChain[] = [];

  const heads = decisions.filter((decision) => !replacedIds.has(decision.id));
  // After the heads only the members of a circle are left unseen.
  for (const current of [...heads, ...decisions]) {
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    const predecessors: ReplacedDecision[] = [];
    let newest = current;
    for (;;) {
      const older = newest.supersedes ? byId.get(newest.supersedes.id) : undefined;
      if (!older || seen.has(older.id)) break;
      seen.add(older.id);
      predecessors.push({ decision: older, replacedBy: newest });
      newest = older;
    }
    chains.push({ rootId: newest.id, current, predecessors });
  }
  return chains;
}
