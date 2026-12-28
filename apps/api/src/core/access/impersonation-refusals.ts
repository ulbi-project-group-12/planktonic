/**
 * Where a guard outside the auth module journals that it refused an impersonation session
 * (ADR-0007 §7.10). ImpersonationAuditor implements it. A route guard needs this because
 * ImpersonationRequestInterceptor, which journals everything later, does not run when it refuses.
 */
export abstract class ImpersonationRefusals {
  /** One record of the current request, written before the answer; a failure fails the request. */
  abstract refused(request: object, code: string): Promise<void>;
}
