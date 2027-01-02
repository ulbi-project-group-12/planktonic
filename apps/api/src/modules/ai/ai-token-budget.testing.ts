import {
  type AiBudgetDecision,
  type AiBudgetLimits,
  type AiBudgetReservation,
  type AiRequestLimits,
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
  /** The answer to a `move`. */
  moveDecision: AiBudgetDecision | Error = { allowed: true };
  readonly moved: (AiBudgetReservation & AiBudgetLimits & { spent: number })[] = [];
  readonly reserved: (AiBudgetReservation & AiBudgetLimits)[] = [];
  /** The limits of the number of requests, one entry a `reserve`. */
  readonly requestLimits: AiRequestLimits[] = [];
  /** Every other call in order: `keep <id>`, `settle <id> <tokens>`, `release <id>`. */
  readonly calls: string[] = [];

  constructor() {
    super('redis://127.0.0.1:1');
  }

  override reserve(
    reservation: AiBudgetReservation,
    limits: AiBudgetLimits,
    requests: AiRequestLimits,
  ): Promise<AiBudgetDecision> {
    this.reserved.push({ ...reservation, ...limits });
    this.requestLimits.push(requests);
    return this.decision instanceof Error
      ? Promise.reject(this.decision)
      : Promise.resolve(this.decision);
  }

  override move(
    reservation: AiBudgetReservation,
    limits: AiBudgetLimits,
    requests: AiRequestLimits,
    spent: number,
  ): Promise<AiBudgetDecision> {
    this.moved.push({ ...reservation, ...limits, spent });
    this.requestLimits.push(requests);
    return this.moveDecision instanceof Error
      ? Promise.reject(this.moveDecision)
      : Promise.resolve(this.moveDecision);
  }

  override keep(id: string): Promise<boolean> {
    this.calls.push(`keep ${id}`);
    return Promise.resolve(this.keeps);
  }

  override settle(id: string, spent: number): Promise<void> {
    this.calls.push(`settle ${id} ${String(spent)}`);
    return Promise.resolve();
  }

  override release(id: string): Promise<void> {
    this.calls.push(`release ${id}`);
    return Promise.resolve();
  }
}
