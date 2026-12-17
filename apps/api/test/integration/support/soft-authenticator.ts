import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import type {
  PasskeyAuthenticationCredential,
  PasskeyCreationOptions,
  PasskeyRegistrationCredential,
  PasskeyRequestOptions,
} from '@app/contracts';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_BACKUP_ELIGIBLE = 0x08;
const FLAG_BACKED_UP = 0x10;
const FLAG_ATTESTED_DATA = 0x40;

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const base64url = (data: string | Uint8Array) => Buffer.from(data).toString('base64url');

/**
 * A software WebAuthn authenticator for tests (UL-530): an ES256 key pair, "none" attestation,
 * and real signatures over real authenticator data, so the api's checks run unmocked. Options:
 * the origin and rp id it answers for, whether it verifies the user (UV), whether it behaves like
 * a synced passkey (counter stays 0, backed up), and the user handle it returns on sign-in.
 */
export class SoftAuthenticator {
  readonly rawId = randomBytes(16);
  counter = 0;
  userHandle: string | undefined;
  private readonly privateKey: KeyObject;
  private readonly x: Buffer;
  private readonly y: Buffer;

  constructor(
    private readonly settings: {
      origin: string;
      rpId: string;
      userVerified?: boolean;
      synced?: boolean;
    },
  ) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    if (!jwk.x || !jwk.y) throw new Error('P-256 key without coordinates');
    this.privateKey = privateKey;
    this.x = Buffer.from(jwk.x, 'base64url');
    this.y = Buffer.from(jwk.y, 'base64url');
  }

  get id(): string {
    return base64url(this.rawId);
  }

  /** Answers creation options like `navigator.credentials.create` followed by `toJSON()`. */
  create(
    options: Pick<PasskeyCreationOptions, 'challenge' | 'user'>,
    overrides: { origin?: string; challenge?: string } = {},
  ): PasskeyRegistrationCredential {
    this.userHandle = options.user.id;
    const coseKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, new Uint8Array(this.x)],
        [-3, new Uint8Array(this.y)],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.rawId.length);
    const attestedData = Buffer.concat([
      Buffer.alloc(16), // AAGUID: unknown maker
      idLength,
      this.rawId,
      Buffer.from(coseKey),
    ]);
    const authenticatorData = this.authenticatorData(FLAG_ATTESTED_DATA, attestedData);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Map<string, string> | Uint8Array>([
        ['fmt', 'none'],
        ['attStmt', new Map<string, string>()],
        ['authData', new Uint8Array(authenticatorData)],
      ]),
    );
    const clientDataJSON = JSON.stringify({
      type: 'webauthn.create',
      challenge: overrides.challenge ?? options.challenge,
      origin: overrides.origin ?? this.settings.origin,
      crossOrigin: false,
    });
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: base64url(clientDataJSON),
        attestationObject: base64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    };
  }

  /** Answers request options like `navigator.credentials.get` followed by `toJSON()`. */
  get(
    options: Pick<PasskeyRequestOptions, 'challenge'>,
    overrides: { origin?: string; counter?: number } = {},
  ): PasskeyAuthenticationCredential {
    if (!this.settings.synced) this.counter = overrides.counter ?? this.counter + 1;
    const authenticatorData = this.authenticatorData(0);
    const clientDataJSON = JSON.stringify({
      type: 'webauthn.get',
      challenge: options.challenge,
      origin: overrides.origin ?? this.settings.origin,
      crossOrigin: false,
    });
    // ES256 in WebAuthn: an ASN.1 DER ECDSA signature, Node's default for EC keys.
    const signature = sign(
      'sha256',
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      this.privateKey,
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: base64url(clientDataJSON),
        authenticatorData: base64url(authenticatorData),
        signature: base64url(signature),
        ...(this.userHandle ? { userHandle: this.userHandle } : {}),
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    };
  }

  private authenticatorData(extraFlags: number, attestedData?: Buffer): Buffer {
    let flags = FLAG_USER_PRESENT | extraFlags;
    if (this.settings.userVerified ?? true) flags |= FLAG_USER_VERIFIED;
    if (this.settings.synced) flags |= FLAG_BACKUP_ELIGIBLE | FLAG_BACKED_UP;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([
      sha256(this.settings.rpId),
      Buffer.from([flags]),
      counter,
      ...(attestedData ? [attestedData] : []),
    ]);
  }
}
