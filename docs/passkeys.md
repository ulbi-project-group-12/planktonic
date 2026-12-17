# Passkeys (UL-530)

Passkeys are WebAuthn credentials made with `@simplewebauthn/server`. A passkey signs in on its
own: the api requires user verification (the device's biometrics or PIN), so a passkey covers
both factors and its sign-in never asks for the TOTP code.

## Routes

| Route                                          | Who       | What                                                            |
| ---------------------------------------------- | --------- | --------------------------------------------------------------- |
| `GET /api/auth/passkeys`                       | signed in | The account's passkeys: name, created, last used, synced.       |
| `POST /api/auth/passkeys/registration-options` | signed in | Re-authenticates, then returns WebAuthn creation options.       |
| `POST /api/auth/passkeys`                      | signed in | Verifies the new credential and stores its public key.          |
| `POST /api/auth/passkeys/{id}/delete`          | signed in | Re-authenticates, then removes the passkey.                     |
| `POST /api/auth/login/passkey/options`         | anyone    | WebAuthn request options for a discoverable passkey.            |
| `POST /api/auth/login/passkey`                 | anyone    | Verifies the assertion and issues a session like `/auth/login`. |

**Re-authentication** works like `/auth/two-factor/disable`:

- the password, if the account has one;
- an authenticator or recovery code, if two-factor is on.

An account with neither (GitHub, Google, Apple or email-link only, with no 2FA) sends `{}` and must have signed in within the last ten minutes, else `auth.recent_sign_in_required` (sign in again). `GET /api/auth/passkeys` says which of the three applies (`reauthentication`). The registration challenge belongs to the session that re-authenticated, and the attempts have their own budget (`passkey:manage:user`).

**Challenges**:

- Kept in Redis for six minutes; the prompt itself times out after five.
- Spent on the first answer.
- A registration challenge waits under the account. A sign-in challenge waits under itself, since the sign-in names no account: the person picks a discoverable passkey, and its user handle (the account uuid's 16 bytes) says whose it is.

**Checks on sign-in**:

- the challenge, origin and rp id;
- the signature;
- the UV flag;
- the signature counter. A counter that did not grow means a cloned authenticator and is refused. Synced passkeys keep 0.

Every failure answers `auth.passkey_invalid` (401 for sign-in, 403 for registration).

## Settings

| Variable                | Default                  | Meaning                                                                         |
| ----------------------- | ------------------------ | ------------------------------------------------------------------------------- |
| `PASSKEY_RP_ID`         | host of `APP_PUBLIC_URL` | The domain the keys belong to. Production: the apex domain, e.g. `example.com`. |
| `PASSKEY_EXTRA_ORIGINS` | none                     | Other origins that may finish a ceremony, comma-separated.                      |

The web origin (`APP_PUBLIC_URL`) is always accepted.

**Android**: Credential Manager reports the app as `android:apk-key-hash:<hash>`. The hash is the base64url SHA-256 of the app's signing certificate, without padding. It goes in `PASSKEY_EXTRA_ORIGINS`.

**iOS**: AuthenticationServices reports `https://<rp id>`, which the api always accepts, so it needs no entry.

## Domain association (for the lead)

The native apps can use passkeys of `example.com` only when the domain names them:

- **iOS**:
  - `https://example.com/.well-known/apple-app-site-association` lists the app under `webcredentials.apps` (`<TEAM_ID>.<bundle id>`);
  - the app has the `webcredentials:example.com` associated domain.
- **Android**: `https://example.com/.well-known/assetlinks.json` grants `delegate_permission/common.get_login_creds` to the package with the SHA-256 fingerprint of its signing certificate. Use the Play App Signing key for store builds.

Both files must be served as JSON without redirects. They belong to the web app or the reverse proxy, a separate ticket.
