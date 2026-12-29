// Child-process helpers shared by the e2e runners (scripts/e2e.mjs, scripts/e2e-multi.mjs).
// Each helper inherits stdio and exits this process with code 1 when the child fails, so a runner
// reads as a plain list of steps.
import { execFileSync, execSync } from 'node:child_process';

/**
 * Quotes one argument for cmd.exe: inside double quotes `|`, `&`, `<`, `>` and spaces are literal,
 * and a double quote is written twice.
 * @param {string} arg
 */
export function cmdQuote(arg) {
  return /^[\w@./:=+-]+$/u.test(arg) ? arg : `"${arg.replaceAll('"', '""')}"`;
}

/**
 * How the stand serves the web app (UL-932): `next dev` (hot reload, the local default) or the
 * built standalone server, which CI asks for with `E2E_WEB=build`. A typo must not fall back to
 * `next dev` in silence.
 * @param {string} value
 * @returns {'dev' | 'build'}
 */
export function webMode(value) {
  if (value === 'dev' || value === 'build') return value;
  throw new Error(`E2E_WEB must be "dev" or "build", not "${value}"`);
}

/**
 * What `next build` gets on top of the stand's env: a production build whose rewrites lead to the
 * stand's api on `API_PORT`, and no upload of source maps from a developer's shell.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function webBuildEnv(env) {
  return { ...env, NODE_ENV: 'production', E2E_API_PROXY: 'true', SENTRY_AUTH_TOKEN: '' };
}

/**
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} context
 */
export function runners({ cwd, env }) {
  const options = { cwd, env, stdio: /** @type {const} */ ('inherit') };

  /**
   * Runs a command with an argument array and no shell.
   * @param {string} command
   * @param {string[]} args
   */
  function run(command, args) {
    try {
      execFileSync(command, args, options);
    } catch {
      process.exit(1);
    }
  }

  /**
   * Runs pnpm from `cwd` with an argument array and no shell where possible, so Playwright
   * arguments such as `--grep "TOTP|backup"` keep their boundaries. Started as `pnpm e2e`,
   * `npm_execpath` names the running pnpm: a JS CLI runs under this Node, a native binary
   * (`pnpm.exe` too) directly. Only a Windows `.cmd` shim needs a shell; there each argument is
   * quoted for cmd.exe.
   * @param {string[]} args
   */
  function pnpm(args) {
    const current = process.env.npm_execpath ?? '';
    const isPnpm = /(?:^|[\\/])pnpm(?:\.exe|\.c?js)?$/iu.test(current);
    try {
      if (isPnpm && /\.c?js$/iu.test(current)) {
        execFileSync(process.execPath, [current, ...args], options);
      } else if (isPnpm) {
        execFileSync(current, args, options);
      } else if (process.platform === 'win32') {
        execSync(['pnpm', ...args].map(cmdQuote).join(' '), options);
      } else {
        execFileSync('pnpm', args, options);
      }
    } catch {
      process.exit(1);
    }
  }

  return { run, pnpm };
}
