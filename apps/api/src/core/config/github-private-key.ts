// The GitHub App's private key (UL-312): GitHub hands out a multi-line PEM, which an env file or a
// CI secret often carries on one line with `\n` escapes, sometimes still inside the quotes the
// env file used. All of these are accepted; nothing here ever echoes the key, so a caller can
// report a bad one by the variable's name alone.
import { createPrivateKey } from 'node:crypto';

/**
 * The PEM with real line breaks: `\n` escapes and CRLF turned into LF, surrounding space and one
 * pair of wrapping quotes (left by `docker --env-file` or a systemd EnvironmentFile) gone.
 */
export function normalizeGithubPrivateKey(raw: string): string {
  const text = raw
    .replace(/\\r\\n|\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  const quoted = /^(["'])([\s\S]*)\1$/.exec(text);
  return (quoted?.[2] ?? text).trim();
}

/**
 * The key re-exported by Node as a bare PKCS#1 PEM. Node's parser tolerates text around the PEM
 * block (an `openssl pkcs12` "Bag Attributes" header, a comment line) but the JWT signer of
 * `@octokit/app` reads a PKCS#8 PEM line by line and fails on it, so the App gets exactly what
 * was validated. Throws on a value `isGithubPrivateKey` refuses.
 */
export function canonicalGithubPrivateKey(raw: string): string {
  const key = createPrivateKey(normalizeGithubPrivateKey(raw));
  return key.export({ type: 'pkcs1', format: 'pem' }).trim();
}

/** Whether `raw` (any accepted form) is an unencrypted RSA private key, as GitHub generates. */
export function isGithubPrivateKey(raw: string): boolean {
  try {
    return createPrivateKey(normalizeGithubPrivateKey(raw)).asymmetricKeyType === 'rsa';
  } catch {
    // Node's parse error never carries the key, but it is dropped anyway: the caller only needs
    // to know the value is unusable.
    return false;
  }
}
