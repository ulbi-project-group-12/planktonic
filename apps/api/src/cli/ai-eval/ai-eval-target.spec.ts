import { describe, expect, it } from 'vitest';
import { aiEvalRefusal, loadAndJudge, parseSeedArgs } from './ai-eval-target.js';

const local = {
  APP_PUBLIC_URL: 'http://localhost:3000',
  S3_PUBLIC_ENDPOINT: 'http://s3.localhost:58180',
};
// Both server stacks run NODE_ENV=production.
const staging = {
  NODE_ENV: 'production',
  APP_PUBLIC_URL: 'https://staging.example.com',
  S3_PUBLIC_ENDPOINT: 'https://files-staging.example.com',
  SENTRY_ENVIRONMENT: 'staging',
};
const production = {
  NODE_ENV: 'production',
  APP_PUBLIC_URL: 'https://app.example.com',
  S3_PUBLIC_ENDPOINT: 'https://files.example.com',
};

describe('aiEvalRefusal (UL-400)', () => {
  it('lets a local setup run without a target', () => {
    expect(aiEvalRefusal(local, null)).toBeNull();
    expect(aiEvalRefusal({}, null)).toBeNull();
    expect(
      aiEvalRefusal({ NODE_ENV: 'test', S3_PUBLIC_ENDPOINT: 'http://127.0.0.1:1' }, null),
    ).toBeNull();
  });

  it.each(['localhost', '127.0.0.1', '[::1]', 'postgres'])(
    'takes the local database host %s without a target',
    (host) => {
      const env = { ...local, DATABASE_URL: `postgresql://app:pw@${host}:5432/app` };
      expect(aiEvalRefusal(env, null)).toBeNull();
    },
  );

  it.each([
    ['postgresql://app:s3cret@db.example.com:5432/app', 'db.example.com'],
    ['postgresql://app:s3cret@localhost/app?host=10.0.0.5', '10.0.0.5'],
    ['postgresql://app:s3cret@db/app?host=localhost&host=db.example.com', 'db.example.com'],
    ['postgresql:///app', 'unreadable address'],
    ['not a url s3cret', 'unreadable address'],
    ['postgresql://owner:12#s3cret@localhost/app', 'unreadable address'],
    ['postgresql://owner:12/s3cret@localhost/app', 'unreadable address'],
    ['postgresql://owner:12?s3cret@localhost/app', 'unreadable address'],
  ])('refuses the database of %s without a target, telling the host only', (url, host) => {
    const refusal = aiEvalRefusal({ ...local, DATABASE_URL: url }, null);
    expect(refusal).toContain(`DATABASE_URL host: ${host})`);
    expect(refusal).not.toContain('s3cret');
    expect(refusal).not.toContain('owner');
  });

  it('takes a socket path as local', () => {
    const DATABASE_URL = 'postgresql:///app?host=/var/run/postgresql';
    expect(aiEvalRefusal({ ...local, DATABASE_URL }, null)).toBeNull();
  });

  it('runs on staging only when the target names it, whatever NODE_ENV says', () => {
    expect(aiEvalRefusal(staging, 'staging.example.com')).toBeNull();
    expect(
      aiEvalRefusal({ ...staging, APP_PUBLIC_URL: '' }, 'files-staging.example.com'),
    ).toBeNull();
    expect(aiEvalRefusal(staging, null)).not.toBeNull();
    expect(aiEvalRefusal({ ...staging, NODE_ENV: 'development' }, null)).not.toBeNull();
    expect(aiEvalRefusal(staging, 'staging.example.org')).not.toBeNull();
  });

  it.each(['development', 'production', undefined])(
    'refuses production with NODE_ENV=%s and any target',
    (NODE_ENV) => {
      const env = { ...production, NODE_ENV };
      for (const target of [null, 'app.example.com', 'files.example.com', 'staging.example.com']) {
        expect(aiEvalRefusal(env, target), String(target)).not.toBeNull();
      }
    },
  );

  it('refuses when one address or the environment name says production', () => {
    const mixed = { ...staging, S3_PUBLIC_ENDPOINT: production.S3_PUBLIC_ENDPOINT };
    expect(aiEvalRefusal(mixed, 'staging.example.com')).not.toBeNull();
    const named = { ...staging, SENTRY_ENVIRONMENT: 'production' };
    expect(aiEvalRefusal(named, 'staging.example.com')).not.toBeNull();
    expect(aiEvalRefusal({ SENTRY_ENVIRONMENT: 'production' }, null)).not.toBeNull();
  });

  it('does not take a domain that only mentions staging, or no address at all', () => {
    const env = { APP_PUBLIC_URL: 'https://app.staging-tools.com' };
    expect(aiEvalRefusal(env, 'app.staging-tools.com')).not.toBeNull();
    expect(aiEvalRefusal({ APP_PUBLIC_URL: 'nonsense' }, null)).not.toBeNull();
    expect(aiEvalRefusal({ NODE_ENV: 'production' }, null)).not.toBeNull();
  });
});

describe('loadAndJudge', () => {
  it.each([
    ['NODE_ENV', { NODE_ENV: 'production' }],
    ['production addresses', { ...production, NODE_ENV: 'development' }],
    ['SENTRY_ENVIRONMENT', { SENTRY_ENVIRONMENT: 'production' }],
  ])('judges what only the env file brings: %s', (_case, fromFile) => {
    const env: Record<string, string> = {};
    expect(aiEvalRefusal(env, null)).toBeNull();
    const load = () => void Object.assign(env, fromFile);
    expect(loadAndJudge(null, load, env)).not.toBeNull();
  });
});

describe('parseSeedArgs', () => {
  it('reads --remove and --target in either order', () => {
    expect(parseSeedArgs([])).toEqual({ remove: false, target: null });
    expect(parseSeedArgs(['--target', 'staging.x', '--remove'])).toEqual({
      remove: true,
      target: 'staging.x',
    });
  });

  it.each([[['--force']], [['--target']], [['--target', '--remove']], [['--remove', '--remove']]])(
    'refuses %j',
    (args) => {
      expect(() => parseSeedArgs(args)).toThrow('--target <host>');
    },
  );
});
