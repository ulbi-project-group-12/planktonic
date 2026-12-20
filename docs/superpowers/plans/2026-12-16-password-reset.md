# Password Reset by One-Time Email Link Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement UL-754 password recovery: a uniform public reset-letter request, a one-time fragment-carried reset token, password replacement with revocation of every session, preserved 2FA, localized web screens, mail templates, and the required unit/integration/browser coverage.

**Architecture:** Contracts define the two public REST envelopes and error catalogue. The api gets a `password_reset_tokens` table, a repository that supersedes/consumes tokens inside user-row-lock transactions, a service that applies rate limits, registration password policy, mail and post-commit socket cleanup, and a thin public controller. The web uses generated mutation hooks on two page slices; reset tokens are read only from `location.hash` and removed from history before the form is shown.

**Tech Stack:** zod 4 contracts, NestJS 12 ESM, Prisma 7/Postgres 18, Redis rate limits, Argon2id, Nest mail templates, Next.js 16/React 19/react-hook-form/TanStack Query/Orval/MSW, Vitest, Playwright/Mailpit.

**Spec:** `docs/superpowers/specs/2026-12-16-password-reset-design.md`; ticket `UL-754` in the project tracker. Read both before implementing.

## Global Constraints

- Implement on branch `feat/UL-754-autentifikatsiya-vosstanovlenie-zabytogo` created from current `origin/main` in an isolated worktree; never commit to `main`.
- Contracts first; generated web clients are never hand-edited. After the api contract is complete run `pnpm gen:api` and commit `apps/web/src/shared/api/generated/**`.
- There is no `pnpm gen:mobile` script in this repository and no mobile step in this PR; the mobile repository syncs generated clients from `main`.
- Prisma and SQL only in repositories and migrations. Create the migration with `pnpm db:new password_reset_tokens`; never choose its timestamp manually.
- English only in code, comments, logs, errors and commits. Russian user text lives only in dictionaries, tests and fixtures. Never write the product name literally; use `@app/config/product` or settings.
- The reset token is 43 base64url characters, travels only in `/reset-password#<token>` and POST bodies, and is never logged. Passwords are never logged. Notification letters contain neither.
- Error codes must exist in `ERROR_MESSAGES` and in both `apps/web/messages/*/errors.json` in the same PR.
- Commit style follows the repository: `feat(UL-754): …`, `test(UL-754): …`, `docs(UL-754): …`.
- Integration tests need services and these exact commands/environment values from `apps/api/README.md`: database `postgresql://app:app_dev_password@127.0.0.1:55432/app_test`, Redis `redis://127.0.0.1:56379/1`, S3 endpoint `http://127.0.0.1:58333`.
- Browser tests run through `pnpm e2e`, use accessible locators and `support/messages.ts`, and never use fixed sleeps.

## Review Focus

- **Unverified or passwordless account:** reset must still work, must set `email_verified_at`, and must replace `'!'` with a real Argon2id hash without wiping 2FA/passkeys/external accounts. Pinned in Tasks 5 and 8.
- **Dead tokens:** unknown, expired, used, superseded and deactivated-user tokens all produce the same `410 auth.password_reset_invalid`; a parallel double confirm produces exactly one success. Pinned in Tasks 5 and 8.
- **Existing access:** every unexpired web/native session and refresh chain stops at once, unfinished 2FA login challenges are deleted, and enabled TOTP/recovery codes survive. Pinned in Tasks 5, 6 and 8.
- **Anti-enumeration:** unknown, known, unverified and deactivated addresses receive the same 202 body and at-least-400 ms timing, while only active accounts get mail. Pinned in Tasks 6 and 8.
- **Token leakage:** the address bar is cleaned after hydration, no query-string token route remains, and logs/notice letters never contain token, password or recipient. Pinned in Tasks 3, 8 and 9.

---

### Task 1: Contracts, error catalogue and localized API error entries

**Files:**

- Create: `packages/contracts/src/auth/password-reset.ts`
- Create: `packages/contracts/src/auth/password-reset.test.ts`
- Modify: `packages/contracts/src/auth/register.ts`
- Modify: `packages/contracts/src/errors.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `apps/web/messages/en/errors.json`
- Modify: `apps/web/messages/ru/errors.json`

**Interfaces:**

- Consumes: `EMAIL_MAX_LENGTH`, `PASSWORD_MIN_LENGTH`, `PASSWORD_MAX_LENGTH`, `ValidationErrorResponse`-style error conventions.
- Produces:
  - `EmailInputSchema`: trimmed email string, max `EMAIL_MAX_LENGTH`, then `z.email()`; no endpoint-specific metadata.
  - `NewPasswordSchema`: string max `PASSWORD_MAX_LENGTH`, Unicode-codepoint minimum `PASSWORD_MIN_LENGTH`, zod custom params `{ code: 'auth.password_too_short', minimum: PASSWORD_MIN_LENGTH }`; no endpoint-specific metadata.
  - `PASSWORD_RESET_TTL_MINUTES = 30`
  - `PASSWORD_RESET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/`
  - `PasswordResetRequestSchema` / `PasswordResetRequest`: `{ email }`
  - `PasswordResetRequestResponseSchema` / `PasswordResetRequestResponse`: `{ expiresInMinutes: positive int }`
  - `PasswordResetConfirmRequestSchema` / `PasswordResetConfirmRequest`: strict `{ token, password, confirmPassword }` with `auth.passwords_mismatch` on `confirmPassword`
  - `PasswordResetConfirmResponseSchema` / `PasswordResetConfirmResponse`: `{ status: 'password_reset' }`
  - `PasswordResetRateLimitResponseSchema` / `PasswordResetRateLimitResponse`: `{ statusCode: 429, code: 'auth.too_many_password_reset_requests' | 'auth.too_many_password_reset_attempts', message: string, retryAfterSeconds: positive int }`
  - error codes `auth.password_reset_invalid`, `auth.password_reset_unavailable`, `auth.too_many_password_reset_requests`, `auth.too_many_password_reset_attempts`

- [ ] **Step 1: Write the failing contract tests**

In `packages/contracts/src/auth/password-reset.test.ts`, write tests equivalent to:

```ts
const TOKEN = 'A'.repeat(43);

it('accepts a reset request and trims the address', () => {
  expect(PasswordResetRequestSchema.parse({ email: '  ada@example.com  ' })).toEqual({
    email: 'ada@example.com',
  });
  expect(PasswordResetRequestSchema.safeParse({ email: 'not-an-address' }).success).toBe(false);
});

it('accepts exactly a 43-character base64url token', () => {
  const password = 'correct horse passphrase';
  expect(
    PasswordResetConfirmRequestSchema.safeParse({
      token: TOKEN,
      password,
      confirmPassword: password,
    }).success,
  ).toBe(true);
  for (const token of ['A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`, '']) {
    expect(
      PasswordResetConfirmRequestSchema.safeParse({
        token,
        password,
        confirmPassword: password,
      }).success,
    ).toBe(false);
  }
});

it('counts password length in Unicode code points', () => {
  const password = '🔒'.repeat(PASSWORD_MIN_LENGTH);
  expect(
    PasswordResetConfirmRequestSchema.safeParse({
      token: TOKEN,
      password,
      confirmPassword: password,
    }).success,
  ).toBe(true);
});

it('reports mismatch on confirmPassword and a short password on password', () => {
  const result = PasswordResetConfirmRequestSchema.safeParse(
    { token: TOKEN, password: 'short', confirmPassword: 'other' },
    { reportInput: true },
  );
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.map((issue) => toValidationIssue(issue))).toEqual([
      expect.objectContaining({
        path: 'password',
        code: 'auth.password_too_short',
        params: { minimum: PASSWORD_MIN_LENGTH },
      }),
      expect.objectContaining({ path: 'confirmPassword', code: 'auth.passwords_mismatch' }),
    ]);
  }
});

it('describes success and rate-limit responses', () => {
  expect(PasswordResetRequestResponseSchema.parse({ expiresInMinutes: 30 })).toEqual({
    expiresInMinutes: 30,
  });
  expect(PasswordResetConfirmResponseSchema.parse({ status: 'password_reset' })).toEqual({
    status: 'password_reset',
  });
  expect(
    PasswordResetRateLimitResponseSchema.parse({
      statusCode: 429,
      code: 'auth.too_many_password_reset_requests',
      message: 'Too many password reset letters requested',
      retryAfterSeconds: 42,
    }),
  ).toMatchObject({ retryAfterSeconds: 42 });
});
```

Import `toValidationIssue` from `../validation-issue.js` as the contract tests do.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @app/contracts exec vitest run src/auth/password-reset.test.ts`  
Expected: FAIL because `password-reset.ts` does not exist.

- [ ] **Step 3: Extract shared field schemas in `register.ts` without changing registration behavior**

In `packages/contracts/src/auth/register.ts` define and export `EmailInputSchema` and `NewPasswordSchema` with exactly the constraints listed in Interfaces. Change the existing `email` and `password` fields to `EmailInputSchema.meta({...existing metadata...})` and `NewPasswordSchema.meta({...existing metadata...})`. Do not change registration parse results, issue codes, limits or OpenAPI metadata.

- [ ] **Step 4: Implement `packages/contracts/src/auth/password-reset.ts`**

Use zod and the shared field schemas. Give `token` metadata `{ description: 'The token from the reset link fragment.', writeOnly: true }`; password fields keep password/writeOnly metadata. `PasswordResetConfirmRequestSchema` is strict and uses the same top-level refine shape as registration, with path `['confirmPassword']` and params `{ code: 'auth.passwords_mismatch' }`.

- [ ] **Step 5: Add the error codes and exports**

In `packages/contracts/src/errors.ts` add:

```ts
'auth.password_reset_invalid': 'This password reset link is invalid or has expired',
'auth.password_reset_unavailable': 'Password reset is unavailable',
'auth.too_many_password_reset_requests': 'Too many password reset letters requested',
'auth.too_many_password_reset_attempts': 'Too many password reset attempts',
```

Export every schema, constant and type from `packages/contracts/src/index.ts`, following the alphabetized auth export style already there.

- [ ] **Step 6: Add both web error translations**

In `apps/web/messages/en/errors.json`, under `api.auth`, add human text for the four codes. In `apps/web/messages/ru/errors.json` add the Russian equivalents. Use the tone of the existing `email_link_invalid`, `email_link_unavailable` and `too_many_email_link_*` entries; do not copy English into Russian.

- [ ] **Step 7: Run contract and error-catalogue tests**

Run:

```bash
pnpm --filter @app/contracts test
pnpm --filter @app/web exec vitest run src/shared/api/api-error-text.test.tsx
```

Expected: PASS. The web test may typecheck only after generated hooks exist; if it fails solely because generated api code does not know the new operations yet, note it and let Task 7 regenerate them.

- [ ] **Step 8: Commit**

```bash
git add packages/contracts/src/auth packages/contracts/src/errors.ts packages/contracts/src/index.ts apps/web/messages/en/errors.json apps/web/messages/ru/errors.json
git commit -m "feat(UL-754): add password reset contracts"
```

---

### Task 2: Token persistence and system settings

**Files:**

- Create: `apps/api/prisma/schema/password-reset-token.prisma`
- Modify: `apps/api/prisma/schema/user.prisma`
- Create: `apps/api/prisma/migrations/<generated_timestamp>_password_reset_tokens/migration.sql`
- Modify: `apps/api/src/core/settings/settings.registry.ts`
- Modify: `apps/api/src/core/settings/settings.registry.spec.ts`

**Interfaces:**

- Consumes: existing `User`, `sign_in_links`/`email_verifications` migration style, `rateWindows` in the settings registry.
- Produces Prisma model `PasswordResetToken` with fields exactly matching the spec, relation `User.passwordResetTokens`, and settings keys:
  - `access.password_reset_ttl_minutes`: category `A`, storage `DB+ENV`, readers `API`, integer min `5` max `120`, default `30`
  - `rate_limits.password_reset`: category `G`, storage `DB+ENV`, readers `API`, strict object `{ requestPerEmail: rateWindows, requestPerIp: rateWindows, confirmPerIp: rateWindows }`, defaults `[{3,15min},{10,day}]`, `[{10,15min},{50,day}]`, `[{30,15min}]`

- [ ] **Step 1: Write the failing settings test**

In `settings.registry.spec.ts` add:

```ts
it('pins the password reset lifetime and rate-limit defaults', () => {
  expect(SETTINGS['access.password_reset_ttl_minutes'].default(env)).toBe(30);
  expect(SETTINGS['rate_limits.password_reset'].default(env)).toEqual({
    requestPerEmail: [
      { limit: 3, windowMs: 15 * 60_000 },
      { limit: 10, windowMs: 24 * 60 * 60_000 },
    ],
    requestPerIp: [
      { limit: 10, windowMs: 15 * 60_000 },
      { limit: 50, windowMs: 24 * 60 * 60_000 },
    ],
    confirmPerIp: [{ limit: 30, windowMs: 15 * 60_000 }],
  });
});
```

If the file's existing `MINUTE`/`DAY` constants are in scope, use them instead of literals.

- [ ] **Step 2: Run the settings test to verify it fails**

Run: `pnpm --filter @app/api exec vitest run src/core/settings/settings.registry.spec.ts`  
Expected: FAIL because the two keys are not registered.

- [ ] **Step 3: Add the settings entries**

Add `access.password_reset_ttl_minutes` immediately after `access.email_link_ttl_minutes`, and `rate_limits.password_reset` immediately after `rate_limits.email_verification`, using the exact interfaces above. Run the settings test; expected PASS.

- [ ] **Step 4: Create the migration scaffold**

Run: `pnpm db:new password_reset_tokens`  
Expected: a new timestamped directory under `apps/api/prisma/migrations`. Do not rename it.

- [ ] **Step 5: Add the Prisma model and relation**

Create `apps/api/prisma/schema/password-reset-token.prisma` with:

```prisma
/// Password reset tokens (UL-754): only the sha256 of the token is stored. At most one live
/// token per user is enforced by password_reset_tokens_live_user_key in SQL.
model PasswordResetToken {
  id               String    @id @default(dbgenerated("uuidv7()")) @db.Uuid
  userId           String    @map("user_id") @db.Uuid
  tokenHash        String    @unique @map("token_hash")
  requestIp        String?   @map("request_ip")
  requestUserAgent String?   @map("request_user_agent")
  createdAt        DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  expiresAt        DateTime  @map("expires_at") @db.Timestamptz(3)
  usedAt           DateTime? @map("used_at") @db.Timestamptz(3)
  supersededAt     DateTime? @map("superseded_at") @db.Timestamptz(3)

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, createdAt])
  @@map("password_reset_tokens")
}
```

Add `passwordResetTokens PasswordResetToken[]` to the `User` relations, near `signInLinks` and `emailVerifications`.

- [ ] **Step 6: Fill the migration**

In the generated empty migration, write SQL equivalent to the existing `sign_in_links` migration for this table: `uuidv7()` default, timestamps `timestamptz(3)`, FK `ON DELETE CASCADE`, unique `token_hash`, `(user_id, created_at)` index, and:

```sql
CREATE UNIQUE INDEX "password_reset_tokens_live_user_key"
ON "password_reset_tokens"("user_id")
WHERE "used_at" IS NULL AND "superseded_at" IS NULL;
```

Use the exact table/column names Prisma will generate (`password_reset_tokens`, snake_case columns). Do not edit any migration already on `main`.

- [ ] **Step 7: Verify Prisma and migration consistency**

Run:

```bash
pnpm --filter @app/api generate
pnpm --filter @app/api exec prisma validate
pnpm --filter @app/api typecheck
pnpm check:migrations
```

Expected: PASS. `check:migrations` may require fetching `origin/main`; a network warning is acceptable only if the local check still passes.

- [ ] **Step 8: Commit**

```bash
git add apps/api/prisma apps/api/src/core/settings/settings.registry.ts apps/api/src/core/settings/settings.registry.spec.ts
git commit -m "feat(UL-754): add password reset token storage"
```

---

### Task 3: Password reset and password-changed mail templates

**Files:**

- Create: `apps/api/src/core/mail/messages/password-reset.copy.ts`
- Create: `apps/api/src/core/mail/messages/en/password-reset.ts`
- Create: `apps/api/src/core/mail/messages/ru/password-reset.ts`
- Create: `apps/api/src/core/mail/templates/password-reset.ts`
- Create: `apps/api/src/core/mail/templates/password-reset.spec.ts`
- Create: `apps/api/src/core/mail/messages/password-changed.copy.ts`
- Create: `apps/api/src/core/mail/messages/en/password-changed.ts`
- Create: `apps/api/src/core/mail/messages/ru/password-changed.ts`
- Create: `apps/api/src/core/mail/templates/password-changed.ts`
- Create: `apps/api/src/core/mail/templates/password-changed.spec.ts`

**Interfaces:**

- Consumes: `MailLocale`, `layout`, `escapeHtml`, existing sign-in-link/two-factor-notice copy style.
- Produces:

```ts
export interface PasswordResetLetter {
  /** Full web link; its token is in the fragment. */
  url: string;
  ttlMinutes: number;
  logoUrl: string;
  productName: string;
}
export function passwordResetLetter(
  locale: MailLocale,
  letter: PasswordResetLetter,
): { subject: string; text: string; html: string };

export interface PasswordChangedLetter {
  /** UTC minute, formatted like the two-factor notice. */
  when: string;
  /** Browser and OS joined, or null when unknown. */
  device: string | null;
  securityUrl: string;
  logoUrl: string;
  productName: string;
}
export function passwordChangedLetter(
  locale: MailLocale,
  letter: PasswordChangedLetter,
): { subject: string; text: string; html: string };
```

- [ ] **Step 1: Write the failing reset-letter tests**

In `password-reset.spec.ts` write tests equivalent to:

```ts
const letter = {
  url: 'https://app.example/reset-password#abc?<x>',
  ttlMinutes: 30,
  logoUrl: 'https://app.example/logo.png',
  productName: 'Acme <Teams>',
};

it.each(['en', 'ru'] as const)('renders the reset link in %s text and html', (locale) => {
  const rendered = passwordResetLetter(locale, letter);
  expect(rendered.subject.length).toBeGreaterThan(0);
  expect(rendered.text).toContain(letter.url);
  expect(rendered.text).toContain('30');
  expect(rendered.html).toContain('href="https://app.example/reset-password#abc?&lt;x&gt;"');
  expect(rendered.html).not.toContain('Acme <Teams>');
  expect(rendered.html).toContain('Acme &lt;Teams&gt;');
});

it('declines Russian minutes', () => {
  for (const [minutes, word] of [
    [1, 'минуту'],
    [2, 'минуты'],
    [5, 'минут'],
  ] as const) {
    expect(passwordResetLetter('ru', { ...letter, ttlMinutes: minutes }).text).toContain(word);
  }
});
```

Adjust the exact escaping assertion to the existing `escapeHtml` behavior after reading `templates/html.ts`; the test must prove both URL and product name are escaped.

- [ ] **Step 2: Write the failing changed-notice tests**

In `password-changed.spec.ts` write tests that render both locales and assert:

```ts
expect(rendered.text).toContain('2026-12-16 12:30 UTC');
expect(rendered.text).toContain('Chrome 143, macOS 15.2');
expect(rendered.text).toContain(securityUrl);
expect(rendered.text).not.toContain('correct horse passphrase');
expect(rendered.text).not.toContain('A'.repeat(43));
expect(rendered.html).toContain('&lt;');
```

Also render with `device: null` and assert no empty device line remains.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm --filter @app/api exec vitest run src/core/mail/templates/password-reset.spec.ts src/core/mail/templates/password-changed.spec.ts`  
Expected: FAIL because the template modules do not exist.

- [ ] **Step 4: Implement the copy interfaces and dictionaries**

`password-reset.copy.ts` holds interface `PasswordResetCopy` with `subject`, `intro`, `button`, `expiry(minutes)`, `ignore`, `manual`. `password-changed.copy.ts` holds `PasswordChangedCopy` with `subject`, `intro`, `when(when)`, `device(device)`, `notYou`, `button`, `manual`. The English and Russian files export factory functions taking `productName`, following `messages/en/sign-in-link.ts` and `messages/en/two-factor-notice.ts`. Copy must say the link works once and expires; the notice must say what changed, when, from what device when known, and what to do if it was not the recipient. No token, password or recipient address appears in copy.

- [ ] **Step 5: Implement the two templates**

Follow `sign-in-link.ts` and `two-factor-notice.ts`: same content in plain text and HTML, escaped URL/product/copy, logo lockup, manual URL footer. The reset template has no code block. The changed notice uses the same layout shape as the two-factor notice.

- [ ] **Step 6: Run the tests and api checks**

Run:

```bash
pnpm --filter @app/api exec vitest run src/core/mail/templates/password-reset.spec.ts src/core/mail/templates/password-changed.spec.ts
pnpm --filter @app/api lint
pnpm --filter @app/api typecheck
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/core/mail
git commit -m "feat(UL-754): add password reset letters"
```

---

### Task 4: Shared password policy service

**Files:**

- Create: `apps/api/src/modules/auth/password-policy.service.ts`
- Create: `apps/api/src/modules/auth/password-policy.service.spec.ts`
- Modify: `apps/api/src/modules/auth/register/register.service.ts`
- Modify: `apps/api/src/modules/auth/register/register.service.spec.ts`
- Modify: `apps/api/src/modules/auth/auth.module.ts`

**Interfaces:**

- Consumes: `SettingsService`, `PasswordBreachService`, `fieldConflictIssue`, `errorMessage`.
- Produces:

```ts
@Injectable()
export class PasswordPolicyService {
  constructor(passwordBreach: PasswordBreachService, settings: SettingsService);
  /** Throws BadRequestException with validation.failed issues on password. */
  validate(password: string): Promise<void>;
}
```

`RegisterService` consumes `PasswordPolicyService` instead of enforcing the rules inline.

- [ ] **Step 1: Move the failing password-rule tests**

Create `password-policy.service.spec.ts` by moving/adapting the first three password-rule cases from `register.service.spec.ts`:

```ts
it('enforces a raised password minimum from settings, counting code points', ...)
it('skips the breach check when security.password_breach_check is false', ...)
it('rejects a blocked password on the password field', ...)
```

Assertions must keep the exact existing behavior: `auth.password_too_short` with `{ minimum }`; no breach lookup when length fails or the setting is off; `auth.password_compromised` on path `password` when blocked. Add one positive test that a valid unique passphrase resolves.

- [ ] **Step 2: Run the new spec to verify it fails**

Run: `pnpm --filter @app/api exec vitest run src/modules/auth/password-policy.service.spec.ts`  
Expected: FAIL because `PasswordPolicyService` does not exist.

- [ ] **Step 3: Implement `PasswordPolicyService`**

Move the exact lines 38–68 logic of the current `register.service.ts` into `validate(password)`. Keep the existing `ValidationErrorResponse` shape and messages. Use `settingsStub` in tests exactly as the register spec does.

- [ ] **Step 4: Refactor registration to consume it**

In `RegisterService` replace the inline length/breach block with `await this.passwordPolicy.validate(password)`. Replace constructor injection of `PasswordBreachService` and `SettingsService` with `PasswordPolicyService` if they are otherwise unused. Register `PasswordPolicyService` in `AuthModule` before `RegisterService`. In `register.service.spec.ts`, provide a mocked `PasswordPolicyService` (`validate` resolved by default) and keep the registration-specific tests for hashing, conflict and first-letter issuing.

- [ ] **Step 5: Run the affected unit tests**

Run:

```bash
pnpm --filter @app/api exec vitest run src/modules/auth/password-policy.service.spec.ts src/modules/auth/register/register.service.spec.ts
pnpm --filter @app/api typecheck
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/modules/auth/password-policy.service.ts apps/api/src/modules/auth/password-policy.service.spec.ts apps/api/src/modules/auth/register apps/api/src/modules/auth/auth.module.ts
git commit -m "refactor(UL-754): share the password policy"
```

---

### Task 5: PasswordResetRepository transactions

**Files:**

- Create: `apps/api/src/modules/auth/password-reset/password-reset.repository.ts`
- Create: `apps/api/src/modules/auth/password-reset/password-reset.repository.spec.ts`

**Interfaces:**

- Consumes: `PrismaService`, generated Prisma client from Task 2, `Locale` from contracts.
- Produces:

```ts
export interface ActivePasswordResetUser {
  id: string;
  email: string;
  locale: Locale | null;
}

export interface NewPasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  requestIp: string | null;
  requestUserAgent: string | null;
  expiresAt: Date;
}

export type PasswordResetConsumeOutcome =
  | {
      outcome: 'reset';
      userId: string;
      email: string;
      locale: Locale | null;
      tokenId: string;
      revokedSessionIds: string[];
    }
  | { outcome: 'invalid' };

@Injectable()
export class PasswordResetRepository {
  findActiveUserByEmail(email: string): Promise<ActivePasswordResetUser | null>;
  replaceLiveToken(token: NewPasswordResetToken, now: Date): Promise<boolean>;
  /** Cheap existence precheck only; consume remains the atomic authority. */
  hasToken(tokenHash: string): Promise<boolean>;
  consume(tokenHash: string, passwordHash: string): Promise<PasswordResetConsumeOutcome>;
}
```

Later tasks rely on these exact names; do not rename them.

- [ ] **Step 1: Write the failing repository unit tests**

Create `password-reset.repository.spec.ts` with mock-Prisma tests equivalent to:

```ts
it('finds only active users case-insensitively with a bound email parameter', async () => {
  const { repository, $queryRaw } = setup();
  $queryRaw.mockResolvedValue([{ id: USER_ID, email: 'Ada@example.com', locale: 'ru' }]);

  await expect(repository.findActiveUserByEmail('ADA@example.com')).resolves.toEqual({
    id: USER_ID,
    email: 'Ada@example.com',
    locale: 'ru',
  });
  expect($queryRaw).toHaveBeenCalledWith(
    expect.arrayContaining([expect.stringContaining('lower(email) = lower(')]),
    'ADA@example.com',
  );
});

it('does not store a token when the user row is deactivated or missing', async () => {
  const { repository, tx } = setupTransaction();
  tx.$queryRaw.mockResolvedValue([]);
  tx.passwordResetToken.create = vi.fn();

  await expect(repository.replaceLiveToken(tokenRow, NOW)).resolves.toBe(false);
  expect(tx.passwordResetToken.create).not.toHaveBeenCalled();
});

it('reports whether a token hash exists', async () => {
  const { repository, prisma } = setup();
  prisma.passwordResetToken.findUnique.mockResolvedValue({ id: TOKEN_ID });
  await expect(repository.hasToken('f'.repeat(64))).resolves.toBe(true);
  prisma.passwordResetToken.findUnique.mockResolvedValue(null);
  await expect(repository.hasToken('f'.repeat(64))).resolves.toBe(false);
});

it('returns invalid for an unknown token hash before any write', async () => {
  const { repository, tx } = setupTransaction();
  tx.passwordResetToken.findUnique.mockResolvedValue(null);

  await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
    outcome: 'invalid',
  });
  expect(tx.$queryRaw).not.toHaveBeenCalled();
  expect(tx.user.update).not.toHaveBeenCalled();
  expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
});
```

The exact mocks are the implementer's choice, but the transaction mock must invoke the callback with `tx`, as existing repository specs do. Do not try to unit-test lock ordering with a fake database; integration owns real SQL behavior.

- [ ] **Step 2: Run the repository spec to verify it fails**

Run: `pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.repository.spec.ts`  
Expected: FAIL because the repository module does not exist.

- [ ] **Step 3: Implement lookup and issue replacement**

`findActiveUserByEmail` follows `EmailLinkRepository.findActiveUserByEmail` exactly: one parameterized raw query on `lower(email)`, `deactivated_at IS NULL`, returning the stored email casing and locale.

`hasToken(tokenHash)` is a single `findUnique` by the unique hash returning whether a row exists. It is only a cost-saving precheck for confirm and must never be treated as proof the token is usable.

`replaceLiveToken(token, now)` opens `this.prisma.$transaction` itself and:

1. runs `SELECT id FROM users WHERE id = ${token.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
2. returns `false` when no row is locked;
3. supersedes every live reset token of the user with `supersededAt: now`;
4. deletes reset tokens expired for more than 24 hours (same retention shape as email verification/sign-in links);
5. creates the new row with `createdAt: now`;
6. returns `true`.

Keep the user-row lock before every token write. Do not read or write passwords here.

- [ ] **Step 4: Implement atomic consume**

`consume(tokenHash, passwordHash)` opens one transaction and:

1. finds the token by unique hash, selecting `id`, `userId`, `usedAt` and `user: { email, locale, deactivatedAt }`;
2. returns `{ outcome: 'invalid' }` for no row, a used row, or a deactivated user;
3. locks the user row with `SELECT id FROM users WHERE id = ... AND deactivated_at IS NULL FOR UPDATE` before any write, returning invalid when no active row is locked;
4. re-reads the token row after the lock and returns invalid if it became used;
5. marks it used through one conditional raw update:

```sql
UPDATE password_reset_tokens SET used_at = clock_timestamp()
WHERE id = $1::uuid AND used_at IS NULL AND superseded_at IS NULL
  AND expires_at > clock_timestamp()
RETURNING id
```

6. returns invalid when the conditional update returns no row (expired, superseded, or the parallel loser);
7. writes `password_hash` and first-time `email_verified_at` with one parameterized update equivalent to:

```sql
UPDATE users
SET password_hash = $2,
    email_verified_at = COALESCE(email_verified_at, clock_timestamp())
WHERE id = $1::uuid
```

8. revokes sessions with `tx.session.updateManyAndReturn({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } }, data: { revokedAt: new Date() }, select: { id: true } })`;
9. deletes unfinished challenges with `tx.twoFactorLoginChallenge.deleteMany({ where: { userId, consumedAt: null } })`;
10. returns `{ outcome: 'reset', userId, email, locale, tokenId, revokedSessionIds }`.

Do not touch `totpSecretEncrypted`, `totpEnabledAt`, `totpLastStep`, `totpGeneration`, backup codes, passkeys or external accounts. Do not create a session.

- [ ] **Step 5: Run unit tests and typecheck**

Run:

```bash
pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.repository.spec.ts
pnpm --filter @app/api typecheck
```

Expected: PASS. The transaction's real lock/expiry/session behavior remains unproven until Task 8; do not mark Task 8 complete here.

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/modules/auth/password-reset/password-reset.repository.ts apps/api/src/modules/auth/password-reset/password-reset.repository.spec.ts
git commit -m "feat(UL-754): add password reset token repository"
```

---

### Task 6: PasswordResetService rules, mail and socket cleanup

**Files:**

- Create: `apps/api/src/modules/auth/password-reset/password-reset.service.ts`
- Create: `apps/api/src/modules/auth/password-reset/password-reset.service.spec.ts`

**Interfaces:**

- Consumes: `PasswordResetRepository` from Task 5; `PasswordPolicyService` from Task 4; `passwordResetLetter`/`passwordChangedLetter` from Task 3; `generateLinkToken`/`hashLinkToken` from `../email-link/email-link.secrets.js`; `SessionSockets`; `parseUserAgent` from `../session/session-issuer.js`.
- Produces:

```ts
export const PASSWORD_RESET_LIMITS = { minRequestMs: 400 } as const;

export interface PasswordResetContext {
  ip: string;
  userAgent?: string;
  acceptLanguage?: string;
}

export interface PasswordResetUser {
  id: string;
  email: string;
  locale: Locale | null;
}

@Injectable()
export class PasswordResetService {
  request(
    body: PasswordResetRequest,
    context: PasswordResetContext,
  ): Promise<PasswordResetRequestResponse>;

  /** Reusable by UL-568; no public rate limit or email lookup here. */
  issueForUser(user: PasswordResetUser, context: PasswordResetContext): Promise<boolean>;

  confirm(
    body: PasswordResetConfirmRequest,
    context: PasswordResetContext,
  ): Promise<PasswordResetConfirmResponse>;
}
```

Constructor injection order is `(repository, mail, limiter, config, settings, passwordPolicy, @Optional() sockets?)`, with the concrete types already named above. `SessionSockets` is optional only because auth unit modules can omit the global realtime module, exactly as in `TwoFactorService`.

- [ ] **Step 1: Write the failing service tests**

Create `password-reset.service.spec.ts` with a plain mock-repository/mail/limiter/settings setup. Include these cases, with assertions at least as specific as shown:

```ts
it('answers 503 before touching rate limits when mail is disabled', async () => {
  mail.enabled = false;
  await expect(service.request({ email: 'ada@example.com' }, context)).rejects.toMatchObject({
    status: 503,
    response: expect.objectContaining({ code: 'auth.password_reset_unavailable' }),
  });
  expect(limiter.consume).not.toHaveBeenCalled();
});

it('rate-limits the normalized address and client ip and returns the configured TTL', async () => {
  vi.useFakeTimers();
  const pending = service.request({ email: ' Ada@Example.com ' }, context);
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toEqual({ expiresInMinutes: 30 });
  expect(limiter.consume).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({
        scope: expect.stringContaining('password-reset:request:email'),
        subject: 'ada@example.com',
      }),
      expect.objectContaining({
        scope: expect.stringContaining('password-reset:request:ip'),
        subject: '127.0.0.1',
      }),
    ]),
  );
  vi.useRealTimers();
});

it('stores only the token hash and sends the token only in the fragment link', async () => {
  repository.replaceLiveToken.mockResolvedValue(true);
  await expect(service.issueForUser(user, context)).resolves.toBe(true);
  const stored = repository.replaceLiveToken.mock.calls[0]![0];
  expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(mail.send).toHaveBeenCalledWith(
    'password-reset',
    expect.objectContaining({
      to: user.email,
      text: expect.stringMatching(/\/reset-password#[A-Za-z0-9_-]{43}/),
      idempotencyKey: `password-reset/${stored.id}`,
    }),
  );
  const sent = mail.send.mock.calls[0]![1];
  const token = /#([A-Za-z0-9_-]{43})/.exec(sent.text)![1];
  expect(stored.tokenHash).not.toContain(token);
});

it('maps every failed consume to the uniform 410', async () => {
  repository.hasToken.mockResolvedValue(true);
  repository.consume.mockResolvedValue({ outcome: 'invalid' });
  await expect(service.confirm(validConfirm, context)).rejects.toMatchObject({
    status: 410,
    response: expect.objectContaining({ code: 'auth.password_reset_invalid' }),
  });
});

it('disconnects every revoked session and sends a notice without secrets', async () => {
  repository.hasToken.mockResolvedValue(true);
  repository.consume.mockResolvedValue(resetOutcome);
  await expect(service.confirm(validConfirm, context)).resolves.toEqual({
    status: 'password_reset',
  });
  for (const sessionId of resetOutcome.revokedSessionIds) {
    expect(sockets.disconnectSession).toHaveBeenCalledWith(sessionId);
  }
  await vi.waitFor(() =>
    expect(mail.send).toHaveBeenCalledWith('password-changed', expect.anything()),
  );
  const notice = mail.send.mock.calls.find(([kind]) => kind === 'password-changed')![1];
  expect(notice.text).not.toContain(validConfirm.password);
  expect(notice.text).not.toContain(validConfirm.token);
});
```

Add rate-limit body tests for both request and confirm: `retryAfterSeconds` is ceil-ed, at least 1, and codes are exactly the contract codes. Test `confirm` validates through `PasswordPolicyService` before hashing/consuming when the token row exists, and that an unknown token produces 410 without calling `passwordPolicy.validate` or `repository.consume`.

- [ ] **Step 2: Run the service spec to verify it fails**

Run: `pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.service.spec.ts`  
Expected: FAIL because the service does not exist.

- [ ] **Step 3: Implement request issuing**

In `PasswordResetService.request`:

1. if `!mail.enabled`, throw `apiError(503, 'auth.password_reset_unavailable')`;
2. read `started = Date.now()`;
3. consume `requestPerEmail` buckets for `email.trim().toLowerCase()` plus `requestPerIp` buckets for `context.ip`; scope prefixes exactly `password-reset:request:email` and `password-reset:request:ip`, with `:${windowMs}` appended as email-link does;
4. on refusal throw a `HttpException` 429 whose body matches `PasswordResetRateLimitResponseSchema` and code `auth.too_many_password_reset_requests`;
5. start a private `issueAndSend(email, context)` with `void ...catch(() => logger.warn('Password reset could not be issued'))`;
6. pad to at least `PASSWORD_RESET_LIMITS.minRequestMs`;
7. return `{ expiresInMinutes: settings.get('access.password_reset_ttl_minutes') }`.

`issueAndSend` looks up `repository.findActiveUserByEmail(email)` and does nothing for no active user; otherwise delegates to `issueForUser`.

- [ ] **Step 4: Implement reusable issuing**

`issueForUser(user, context)`:

1. throws the same 503 when mail is disabled;
2. creates `id = randomUUIDv7()`, `token = generateLinkToken()`, expiry from the TTL setting;
3. calls `replaceLiveToken` with `hashLinkToken(token)`, truncated user agent (512 chars), ip or null;
4. returns `false` when the repository refuses a deactivated/missing user;
5. logs only `Password reset issued user=<id> token=<token row id>`;
6. renders `passwordResetLetter(letterLocale(user.locale, context.acceptLanguage), ...)` with `${origin}/reset-password#${token}`, logo and product name exactly as sign-in-link does;
7. sends kind `password-reset` to `user.email`, idempotency key `password-reset/${id}`;
8. returns the boolean from `MailService.send`.

- [ ] **Step 5: Implement confirm**

`confirm(body, context)`:

1. consumes `confirmPerIp` buckets under scope prefix `password-reset:confirm:ip`; refusal uses `auth.too_many_password_reset_attempts` and the same retry body shape;
2. computes `tokenHash = hashLinkToken(body.token)` and first calls `repository.hasToken(tokenHash)`; when false, throws the same uniform `410 auth.password_reset_invalid` before password validation or Argon2 hashing. This is only a cost-saving precheck for random unknown tokens;
3. `await passwordPolicy.validate(body.password)`;
4. hashes with `hash(body.password, { type: argon2id })`;
5. calls `repository.consume(tokenHash, passwordHash)`;
6. invalid outcome: `throw apiError(410, 'auth.password_reset_invalid')`;
7. after the commit loops `for (const sessionId of outcome.revokedSessionIds) this.sockets?.disconnectSession(sessionId)`;
8. logs only user/token ids;
9. starts best-effort notice sending with `void ...catch(...)`; a notice failure never fails the reset;
10. returns `{ status: 'password_reset' }`.

For the notice, parse `context.userAgent` with `parseUserAgent`, join known browser/OS as the two-factor notice does, format UTC as `` `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC` ``, use `securityUrl: ${origin}/settings/security`, locale `letterLocale(outcome.locale, context.acceptLanguage)`, kind `password-changed`, and a fresh `password-changed/${randomUUIDv7()}` idempotency key.

- [ ] **Step 6: Run service tests and static checks**

Run:

```bash
pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.service.spec.ts
pnpm --filter @app/api lint
pnpm --filter @app/api typecheck
```

Expected: PASS. Watch especially for unhandled promise warnings around the fire-and-forget notice in tests.

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/modules/auth/password-reset/password-reset.service.ts apps/api/src/modules/auth/password-reset/password-reset.service.spec.ts
git commit -m "feat(UL-754): implement password reset service"
```

---

### Task 7: Public controller, module wiring, OpenAPI and generated clients

**Files:**

- Create: `apps/api/src/modules/auth/password-reset/password-reset.controller.ts`
- Create: `apps/api/src/modules/auth/password-reset/password-reset.openapi.spec.ts`
- Modify: `apps/api/src/modules/auth/auth.module.ts`
- Modify every existing AuthModule HTTP/OpenAPI spec that overrides repositories:
  - `apps/api/src/modules/auth/login/login.openapi.spec.ts`
  - `apps/api/src/modules/auth/refresh/refresh.openapi.spec.ts`
  - `apps/api/src/modules/auth/register/register.openapi.spec.ts`
  - `apps/api/test/auth/email-verification.e2e-spec.ts`
  - `apps/api/test/auth/github.e2e-spec.ts`
  - `apps/api/test/auth/login.e2e-spec.ts`
  - `apps/api/test/auth/register.e2e-spec.ts`
  - `apps/api/test/auth/sessions.e2e-spec.ts`
- Generated: `apps/web/src/shared/api/generated/**`

**Interfaces:**

- Consumes: `PasswordResetService` from Task 6 and contract schemas from Task 1.
- Produces public routes:
  - `POST /api/auth/password-reset/request`, operationId `Auth_requestPasswordReset`, success 202
  - `POST /api/auth/password-reset/confirm`, operationId `Auth_confirmPasswordReset`, success 200
  - generated web hooks `useAuthRequestPasswordReset` and `useAuthConfirmPasswordReset`

- [ ] **Step 1: Write the failing OpenAPI spec**

Create `password-reset.openapi.spec.ts` following `register.openapi.spec.ts`. It must boot `AuthModule` with repository overrides and assert:

```ts
const request = document.paths['/api/auth/password-reset/request']?.post;
expect(request).toMatchObject({
  operationId: 'Auth_requestPasswordReset',
  responses: expect.objectContaining({
    '202': expect.anything(),
    '400': expect.anything(),
    '429': expect.anything(),
    '503': expect.anything(),
  }),
});
const confirm = document.paths['/api/auth/password-reset/confirm']?.post;
expect(confirm).toMatchObject({
  operationId: 'Auth_confirmPasswordReset',
  responses: expect.objectContaining({
    '200': expect.anything(),
    '400': expect.anything(),
    '410': expect.anything(),
    '429': expect.anything(),
    '503': expect.anything(),
  }),
});
const confirmSchema = confirm?.requestBody?.content?.['application/json']?.schema;
expect(confirmSchema).toMatchObject({
  required: ['token', 'password', 'confirmPassword'],
  properties: {
    token: { writeOnly: true },
    password: { writeOnly: true, minLength: 15, maxLength: 128 },
    confirmPassword: { writeOnly: true },
  },
});
```

Adapt exact object-key types to the OpenAPI document type; do not weaken assertions to `toBeDefined()` only.

- [ ] **Step 2: Run the OpenAPI spec to verify it fails**

Run: `pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.openapi.spec.ts`  
Expected: FAIL because no controller/routes exist.

- [ ] **Step 3: Implement the controller**

`PasswordResetController` follows `EmailLinkController` shape:

- `@Controller('auth/password-reset')`
- both handlers `@Public()`
- request: `@Post('request')`, `@HttpCode(HttpStatus.ACCEPTED)`, validates `@Body({ schema: PasswordResetRequestSchema })`, returns `PasswordResetRequestResponse`
- confirm: `@Post('confirm')`, `@HttpCode(HttpStatus.OK)`, validates `PasswordResetConfirmRequestSchema`, returns `PasswordResetConfirmResponse`
- context contains only `{ ip, userAgent, acceptLanguage }`; no session client
- a local `withRetryAfter` helper parses errors with `PasswordResetRateLimitResponseSchema` and sets `Retry-After` exactly as email-link does
- `@ApiZodResponse` entries exactly matching the statuses in the spec: request 202/400/429/503; confirm 200/400/410/429/503. Use `ValidationErrorResponse` for 400 and `HttpErrorResponse` for 410/503.

The controller performs no password, token, Prisma or rate-limit logic itself.

- [ ] **Step 4: Wire AuthModule and the existing specs**

Add `PasswordResetController` to `controllers`, `PasswordResetService` and `PasswordResetRepository` to `providers`, and export `PasswordResetService` from `AuthModule` for UL-568. In every file listed above add:

```ts
.overrideProvider(PasswordResetRepository)
.useValue({})
```

before `.compile()`, with the corresponding import. Do not otherwise change those tests.

- [ ] **Step 5: Run api tests/typecheck**

Run:

```bash
pnpm --filter @app/api exec vitest run src/modules/auth/password-reset/password-reset.openapi.spec.ts src/modules/auth/login/login.openapi.spec.ts src/modules/auth/refresh/refresh.openapi.spec.ts src/modules/auth/register/register.openapi.spec.ts
pnpm --filter @app/api test
pnpm --filter @app/api typecheck
```

Expected: PASS. If an unrelated AuthModule e2e spec now fails dependency resolution, it missed the override required in Step 4; fix that spec the same way.

- [ ] **Step 6: Generate the web client**

Run:

```bash
pnpm --filter @app/contracts build
pnpm gen:api
pnpm check:api
```

Expected: PASS. Confirm `apps/web/src/shared/api/generated/api.ts` contains `useAuthRequestPasswordReset` and `useAuthConfirmPasswordReset`, and `api.msw.ts` contains their handlers. Never edit those files manually.

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/modules/auth apps/api/test/auth apps/web/src/shared/api/generated
git commit -m "feat(UL-754): expose password reset endpoints"
```

---

### Task 8: API integration proof on real Postgres, Redis and two replicas

**Files:**

- Create: `apps/api/test/integration/password-reset.int-spec.ts`

**Interfaces:**

- Consumes: public routes from Task 7, `useStand`, `createMailbox`, `SessionIssuer`-style login flow, `encryptTotpSecret`/`totpAt` test helpers.
- Produces: no production interface; this task is the integration proof required before web work is trusted.

- [ ] **Step 1: Create the integration spec harness**

Mirror the top of `email-link.int-spec.ts`:

- `useStand({ instances: ['test-api-1', 'test-api-2'] })` so the Redis Streams realtime adapter is active; socket revocation across replicas is part of this feature
- capture letters through `createMailbox()` and `vi.spyOn(LogMailTransport.prototype, 'send')`
- capture `Logger.prototype.log/warn/error` into `logged`
- spy `PasswordBreachService.prototype.isBlocked` and resolve `false` so tests never call the external breach service
- helpers `post`, `createUser`, `requestResetLetter`, `tokenOf`, `confirmToken`, and the small `closedByServer(socket)` / `expectStillConnected(socket)` helpers copied from `account-sessions.int-spec.ts`
- constants `INITIAL_PASSWORD`, `NEW_PASSWORD`, both at least 15 characters and unique enough that tests can assert they never appear in logs or notices

`tokenOf(letter)` must extract exactly `/reset-password#([A-Za-z0-9_-]{43})` from the plain-text part and throw if absent. Add an `afterEach` privacy assertion:

```ts
for (const line of logged) {
  expect(line).not.toMatch(/@example\.com/i);
  expect(line).not.toContain(NEW_PASSWORD);
  expect(line).not.toContain(INITIAL_PASSWORD);
  for (const letter of letters) {
    const token = /\/reset-password#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
    if (token) expect(line).not.toContain(token);
  }
}
```

- [ ] **Step 2: Write uniformity and storage tests**

Write and run these tests:

```ts
it('answers the same for registered, unknown and differently cased addresses, and stores only a hash', ...)
it('sends no letter to a deactivated account while keeping the same 202', ...)
it('rejects malformed bodies by the contract', ...)
```

Required assertions for the first test:

- unknown and known responses are both 202 and byte-equivalent JSON `{ expiresInMinutes: 30 }`;
- each measured response time is at least 390 ms;
- exactly one letter arrives, addressed to the stored account casing;
- its link has the token in `#`, never in `?`;
- the database row's `tokenHash` matches `/^[0-9a-f]{64}$/`, differs from the raw token, stores request ip and the explicit test `user-agent` header (pass one, e.g. `password-reset-integration-test`) and has `expiresAt - createdAt = 30 * 60_000`.

For malformed input include invalid email, missing email, wrong token length and mismatched passwords; all are `400 validation.failed`.

- [ ] **Step 3: Write the end-to-end security test**

Test name: `'replaces the password, verifies no already-verified address again, revokes every session and notifies without secrets'`.

Arrange/act/assert at least:

1. create a verified user with an Argon2id hash of `INITIAL_PASSWORD`, one passkey row and one external account row;
2. log in twice through `/api/auth/login`; mark one session row `client: 'ANDROID'` directly in Prisma;
3. connect the first session's socket to instance 1 and arm `closedByServer` before the reset;
4. request the reset letter on instance 1 and confirm it on instance 0 with `NEW_PASSWORD` (the disconnect must cross replicas);
5. response is `200 { status: 'password_reset' }`;
6. `argon2.verify(user.passwordHash, NEW_PASSWORD)` is true and `verify(..., INITIAL_PASSWORD)` false;
7. both sessions have `revokedAt` set; `/auth/me` with an old access token is 401; `/auth/refresh` with an old cookie is 401;
8. the open socket receives `io server disconnect`;
9. passkey and external-account counts are unchanged;
10. old-password login is refused, new-password login succeeds;
11. a second letter of kind `password-changed` arrives; neither it nor logs contain token, passwords or recipient address.

If the notice is fire-and-forget, wait with the mailbox helper, never with a fixed sleep.

- [ ] **Step 4: Write passwordless/unverified and 2FA tests**

Write:

```ts
it('lets a passwordless unverified account set a password and verifies its address', ...)
it('preserves two-factor authentication and recovery codes, deletes unfinished challenges and still challenges a platform admin', ...)
```

First test assertions: initial `passwordHash` is exactly `'!'`; after confirm it starts `$argon2id$`; `emailVerifiedAt` changes from null to a date; new-password login succeeds.

Second test arrangement/assertions:

- user has `platformRole: 'PLATFORM_ADMIN'`, encrypted enabled TOTP secret, and at least one backup-code row;
- a login with the old password produces a 401 challenge and leaves a `twoFactorLoginChallenge` row unfinished;
- after reset, backup-code count and the user's `totpSecretEncrypted`/`totpEnabledAt`/`totpGeneration` are unchanged;
- the unfinished challenge count becomes zero;
- login with the new password returns 401 `auth.two_factor_required` and creates no session;
- completing `/auth/login/two-factor` with the current TOTP returns 200 and creates exactly one session.

- [ ] **Step 5: Write token lifecycle and race tests**

Write:

```ts
it('uses one token once and then answers the uniform 410', ...)
it('supersedes the previous token when a new letter is requested', ...)
it('refuses an expired token with the same uniform 410', ...)
it('lets exactly one of two parallel confirms succeed', ...)
```

Required details:

- unknown token, expired token, used token and superseded token all have status 410 and body code `auth.password_reset_invalid`;
- superseding is cross-replica: request first on instance 0, second on instance 1, confirm the first token fails and the second succeeds;
- expiry is arranged by updating `expiresAt` in Prisma to the past, not by waiting 30 minutes;
- parallel confirm sends the same valid token to both api instances with `Promise.all`; sorted statuses are `[200, 410]`, exactly one token row has `usedAt`, and the password is the winning body password (use different valid passwords in the two requests so this is observable).

- [ ] **Step 6: Write rate-limit tests**

Write:

```ts
it('limits reset letters per normalized address across both replicas', ...)
it('limits reset letters per client across both replicas', ...)
it('limits confirm attempts per client across both replicas', ...)
```

Use parallelism to avoid waiting for many sequential 400 ms minimum responses:

- per-address: three parallel/sequential requests for variants of `nobody@example.com` across instances are 202; the next is 429 `auth.too_many_password_reset_requests`, `retryAfterSeconds > 800`, and `Retry-After` exactly matches the body;
- per-client: ten unique unknown addresses across instances are 202; the eleventh is 429;
- confirm: send 31 parallel confirm requests with distinct valid-format but unknown tokens; exactly 30 are 410 and one is 429 `auth.too_many_password_reset_attempts` with a numeric `Retry-After`. Because every token is unknown, the `hasToken` precheck from Tasks 5–6 must keep this test from spending Argon2 cost; do not weaken the test.

- [ ] **Step 7: Run the integration spec**

Run exactly:

```bash
pnpm services:up
pnpm --filter @app/contracts build
pnpm --filter @app/api generate
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test pnpm db:migrate
DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test \
REDIS_URL=redis://127.0.0.1:56379/1 S3_ENDPOINT=http://127.0.0.1:58333 \
pnpm --filter @app/api test:integration -- password-reset.int-spec.ts
```

Expected: PASS. If the passthrough file filter is not accepted by this Vitest version, run the whole `test:integration` command or the exact file path according to `vitest --help`; do not skip the spec.

- [ ] **Step 8: Commit**

```bash
git add apps/api/test/integration/password-reset.int-spec.ts
git commit -m "test(UL-754): cover password reset integration"
```

---

### Task 9: Web pages, forms, messages, routes and documentation

**Files:**

- Modify: `apps/web/src/_pages/auth/forgot-password/ui/forgot-password-page.tsx`
- Create: `apps/web/src/_pages/auth/forgot-password/ui/forgot-password-form.tsx`
- Create: `apps/web/src/_pages/auth/forgot-password/ui/forgot-password-form.test.tsx`
- Create: `apps/web/src/_pages/auth/forgot-password/ui/forgot-password-page.test.tsx` if composition is not covered in the form test
- Modify: `apps/web/src/_pages/auth/reset-password/ui/reset-password-page.tsx`
- Create: `apps/web/src/_pages/auth/reset-password/ui/reset-password-form.tsx`
- Create: `apps/web/src/_pages/auth/reset-password/ui/reset-password-form.test.tsx`
- Create: `apps/web/src/_pages/auth/reset-password/ui/reset-password-page.test.tsx`
- Create: `apps/web/src/_pages/auth/reset-password/model/reset-token.ts`
- Create: `apps/web/src/_pages/auth/reset-password/model/reset-token.test.ts`
- Create/Modify: `apps/web/src/_pages/auth/reset-password/model/messages.ts` if client validation text needs a local helper
- Modify: `apps/web/messages/en/auth.json`
- Modify: `apps/web/messages/ru/auth.json`
- Modify: `apps/web/src/shared/config/routes.ts`
- Modify: `apps/web/src/shared/config/routes.test.ts`
- Modify: `apps/web/src/_pages/placeholders.test.tsx`
- Modify: `apps/web/README.md`
- Modify: `docs/mail.md`

**Interfaces:**

- Consumes: generated hooks `useAuthRequestPasswordReset`/`useAuthConfirmPasswordReset` from Task 7; contract schemas/types from Task 1.
- Produces:

```ts
export function takeResetToken(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): string | undefined;

export function ForgotPasswordForm(props: {
  onSent(email: string, expiresInMinutes: number): void;
});

export function ResetPasswordForm(props: {
  token: string;
  onSuccess(): void;
  onInvalidLink(): void;
});
```

Exact component return types may be inferred; the prop names/types are the interface.

- [ ] **Step 1: Write the failing token-helper tests**

`reset-token.test.ts`:

```ts
it('returns a valid fragment token and removes the fragment while preserving path and query', () => {
  const replaceState = vi.fn();
  expect(
    takeResetToken(
      { hash: `#${'A'.repeat(43)}`, pathname: '/reset-password', search: '?from=mail' },
      { replaceState },
    ),
  ).toBe('A'.repeat(43));
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/reset-password?from=mail');
});

it('rejects a missing or malformed token but still removes a nonempty fragment', ...)
it('does not touch history when there was no fragment', ...)
```

Run it; expected FAIL because the helper does not exist. Implement it as the exact analogue of `takeLinkToken`, using `PASSWORD_RESET_TOKEN_PATTERN`. Run again; expected PASS.

- [ ] **Step 2: Write the forgot-password form tests**

Use `renderWithApi`, MSW `http.post('*/api/auth/password-reset/request', ...)`, `userEvent`, and English/Russian catalog assertions as in `register-form.test.tsx`. Cover at least:

1. valid submit trims the email, POSTs only `{ email }`, and shows the uniform sent state with the returned `expiresInMinutes`;
2. invalid email shows the localized field error and sends no request;
3. a 400 issue on `email` lands next to the field;
4. a 429 body shows the localized rate-limit alert;
5. a 503 `auth.password_reset_unavailable` shows the localized unavailable alert;
6. a network error shows `common.errors.network` and keeps the typed email;
7. the email input has an accessible label, `type=email`, autocomplete email, and the submit button is reachable by keyboard.

The success state may live in the page rather than the form; test the public behavior, not the state variable.

- [ ] **Step 3: Implement forgot-password page and form**

Replace the placeholder with the existing auth-card visual pattern (brand mark, product name from `@app/config/product`, centered 400px card). Keep the form inside this page slice; do not create a feature slice for a single-use form and do not cross-import `email-link` or `register` internals.

Behavior:

- form validation uses `zodResolver(PasswordResetRequestSchema)`;
- success response calls `onSent(values.email, response.expiresInMinutes)`;
- page then shows the same “check your email” state regardless of whether the account exists, with a link back to login;
- API field issues use `getApiIssues`/`useApiErrorText`; unrecognized API failures and network failures produce alerts without losing input;
- all strings come from new nested keys under `auth.forgotPassword` in both dictionaries.

The exact copy is the implementer's choice within the spec, but keys must cover at least `title`, `subtitle`, `submit`, `successTitle`, `successText`, `backToLogin`, `failed`.

- [ ] **Step 4: Write the reset-password form/page tests**

`reset-password-form.test.tsx` and `reset-password-page.test.tsx` cover:

1. password shorter than the contract floor and mismatched confirmation show localized field errors and send nothing;
2. valid input POSTs `{ token, password, confirmPassword }` to `/api/auth/password-reset/confirm`;
3. server `auth.password_too_short` or `auth.password_compromised` issues land on password; `auth.passwords_mismatch` lands on confirmation;
4. status 410/code `auth.password_reset_invalid` switches the page to the dead-link state and offers a link to `/forgot-password`;
5. success shows the confirmation state and a link/button to login; it does not sign the user in or write auth storage;
6. both password fields have labels, `autoComplete="new-password"`, independent visibility buttons with accessible names, and keyboard focus order;
7. the fragment is absent from `window.location` after the page hydrates;
8. missing/malformed token renders the same dead-link state without a POST;
9. 429 and network failures render alerts while preserving typed passwords.

Use fake fragment/history setup in jsdom carefully; reset `window.history` after each test.

- [ ] **Step 5: Implement reset-password page and form**

Page state shape may follow email-link:

```ts
type ResetLinkState =
  { status: 'reading' } | { status: 'missing' } | { status: 'ready'; token: string };
```

Use a StrictMode-safe ref, read `takeResetToken(window.location, window.history)` once after hydration, show a spinner while reading, and render the dead-link state for missing/malformed/410. On success replace the form with a success panel and a link to `routes.login()`; do not use `router.push` automatically. Implement the form with the contract schema and the same error-mapping rules as registration. Password visibility button code may be copied locally from registration because slices cannot cross-import; do not create a shared kit component in this ticket.

Message keys under `auth.resetPassword` must cover at least `title`, `subtitle`, `password`, `confirmPassword`, `submit`, `successTitle`, `successText`, `signIn`, `invalidTitle`, `invalidText`, `requestNew`, `failed`; reuse shared `auth.fields`/`auth.validation` entries where they already exist.

- [ ] **Step 6: Remove the query-token route and placeholder coverage**

In `routes.ts` change the builder to exactly:

```ts
resetPassword: () => '/reset-password',
```

Update `routes.test.ts` so `routes.resetPassword()` is `/reset-password` and there is no token-bearing query expectation. Remove `ResetPasswordPage` from `apps/web/src/_pages/placeholders.test.tsx` and its import. If `ForgotPasswordPage` is still listed there, remove it too because it is no longer a stub.

- [ ] **Step 7: Update documentation**

In `apps/web/README.md` replace the two stub rows: `/forgot-password` is a real guest page using `useAuthRequestPasswordReset`; `/reset-password#…` is a real guest page using `useAuthConfirmPasswordReset` and the fragment token. Do not document `/reset-password?token=…`.

In `docs/mail.md` add a password-reset section covering: uniform 202/timing, active-account-only delivery, unverified/passwordless behavior, token hash/TTL/superseding/single use, fragment URL, settings keys and defaults, session/challenge revocation, preserved 2FA, post-reset notice, rate limits and privacy. Follow the existing UL-158/UL-458 section style and keep it concise.

- [ ] **Step 8: Run web tests and static checks**

Run:

```bash
pnpm --filter @app/web exec vitest run \
  src/_pages/auth/forgot-password src/_pages/auth/reset-password src/shared/config/routes.test.ts src/_pages/placeholders.test.tsx
pnpm --filter @app/web test
pnpm --filter @app/web typecheck
pnpm --filter @app/web lint
pnpm --filter @app/web lint:fsd
```

Expected: PASS. Manually inspect light/dark theme and 390px width in the browser if a dev server is available; the browser automation part is pinned in Task 10 either way.

- [ ] **Step 9: Commit**

```bash
git add apps/web/src/_pages/auth apps/web/src/_pages/placeholders.test.tsx apps/web/src/shared/config apps/web/messages apps/web/README.md docs/mail.md
git commit -m "feat(UL-754): implement password reset pages"
```

---

### Task 10: Browser tests through Mailpit

**Files:**

- Create: `e2e/tests/password-reset.spec.ts`
- Modify: `e2e/support/mailpit.ts`
- Modify: `e2e/support/rate-limits.ts`
- Create: `e2e/support/fresh-user.ts`
- Modify: `e2e/tests/email-sign-in.spec.ts` only to consume the extracted helpers

**Interfaces:**

- Consumes: real api/web/Mailpit stand and generated UI text keys.
- Produces:
  - `passwordResetLinkOf(email): Promise<string>` from `support/mailpit.ts`
  - `resetPasswordResetQuota(): Promise<void>` deleting `ratelimit:password-reset:*` keys in the e2e Redis database
  - `registerFreshUser(request, prefix?)`, `confirmEmail(request, email)`, `enableTwoFactor(request, user)` from `support/fresh-user.ts`; `enableTwoFactor` still returns the first recovery code

- [ ] **Step 1: Extract shared fresh-account helpers**

Move the existing `registerFreshUser`, `confirmEmail` and `enableTwoFactor` implementations from `email-sign-in.spec.ts` into `e2e/support/fresh-user.ts` without behavior changes. Give `registerFreshUser` an optional lowercase prefix so password-reset users are distinct (`pwr`); default keeps the email-sign-in shape. Update `email-sign-in.spec.ts` imports and remove its local copies. Run typecheck before continuing:

Run: `pnpm --filter @app/e2e typecheck` if the package name is `@app/e2e`, otherwise `pnpm --filter e2e typecheck` or `pnpm --dir e2e typecheck` according to `e2e/package.json` name. Expected PASS.

- [ ] **Step 2: Extend Mailpit and Redis helpers**

Add to `mailpit.ts`:

```ts
/** The newest password-reset link sent to `email`, as a path with its secret hash fragment. */
export async function passwordResetLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/reset-password');
}
```

Add `resetPasswordResetQuota` to `rate-limits.ts` using the existing private `deleteCounters` helper and pattern `ratelimit:password-reset:*`.

- [ ] **Step 3: Write the primary browser reset test**

Create `password-reset.spec.ts` with guest storage state and a `beforeEach` that awaits `resetPasswordResetQuota()`. Test `'resets a forgotten password through the emailed link'`:

1. register a fresh user through the api and wait for the registration letter first (avoids concurrent cold-Mailpit SMTP handshakes);
2. from `/login`, follow the forgot-password link, using the same retry-until-hydrated click pattern as `requestSignInLetter` because the login page loads passkey sign-in asynchronously; submit the email through the real form and assert the uniform sent state;
3. open `await passwordResetLinkOf(email)`;
4. once the form is visible, assert `expect(page.url()).not.toContain('#')` and no token appears in the visible URL;
5. fill password and confirmation, submit, assert the success confirmation;
6. follow the explicit sign-in link and sign in with the new password; assert the fresh user reaches `/workspaces/create` and the user menu is visible;
7. through the api request context assert old-password login answers 401.

Use `t(...)` for every accessible name and no hard-coded user-visible copy.

- [ ] **Step 4: Write the 2FA browser test**

Test `'keeps two-factor authentication required after a password reset'`:

1. register and confirm a fresh user; enable TOTP through the api helper and keep its first recovery code;
2. reset the password through the real forgot/reset pages as in Step 3;
3. sign in with the new password;
4. assert the two-factor code field is visible and the user menu is not;
5. enter the recovery code, submit, and assert `/workspaces/create` plus the user menu.

This is the ticket's required browser 2FA scenario.

- [ ] **Step 5: Write the mobile/dark/keyboard smoke test**

Test `'keeps the recovery form usable in dark theme at mobile width'`:

1. `page.setViewportSize({ width: 390, height: 844 })` before navigation;
2. open `/forgot-password`, switch Color theme → Dark as `email-sign-in.spec.ts` does;
3. assert heading, labeled email input and submit button are visible without horizontal scrolling (`document.documentElement.scrollWidth <= 390` is an acceptable assertion);
4. focus the email field, press Tab, assert focus lands on the submit button or the next visible form control in the intended order;
5. submit a well-formed unique address (it need not belong to an account, because the success state is uniform) with Enter and assert the uniform sent state.

Do not turn this into a screenshot test; it is an accessibility/layout smoke test.

- [ ] **Step 6: Run browser tests**

Run: `pnpm e2e`  
Expected: PASS, including the pre-existing suite. If the full suite is too long for the current iteration, first run `pnpm --dir e2e exec playwright test tests/password-reset.spec.ts` only with the stand running, but before completion run the required full command once.

- [ ] **Step 7: Commit**

```bash
git add e2e
git commit -m "test(UL-754): cover password reset in browser"
```

---

### Task 11: Final verification and diff review

**Files:**

- Modify: any file needed only to fix verification failures; no planned new interface.

- [ ] **Step 1: Run the full required checks**

Run:

```bash
pnpm check:all
```

Expected: PASS. If integration services or browser dependencies are unavailable in the execution environment, run every package-level check that is available and report exactly which external-service check was not run; do not claim it passed.

- [ ] **Step 2: Re-run the security-focused tests after any fix**

At minimum run:

```bash
pnpm --filter @app/contracts test
pnpm --filter @app/api test
pnpm --filter @app/web test
pnpm --filter @app/web lint:fsd
```

Re-run `password-reset.int-spec.ts` and `password-reset.spec.ts` whenever their production code changed after their first green run.

- [ ] **Step 3: Review the complete diff against the ticket**

Read `git diff origin/main...HEAD` and check explicitly:

- no raw token/password/email logging;
- token is never put in a query string;
- 2FA/passkeys/external accounts are not wiped;
- no generated file was hand-edited;
- no `pnpm gen:mobile` step or nonexistent script was added;
- both message dictionaries and both docs were updated;
- no unrelated formatting or files.

Fix any violation in a small follow-up commit.

- [ ] **Step 4: Prepare the PR but do not merge**

Use title `feat(auth): password reset by email link (UL-754)`. In the PR body include the mechanism summary, tests run, security/privacy checklist, and plainly list anything not checked. Do not merge or enqueue without the human partner's explicit instruction.
