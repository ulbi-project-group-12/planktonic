import { hostname, userInfo } from 'node:os';
import type { AuditActor } from '../core/audit/audit.service.js';

/**
 * Who ran the CLI, for the audit record (ADR-0007 §3): the host name and the OS user. In the api
 * container the host is the container's id-like name and the user is `node`; on a developer
 * machine they are the machine and the login. userInfo throws for a uid with no passwd entry
 * (`docker compose exec -u 4242 …`): the numeric uid is recorded then.
 */
export function cliActor(): Extract<AuditActor, { kind: 'cli' }> {
  let osUser: string;
  try {
    osUser = userInfo().username;
  } catch {
    osUser = `uid:${String(process.getuid?.() ?? 'unknown')}`;
  }
  return { kind: 'cli', host: hostname() || 'unknown', osUser: osUser || 'unknown' };
}
