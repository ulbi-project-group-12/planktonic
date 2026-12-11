package app.mobile.api.apis

import app.mobile.api.infrastructure.CollectionFormats.*
import retrofit2.http.*
import retrofit2.Response
import okhttp3.RequestBody
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

import app.mobile.api.models.AuthAppleNonce200Response
import app.mobile.api.models.AuthAppleSignIn200Response
import app.mobile.api.models.AuthAppleSignIn400Response
import app.mobile.api.models.AuthAppleSignIn401Response
import app.mobile.api.models.AuthAppleSignIn401ResponseAnyOf2
import app.mobile.api.models.AuthAppleSignIn403Response
import app.mobile.api.models.AuthAppleSignIn429Response
import app.mobile.api.models.AuthAppleSignInRequest

interface AppleApi {
    /**
     * POST api/auth/apple/nonce
     * Get a nonce for Sign in with Apple
     * A single-use nonce, valid for ten minutes. The native apps pass Apple its SHA-256 (lowercase hex), the web the value itself; the identity token carries it back. Also names the Services ID and return URL for Sign in with Apple JS.
     * Responses:
     *  - 200: The nonce
     *  - 429: Too many attempts from this client
     *  - 503: Sign in with Apple is unavailable
     *
     * @return [AuthAppleNonce200Response]
     */
    @POST("api/auth/apple/nonce")
    suspend fun authAppleNonce(): AuthAppleNonce200Response

    /**
     * POST api/auth/apple
     * Sign in with an Apple identity token
     * Verifies the identity token (ES256 signature, issuer, audience, expiry, nonce) and signs the Apple account in: by its link, else by a verified matching address (a private relay address included), else as a new account named by &#x60;name&#x60;. The authorization code is exchanged for the refresh token Apple needs to revoke the authorization on account deletion. The web gets the refresh token as the cookie, a native app (&#x60;X-Client&#x60;) in the body. An account with two-factor authentication answers the 401 challenge of the password sign-in.
     * Responses:
     *  - 200: Access token issued
     *  - 400: A body that fails the contract
     *  - 401: An invalid token or nonce, a deactivated account, or the second factor is due
     *  - 403: This Apple account cannot sign in here
     *  - 429: Too many attempts from this client
     *  - 503: Sign in with Apple is unavailable
     *
     * @param authAppleSignInRequest 
     * @return [AuthAppleSignIn200Response]
     */
    @POST("api/auth/apple")
    suspend fun authAppleSignIn(@Body authAppleSignInRequest: AuthAppleSignInRequest): AuthAppleSignIn200Response

}
