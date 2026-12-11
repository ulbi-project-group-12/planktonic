# Android app

Native Android client: Jetpack Compose, Hilt, Room, Gradle Kotlin DSL with a version catalog. The
app skeleton (UL-510) holds the three environments, the light and dark themes, English and Russian,
the launcher icon and the "update the app" gate; the generated API client is UL-491. Sign-in and the
feature screens arrive with the later phase A tickets.

## Machine requirements

- **JDK 17 or newer**. Android Studio's bundled JBR works: on a Mac with Android Studio in
  `/Applications` and no `JAVA_HOME`, the Makefile uses it. Elsewhere set `JAVA_HOME`.
- **Android SDK** with the `android-37.1` platform and build tools 36.0.0
  (`sdkmanager "platforms;android-37.1" "build-tools;36.0.0"`, or Android Studio → SDK Manager). The
  Makefile looks in `$ANDROID_HOME`, else `~/Library/Android/sdk`, and writes the git-ignored
  `local.properties` for Gradle.
- Gradle itself is not needed: the wrapper (`./gradlew`) downloads the pinned 9.9.2 distribution and
  checks its SHA-256.
- GNU Make for the commands below (macOS and Linux ship it).

No Google Play account or signing key is needed: the release build is unsigned for now.

## Run

```sh
pnpm android:run      # or: make -C apps/android run
```

One command: it starts an emulator when no device is connected (the first AVD from Android Studio's
Device Manager, or `AVD=<name>`), installs the debug build and opens it. The debug build is the
**dev** environment: it talks to the api from `pnpm dev` on this machine, which the emulator
reaches at `http://10.0.2.2:3001`. For a phone on the same network pass the machine's address:
`./gradlew :app:runDebug -PdevApiUrl=http://192.168.1.10:3001`.

## Environments

| Build type | Environment | Server                     | Application id       |
| ---------- | ----------- | -------------------------- | -------------------- |
| `debug`    | dev         | `http://10.0.2.2:3001`     | `app.<slug>.dev`     |
| `staging`  | staging     | `https://staging.<domain>` | `app.<slug>.staging` |
| `release`  | prod        | `https://app.<domain>`     | `app.<slug>`         |

The hosts match the iOS app and `docs/server-setup.md`. The domain is never in the repository: pass
`APP_DOMAIN=example.com` to make (`make build-staging APP_DOMAIN=example.com`), `-PappDomain=…` to
Gradle, or put `appDomain=…` in `~/.gradle/gradle.properties`. A staging or release build made
without it still builds (CI has no domain), and the app opens on a configuration error instead of
calling a guessed host. The staging build is signed with the debug key so it installs next to the
store app; the release build is unsigned until the store build ticket (UL-521).

Plain http is allowed only in the debug build (`src/debug/res/xml/network_security_config.xml`).

## App Links

The sign-in letter links to `https://<web origin>/login/link#<token>` (UL-513). The activity has an
`autoVerify` intent filter for that path on the build's own host: `app.<domain>` for release,
`staging.<domain>` for staging (from `appDomain`). The debug build and a build without a domain name
`app-links.invalid`, so no link reaches them; type the code from the letter instead.

Android verifies the host with `https://<host>/.well-known/assetlinks.json`, which the web app
serves from `ANDROID_CERT_SHA256` (UL-494): it must list the certificate that signed the installed
build (Play App Signing for store installs, the upload or debug key for side-loaded ones). Check it on
a device:

```bash
adb shell pm verify-app-links --re-verify app.<slug>.staging
adb shell pm get-app-links --user cur app.<slug>.staging
```

A link opened while the user is signed in is not spent: the app says so instead of switching accounts.
A `next` path the link was requested with (an invite) is kept for the signed-in screens as
`AuthViewModel.destination`.

## Architecture

- **Offline-first** ([guide](https://developer.android.com/topic/architecture/data-layer/offline-first)):
  Room (`data/local`) is the screens' source of truth. Repositories write the network's answers into
  Room; UI and view models never call the network. Room exports each schema version to
  `app/schemas` (committed): changing an entity means a new version and a migration.
- **Screens** observe a `Flow` turned into a `StateFlow` with `stateIn(…, WhileSubscribed(5_000))`
  and read it with `collectAsStateWithLifecycle()`.
- **Hilt** wires it together (`di/AppModule.kt`). Every request carries `X-Client: android` and
  `X-App-Version` (the `versionName`, kept `x.y.z`).
- **Minimum version** (UL-493): the app stores `GET /api/config/mobile` and any 426
  `app.update_required` answer in Room, and the root gate shows the update screen while the app is
  older than the stored minimum. Offline, the last known minimum still applies.
- **Session** (UL-511): the token pair is encrypted with an AES-GCM key kept in the Android
  Keystore (`auth/TokenStore.kt`; EncryptedSharedPreferences is deprecated, so no library), the
  profile (`GET /api/auth/me`) is cached in Room. Every request carries the access token; on a 401
  OkHttp's `Authenticator` refreshes once, and parallel 401s wait for that single refresh
  (`TokenRefresher`, a mutex) instead of sending the rotated refresh token again, which the server
  treats as reuse and answers by ending the session. The refresh call has its own client without
  the authenticator. Sign-out revokes the session (`POST /api/auth/logout`), then clears it locally,
  even offline.
- **GitHub sign-in** (UL-514): PKCE S256 over the api's native routes (UL-495). The app makes the
  verifier, `POST /api/auth/github/native/start` returns GitHub's address and the `state`, the page
  opens in a Custom Tab, and GitHub returns to `<scheme>:/oauth/github`
  (`auth/OAuthRedirectActivity.kt`). Only a redirect with the started `state` goes on to
  `native/complete`; the code is exchanged by the api, which holds the client secret. The verifier
  waits encrypted, so the flow survives the system stopping the app. Coming back without a redirect
  counts as cancelled. The scheme is `app.<slug>` with `.staging` / `.dev` like the application id;
  each server's `GITHUB_OAUTH_NATIVE_REDIRECT_URI` must be `<scheme>:/oauth/github`. The two routes
  are a hand-written Retrofit interface until `pnpm gen:mobile` regenerates the client.
- **Passkeys** (UL-533): Credential Manager (`androidx.credentials`, plus its Play services module for
  Android 13 and older) over the api's WebAuthn routes (UL-530). The api's options go to the prompt
  as they are and the prompt's JSON answer goes back as it is (`auth/Passkeys.kt`). Signing in uses
  a discoverable passkey, so no email is typed; adding one (signed-in home) re-authenticates with the
  password and the two-factor code when the account has them. A closed prompt says nothing.
  Needs the server's `PASSKEY_EXTRA_ORIGINS` to list `android:apk-key-hash:<base64url sha256 of the
signing certificate>` for each signing key, and the site's `assetlinks.json` (UL-494) to grant
  `get_login_creds` to the same fingerprints.
- **Google sign-in** (UL-529): Credential Manager's "Sign in with Google"
  (`GetSignInWithGoogleOption`, `com.google.android.libraries.identity.googleid`) with a single-use
  nonce from `POST /api/auth/google/nonce`; the ID token goes to `POST /api/auth/google` (UL-526).
  The sheet needs the **web** OAuth client id of the Google Cloud project, passed as
  `-PgoogleWebClientId=…` or `GOOGLE_WEB_CLIENT_ID` and never committed; a build without it has no
  Google button. The Android OAuth client (package name + SHA-1 of the signing key) only has to exist
  in the same project.
- **Apple sign-in** (UL-525): Apple has no Android SDK, so the app opens Apple's web authorization in
  a Custom Tab through the api's relay (`docs/apple-android.md`): `POST /api/auth/apple/android/start`
  with a PKCE challenge, Apple posts to the api, the api sends the browser to
  `<scheme>:/oauth/apple?code=…&state=…`, and `POST /api/auth/apple/android/complete` spends the code
  with the verifier. The server's `APPLE_SIGNIN_ANDROID_REDIRECT_URI` must be that address for the
  build (`app.<slug>:/oauth/apple` for release; an https App Link is not supported by the app yet).
  Without the server setup the button answers "not available". The relay's docs arrive with the
  api's UL-525 PR (`docs/apple-android.md`).
- **Theme**: light and dark after the system setting, colors from the web tokens
  (`ui/theme/Theme.kt`). **Strings**: English in `res/values`, Russian in `res/values-ru` (the only
  place under `apps/` where the Cyrillic guard allows Russian here); the app's language follows the
  system or the per-app language setting.
- **Icon and mark**: vector drawables drawn from the brand kit (the web's `BrandMark` outline and
  colors): an adaptive launcher icon with a themed (monochrome) layer, and `brand_mark` with a
  light and a dark variant.

## Build

From the repository root:

```sh
pnpm android:build
```

or `make -C apps/android build`. The debug APK lands in `app/build/outputs/apk/debug/`.
`make -C apps/android test` runs the unit tests (the API client and the app);
`make -C apps/android check` is what CI runs: the tests, all three build types and Android lint.

Without make (Windows), from this directory: `gradlew.bat :app:assembleDebug`. Android Studio can
open this directory as a project directly.

## Product name

The app never spells the product name. The launcher label and the application id (`app.<slug>`,
debug `app.<slug>.dev`) are read from `packages/config/product.ts` by `app/build.gradle.kts`, the
single source the `name-guard` check enforces. The Kotlin package is the neutral `app.mobile`.

## API client

The `:api` module holds the client generated by
[openapi-generator](https://openapi-generator.tech) (Kotlin, Retrofit, kotlinx.serialization) from
the API's OpenAPI document, the same document orval builds the web client from. Everything under
`api/src/main` and `api/.openapi-generator` is generated: never edit it by hand. Only
`api/build.gradle.kts`, `api/.openapi-generator-ignore` and `api/src/test` are written by hand. The
generated `ApiClient.kt` is excluded on purpose: it logs request bodies, tokens included.

```sh
pnpm gen:mobile                          # export the document, regenerate the Swift and Kotlin clients
pnpm check:mobile --platform android     # regenerate and fail if the committed client changed
make -C apps/android test                # unit tests: the client decodes packages/contracts/fixtures
```

The generator runs in Docker (an image pinned by digest in `scripts/gen-mobile.mjs`), so regenerating
needs Docker but no extra JDK setup. Regenerate after any API change and commit the result: the
`android` CI job runs the check and fails on a stale client.

## CI

The `android` job in `.github/workflows/ci.yml` runs the client check and `make -C apps/android check` on Ubuntu. It runs
only when a pull request touches `apps/android/`, the API source, `packages/contracts/`, the
product name or the workflow (`scripts/mobile-changed.mjs`), and on every push to `main`. It is not a required check.
