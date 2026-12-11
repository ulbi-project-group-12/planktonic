import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isValidWebhookSignature } from './webhook-signature.js';

// The test vector of GitHub's "Validating webhook deliveries".
const VECTOR = {
  secret: "It's a Secret to Everybody",
  payload: Buffer.from('Hello, World!'),
  signature: 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
};

describe('isValidWebhookSignature (UL-317)', () => {
  it("accepts GitHub's published test vector", () => {
    expect(isValidWebhookSignature(VECTOR.secret, VECTOR.payload, VECTOR.signature)).toBe(true);
  });

  it('accepts upper-case hex and surrounding space', () => {
    const upper = `sha256=${VECTOR.signature.slice('sha256='.length).toUpperCase()}`;
    expect(isValidWebhookSignature(VECTOR.secret, VECTOR.payload, ` ${upper} `)).toBe(true);
  });

  it('checks the raw bytes, not a re-serialized JSON', () => {
    const raw = Buffer.from('{"action":"opened",  "number":1}');
    const signature = `sha256=${createHmac('sha256', VECTOR.secret).update(raw).digest('hex')}`;
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString()) as unknown));
    expect(isValidWebhookSignature(VECTOR.secret, raw, signature)).toBe(true);
    expect(isValidWebhookSignature(VECTOR.secret, reserialized, signature)).toBe(false);
  });

  it.each([
    ['another secret', 'another secret of the same kind', VECTOR.payload, VECTOR.signature],
    ['a changed body', VECTOR.secret, Buffer.from('Hello, World?'), VECTOR.signature],
    ['no body', VECTOR.secret, undefined, VECTOR.signature],
    ['no header', VECTOR.secret, VECTOR.payload, undefined],
    ['an empty header', VECTOR.secret, VECTOR.payload, ''],
    ['the bare hex', VECTOR.secret, VECTOR.payload, VECTOR.signature.slice(7)],
    ['the SHA-1 scheme', VECTOR.secret, VECTOR.payload, `sha1=${'0'.repeat(40)}`],
    ['a short digest', VECTOR.secret, VECTOR.payload, VECTOR.signature.slice(0, -2)],
    ['a long digest', VECTOR.secret, VECTOR.payload, `${VECTOR.signature}00`],
    ['non-hex digits', VECTOR.secret, VECTOR.payload, `sha256=${'z'.repeat(64)}`],
  ])('rejects %s', (_label, secret, payload, signature) => {
    expect(isValidWebhookSignature(secret, payload, signature)).toBe(false);
  });
});
