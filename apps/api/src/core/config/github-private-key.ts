// The GitHub App's private key (UL-312): GitHub hands out a multi-line PEM, which an env file or a
// CI secret often carries on one line with `\n` escapes. Both forms are accepted; nothing here
// ever echoes the key, so a caller can report a bad one by the variable's name alone.
import { createPrivateKey } from 'node:crypto';

/** The PEM with real line breaks: `\n` escapes and CRLF turned into LF, surrounding space gone. */
export function normalizeGithubPrivateKey(raw: string): string {
  return raw
    .replace(/\\r\\n|\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
}

/** Whether `raw` (either form) is an unencrypted RSA private key, as GitHub generates. */
export function isGithubPrivateKey(raw: string): boolean {
  try {
    return createPrivateKey(normalizeGithubPrivateKey(raw)).asymmetricKeyType === 'rsa';
  } catch {
    // Node's parse error never carries the key, but it is dropped anyway: the caller only needs
    // to know the value is unusable.
    return false;
  }
}
