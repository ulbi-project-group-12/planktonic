# Two-factor key rotation

UL-482. TOTP secrets are encrypted with AES-256-GCM under a versioned master key. The ciphertext
format is `<version>:<iv>.<tag>.<ciphertext>`; backup-code HMACs written after UL-482 carry the
same `<version>:` prefix. Stored Apple refresh tokens (UL-522) and `DRAFT` 2FA recovery cancel
tokens (UL-486) are sealed under subkeys of the same ring in the same `<version>:` format, so they
rotate with the TOTP secrets.
`TWO_FACTOR_ENCRYPTION_KEYS` is a comma-separated key ring:

```sh
TWO_FACTOR_ENCRYPTION_KEYS=v2:<new-base64-key>,v1:<old-base64-key>
```

The first entry is the current key: every new TOTP secret and recovery-code HMAC is written with
it. Every entry can read ciphertexts and HMACs of its own version. Generate each key with
`openssl rand -base64 32`; versions are `v1`, `v2`, and so on, unique per key.

## Rotating without an outage

1. If the deployment still uses the legacy singular `TWO_FACTOR_ENCRYPTION_KEY`, first deploy the
   code that understands `TWO_FACTOR_ENCRYPTION_KEYS` while keeping the singular variable. The new
   code reads it as `v1`. Do not set both variables: the api refuses that ambiguous configuration.
2. Choose the next version and generate a key. First add it after the current key, for example
   `v1:<old>,v2:<new>`, and remove the legacy singular variable in the same change; when migrating
   from it, `<old>` is exactly its value. Restart every api (and worker, when present) with
   `scripts/deploy.sh <current tag>`, which recreates the replicas one by one with the new `.env`
   (`docker compose restart` does not reread it), and wait until it has finished.
   Nothing is written as `v2` yet, but every replica can now read it.
3. Then put the new key first, `v2:<new>,v1:<old>`, and run `scripts/deploy.sh` again. Existing `v1`
   authenticators keep working; new setup and newly generated recovery codes are written as `v2`.
   Skipping step 2 breaks the rollout window: a replica still on the old ring cannot read the `v2`
   recovery codes or secrets a new replica has just written for another session of the same user.
4. Re-encrypt the stored TOTP secrets, Apple refresh tokens and `DRAFT` recovery cancel tokens.
   Locally, with the same environment exported or in the root `.env`:

   ```sh
   pnpm --filter @app/api two-factor:reencrypt
   ```

   In the production compose stack, run the compiled entry point from the api image with the
   stack's environment:

   ```sh
   docker compose --env-file .env -f compose.prod.yml run --rm --no-deps \
     api node dist/reencrypt-two-factor.js
   ```

   Before it writes anything, the command checks that the ring holds every key version the stored
   TOTP secrets, Apple tokens and recovery draft tokens use, and stops with the missing versions
   otherwise. Data written
   under the legacy singular key is `v1`, so that key must be listed as `v1`. It then works through
   the tables 500 rows at a time. The command is idempotent: rows already at the current version
   are skipped. Each row is updated only if its ciphertext is still the one the command read, so a
   concurrent setup, disable or Apple sign-in is reported instead of overwritten. Re-encryption
   keeps each 2FA setting's identity (its generation), so sign-ins and settings changes in flight
   while it runs are not refused. A nonzero exit means some rows failed or changed concurrently;
   inspect the value-free error lines and rerun the command after fixing the cause.

5. Run the command once more and wait until that repeat reports zero failures, zero conflicts and
   zero rows re-encrypted. Its output also counts the unused recovery codes per key version (legacy
   unprefixed hashes count as `v1`); re-encryption cannot move them to the new key. A
   non-compromised old key stays in the ring while its version still has unused recovery codes:
   removing it would lock those users out of their recovery codes. Once its count is zero, remove
   it, leaving for example `TWO_FACTOR_ENCRYPTION_KEYS=v2:<new>`, and run `scripts/deploy.sh` again. Removing a
   version that still has unused codes is a compromise-only path: first tell the affected users to
   regenerate their recovery codes (or re-enroll 2FA), as described below.

## Rolling back

An image from before UL-482 reads only the singular `TWO_FACTOR_ENCRYPTION_KEY` and only `v1` data.
Roll back only before step 3, while nothing has been written under a newer version yet: restore
`TWO_FACTOR_ENCRYPTION_KEY=<the v1 key>`, remove `TWO_FACTOR_ENCRYPTION_KEYS`, and deploy the old
tag. After step 3, `v2` secrets, recovery codes and Apple tokens exist that the old image cannot
read; roll forward instead. Even before step 3, a rollback breaks every recovery code generated
after the upgrade: those hashes are `v1:`-prefixed and the old code reads only unprefixed hashes.
The `totp_generation` column the upgrade added is ignored by the old image and can stay.

## Recovery codes

Recovery codes cannot be re-keyed by the migration command: only their HMAC is stored and the
clear codes exist only with the user. The chosen path is therefore versioned HMACs. While `v1`
remains in the key ring, both legacy unprefixed v1 hashes and prefixed `v1:` hashes keep working.
Once a key version is removed, recovery codes written under that version no longer pass; affected
users must sign in with their authenticator and regenerate recovery codes (or have 2FA reset by the
account-recovery process). If immediate retirement of a compromised old key is required, accept
that recovery-code invalidation and communicate it; never keep a compromised key only to preserve
those codes.
