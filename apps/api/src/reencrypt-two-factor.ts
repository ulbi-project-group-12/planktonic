// Operational entry point of UL-482: re-encrypts stored TOTP secrets and Apple refresh tokens under
// the first key of TWO_FACTOR_ENCRYPTION_KEYS. The compiled form ships in the api image as dist/reencrypt-two-factor.js.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { TwoFactorKeyRotationModule } from './modules/auth/two-factor/two-factor-key-rotation.module.js';
import { TwoFactorKeyRotationService } from './modules/auth/two-factor/two-factor-key-rotation.service.js';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(TwoFactorKeyRotationModule, {
    abortOnError: false,
    logger: ['error'],
  });
  try {
    const summary = await app.get(TwoFactorKeyRotationService).rotate();
    console.log(
      `2FA TOTP re-encryption: ${String(summary.reencrypted)} re-encrypted, ` +
        `${String(summary.alreadyCurrent)} already current, ${String(summary.conflicts)} changed concurrently, ` +
        `${String(summary.failed)} failed (${String(summary.total)} rows)`,
    );
    const apple = summary.appleTokens;
    console.log(
      `Apple refresh-token re-encryption: ${String(apple.reencrypted)} re-encrypted, ` +
        `${String(apple.alreadyCurrent)} already current, ${String(apple.conflicts)} changed concurrently, ` +
        `${String(apple.failed)} failed (${String(apple.total)} rows)`,
    );
    const recoveryDrafts = summary.recoveryDraftTokens;
    console.log(
      `2FA recovery draft re-encryption: ${String(recoveryDrafts.reencrypted)} re-encrypted, ` +
        `${String(recoveryDrafts.alreadyCurrent)} already current, ${String(recoveryDrafts.conflicts)} changed concurrently, ` +
        `${String(recoveryDrafts.failed)} failed (${String(recoveryDrafts.total)} rows)`,
    );
    const recoveryCodes = Object.entries(summary.unusedRecoveryCodesByVersion)
      .map(([version, count]) => `${JSON.stringify(version.slice(0, 16))}: ${String(count)}`)
      .join(', ');
    // Counts only: recovery codes are one-way HMACs that stay under the key that wrote them.
    console.log(`2FA unused recovery codes by key version: ${recoveryCodes || 'none'}`);
    const unreadable = summary.unreadableRecoveryCodeVersions;
    if (unreadable.length > 0) {
      // Not a failure: removing a compromised key on purpose strands its codes (the rotation doc).
      console.error(
        `2FA warning: unused recovery codes under versions missing from the ring no longer work: ${unreadable
          .map((version) => JSON.stringify(version.slice(0, 16)))
          .join(', ')}`,
      );
    }
    for (const error of summary.errors) console.error(`2FA re-encryption error: ${error}`);
    if (
      summary.failed +
        summary.conflicts +
        apple.failed +
        apple.conflicts +
        recoveryDrafts.failed +
        recoveryDrafts.conflicts >
      0
    ) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

const invokedAs = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedAs === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '2FA TOTP re-encryption failed');
    process.exitCode = 1;
  });
}
