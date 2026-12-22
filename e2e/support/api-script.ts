import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const API_SCRIPT_TIMEOUT_MS = 120_000;

/**
 * Runs a TypeScript file of `apps/api` (`prisma/<name>.ts`) against the e2e database and Redis,
 * for a step that the worker does on a schedule and a test cannot wait for.
 */
export function runApiScript(script: string, ...scriptArgs: string[]): void {
  const options = {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: process.env,
    stdio: 'inherit',
    timeout: API_SCRIPT_TIMEOUT_MS,
  } as const;
  const args = ['--filter', '@app/api', 'exec', 'tsx', script, ...scriptArgs];
  const pnpmExec = process.env.npm_execpath ?? '';
  if (/(?:^|[\\/])pnpm(?:\.exe|\.c?js)?$/iu.test(pnpmExec) && /\.c?js$/iu.test(pnpmExec)) {
    execFileSync(process.execPath, [pnpmExec, ...args], options);
    return;
  }
  execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, options);
}
