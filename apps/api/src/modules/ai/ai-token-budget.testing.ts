import {
  type AiBudgetDecision,
  type AiBudgetLimits,
  type AiBudgetReservation,
  AiTokenBudget,
} from './ai-token-budget.js';

/**
 * The budget without Redis, for unit tests: it answers `decision` and records what it is told. Its
 * scripts run on a real Redis in test/integration/ai-token-budget.int-spec.ts.
 */
export class AiTokenBudgetStub extends AiTokenBudget {
  decision: AiBudgetDecision | Error = { allowed: true };
  /** false: Redis does not confirm a `keep`. */
  keeps = true;
  readonly reserved: (AiBudgetReservation & AiBudgetLimits)[] = [];
  /** Every `keep` and `settle` in order: `keep <id>`, `settle <id> <tokens>`. */
  readonly calls: string[] = [];

  constructor() {
    super('redis://127.0.0.1:1');
  }

  override reserve(
    reservation: AiBudgetReservation,
    limits: AiBudgetLimits,
  ): Promise<AiBudgetDecision> {
    this.reserved.push({ ...reservation, ...limits });
    return this.decision instanceof Error
      ? Promise.reject(this.decision)
      : Promise.resolve(this.decision);
  }

  override keep(id: string): Promise<boolean> {
    this.calls.push(`keep ${id}`);
    return Promise.resolve(this.keeps);
  }

  override settle(id: string, spent: number): Promise<void> {
    this.calls.push(`settle ${id} ${String(spent)}`);
    return Promise.resolve();
  }
}
