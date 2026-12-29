import { AsyncLocalStorage } from 'node:async_hooks';

/** An impersonation session behind the current request (UL-550, ADR-0007 §7). */
export interface ImpersonationActor {
  /** The `impersonations` row. */
  id: string;
  /** The platform admin who signed in as the user. */
  adminUserId: string;
  /** The admin's own session the sign-in hangs on. */
  parentSessionId: string;
  /**
   * When the session ends at the latest: its own end, or the end of the admin's session or Admin
   * Mode if that comes first. Nothing handed out may outlive it (UL-894); without it no link is.
   */
  endsAt?: Date;
}

interface ActorStore {
  impersonation: ImpersonationActor | null;
}

const storage = new AsyncLocalStorage<ActorStore>();

/**
 * Who really acts in the current request, for the access checks (ADR-0007 §7.4): an impersonation
 * session reads only `PUBLIC` channels, and every reading rule (`readableBy`, `canReadChannelFacts`)
 * learns that here instead of through every service signature.
 *
 * `ActorContextMiddleware` opens one store per HTTP request; `AuthGuard` fills it. Outside a
 * request (jobs, CLI, tests that call services directly) there is no store and nobody is
 * impersonating.
 */
export const ActorContext = {
  /** Runs `work` with a fresh store: the middleware, and code that needs its own scope. */
  run<T>(work: () => T, impersonation: ImpersonationActor | null = null): T {
    return storage.run({ impersonation }, work);
  },

  /**
   * Marks the current request as an impersonation. Throws without a store: an impersonation
   * session must never be served where the reading rules cannot see it (fail closed).
   */
  setImpersonation(impersonation: ImpersonationActor): void {
    const store = storage.getStore();
    if (!store) throw new Error('ActorContext: no request scope for an impersonation session');
    store.impersonation = impersonation;
  },

  impersonation(): ImpersonationActor | null {
    return storage.getStore()?.impersonation ?? null;
  },

  isImpersonating(): boolean {
    return storage.getStore()?.impersonation != null;
  },
};
