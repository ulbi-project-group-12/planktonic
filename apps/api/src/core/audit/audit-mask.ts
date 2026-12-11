// Masking of the values an audit record keeps as "before" and "after" (UL-542, ADR-0007 §6).
//
// A key, password or token never reaches audit_log longer than its last 4 characters, and a
// password never at all. Three things make a value secret:
//   - the field it sits in has a secret name (`password`, `clientSecret`, `apiKey`, `accessToken`…),
//     at any depth;
//   - the caller names the field (`secretFields`) or says the whole value is a secret (`secret`):
//     the settings registry (UL-545) knows which settings are secrets, the name alone may not;
//   - the string itself looks like a credential (a JWT, a PEM private key, a well-known key prefix),
//     wherever it sits: a last line of defence for a secret under an innocent name.
// A secret string of 12+ characters keeps its last 4 (`***abcd`), so an admin can tell two keys
// apart; anything shorter, any password-like field and any non-string secret becomes `***`.
// null stays null: "the secret was cleared" is not a secret.
//
// The result is plain JSON: Dates become ISO strings, bigints decimal strings, undefined fields
// are dropped, and cycles or very deep nesting are cut instead of throwing.

export type AuditJson =
  null | boolean | number | string | AuditJson[] | { [key: string]: AuditJson };

export interface MaskOptions {
  /** The whole value is a secret (a secret setting from the settings registry). */
  secret?: boolean;
  /** Extra field names to treat as secret at any depth, compared like the built-in names. */
  secretFields?: readonly string[];
  /**
   * false: field names do not make a value secret. For values a schema fully describes, where a
   * field such as `password` in `{ password: true }` is a flag and not a credential (settings of
   * the registry, UL-545). Credential-looking strings and `secret` still apply.
   */
  fieldNames?: boolean;
}

export const MASK = '***';
/** A secret shorter than this shows nothing: its last 4 characters would be most of it. */
const MIN_LENGTH_TO_SHOW_TAIL = 12;
const TAIL = 4;
const MAX_DEPTH = 16;

/** Field-name words that make a value secret. `hash`, `otp` etc. only as whole words. */
const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'secrets',
  'token',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
  'totp',
  'otp',
  'hash',
  'salt',
  'dsn',
]);
/** `<word> key` pairs that make a value secret (`apiKey`, `private_key`); `key` alone does not. */
const KEY_QUALIFIERS = new Set([
  'api',
  'private',
  'secret',
  'access',
  'encryption',
  'signing',
  'master',
]);
/** Words written as one (`apikey`, `privatekey`), matched on the whole normalized name. */
const SECRET_COMPOUNDS = [
  'apikey',
  'privatekey',
  'secretkey',
  'accesskey',
  'encryptionkey',
  'signingkey',
];
/** Words that mean "show nothing", not even the tail. */
const NO_TAIL_WORDS = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'totp',
  'otp',
  'hash',
  'salt',
]);

/** Credential-looking strings: JWT, PEM private keys, well-known token prefixes. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+$/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^(?:sk|rk|pk)[-_](?:live|test|or|proj|ant)[-_][\w-]{8,}$/,
  /^sk-[\w-]{16,}$/,
  /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/,
  /^github_pat_\w{20,}$/,
  /^xox[abprs]-[\w-]{10,}$/,
  /^AKIA[0-9A-Z]{16}$/,
];

/** `clientSecret`, `client_secret`, `client-secret`, `X-Api-Key` → ['client', 'secret'] etc. */
function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

type Secrecy = 'none' | 'tail' | 'hidden';

function nameSecrecy(name: string, extra: ReadonlySet<string>): Secrecy {
  const parts = words(name);
  if (parts.some((word) => NO_TAIL_WORDS.has(word))) return 'hidden';
  const whole = normalize(name);
  if (extra.has(whole)) return 'tail';
  if (parts.some((word) => SECRET_WORDS.has(word))) return 'tail';
  if (SECRET_COMPOUNDS.some((compound) => whole.endsWith(compound))) return 'tail';
  if (parts.some((word, i) => word === 'key' && i > 0 && KEY_QUALIFIERS.has(parts[i - 1] ?? ''))) {
    return 'tail';
  }
  return 'none';
}

function maskString(value: string, secrecy: 'tail' | 'hidden'): string {
  const chars = Array.from(value);
  if (secrecy === 'hidden' || chars.length < MIN_LENGTH_TO_SHOW_TAIL) return MASK;
  return MASK + chars.slice(-TAIL).join('');
}

/** A secret value of any shape: a string may keep its tail, anything else is hidden whole. */
function maskSecret(value: unknown, secrecy: 'tail' | 'hidden'): AuditJson | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null) return null;
  if (typeof value === 'string') return maskString(value, secrecy);
  return MASK;
}

function walk(
  value: unknown,
  extra: ReadonlySet<string> | null,
  depth: number,
  path: WeakSet<object>,
): AuditJson | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') {
    return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))
      ? maskString(value, 'tail')
      : value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'object') return undefined;
  if (depth >= MAX_DEPTH) return '[depth]';
  if (path.has(value)) return '[circular]';
  path.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, extra, depth + 1, path) ?? null);
    }
    const out: Record<string, AuditJson> = {};
    for (const [key, item] of Object.entries(value)) {
      const secrecy = extra ? nameSecrecy(key, extra) : 'none';
      const masked =
        secrecy === 'none' ? walk(item, extra, depth + 1, path) : maskSecret(item, secrecy);
      // defineProperty, not assignment: `out.__proto__ = …` would call the inherited setter and
      // drop a legitimate "__proto__" field of a JSON snapshot.
      if (masked !== undefined) {
        Object.defineProperty(out, key, {
          value: masked,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  } finally {
    path.delete(value);
  }
}

/**
 * The JSON to store for `value` with every secret masked. `undefined` means "no value" (the
 * column stays NULL); a JSON null is returned as null.
 */
export function maskAuditValue(value: unknown, options: MaskOptions = {}): AuditJson | undefined {
  if (options.secret === true) return maskSecret(value, 'tail');
  const extra =
    options.fieldNames === false ? null : new Set((options.secretFields ?? []).map(normalize));
  return walk(value, extra, 0, new WeakSet());
}
