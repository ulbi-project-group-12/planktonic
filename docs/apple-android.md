# Sign in with Apple on Android (UL-525)

Apple has no Android SDK, so the app uses Apple's web authorization in a Custom Tab. With the
`name email` scopes Apple answers only by `response_mode=form_post`, and only to an https return
URL registered for the Services ID. It never posts to an app scheme. The api therefore relays:

1. The app makes a PKCE verifier and calls `POST /api/auth/apple/android/start {codeChallenge}`.
   It gets back `{authorizeUrl, state}` and opens `authorizeUrl` in a Custom Tab.
2. Apple posts `state`, `code`, `id_token` (and `user` on the first authorization) to
   `POST /api/auth/apple/android-callback`. The api spends the state and keeps Apple's answer for
   two minutes under a random one-time code. It then answers `302` to
   `APPLE_SIGNIN_ANDROID_REDIRECT_URI?code=…&state=…`, or `?error=cancelled|failed|invalid_state|unavailable`.
3. The app checks `state` and calls `POST /api/auth/apple/android/complete {code, codeVerifier}`
   with `X-Client: android`. The api checks the verifier against the challenge. It then verifies
   the identity token and nonce, and exchanges Apple's code with the same `redirect_uri`
   (`<APP_PUBLIC_URL>/api/auth/apple/android-callback`). The answer is the same as
   `POST /api/auth/apple`: a session, or the two-factor challenge.

Only the one-time code and the state appear in a URL, never the identity token or a session. An app
that intercepts the deep link has no verifier, so it cannot use the code.

Limit of a custom scheme: any app can register it, start its own flow and receive its own
deep link (RFC 8252 §8.6). PKCE stops interception of the real app's flow and login CSRF, but not an
app that impersonates ours end to end. Production should use a verified https App Link as
`APPLE_SIGNIN_ANDROID_REDIRECT_URI`. Chrome opens a scheme from a redirect only after a user gesture
(the Continue tap at Apple); check this on a device before release.

## Setup (for the lead)

- Apple Developer → Identifiers → the **Services ID** → Sign in with Apple → Configure:
  add the return URL `https://planktonic.app/api/auth/apple/android-callback`.
  It must equal `<APP_PUBLIC_URL>/api/auth/apple/android-callback` exactly, next to the web return URL.
- `APPLE_SIGNIN_ANDROID_REDIRECT_URI=app.planktonic:/oauth/apple`: the scheme of the Android app's
  intent filter, or an https App Link.
- `APPLE_SIGNIN_SERVICES_ID` and the Sign in with Apple key, as for the web (UL-522).
