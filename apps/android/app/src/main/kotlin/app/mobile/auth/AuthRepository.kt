package app.mobile.auth

import app.mobile.api.apis.EmailVerificationApi
import app.mobile.api.apis.LoginApi
import app.mobile.api.apis.LogoutApi
import app.mobile.api.apis.MeApi
import app.mobile.api.apis.RegisterApi
import app.mobile.api.infrastructure.Serializer
import app.mobile.api.models.AuthLoginRequest
import app.mobile.api.models.AuthLogoutRequest
import app.mobile.api.models.AuthRegisterRequest
import app.mobile.api.models.AuthVerifyEmailLinkRequestAnyOf
import app.mobile.data.local.CurrentUserDao
import app.mobile.data.local.CurrentUserEntity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import retrofit2.HttpException
import java.io.IOException
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

/** The signed-in user as the screens see it. */
data class User(val id: String, val email: String, val name: String, val emailVerified: Boolean)

sealed interface Session {
    data object SignedOut : Session

    /** [user] is null until `GET /api/auth/me` has answered once (offline right after sign-in). */
    data class SignedIn(val user: User?) : Session
}

sealed interface AuthResult {
    data object Success : AuthResult

    data object InvalidCredentials : AuthResult

    /** The password was right; the second factor is UL-512. [ticket] continues the sign-in. */
    data class TwoFactorRequired(val ticket: String) : AuthResult

    data class RateLimited(val retryAfterSeconds: Int?) : AuthResult

    data object EmailTaken : AuthResult

    /** The server rejected a field: [code] is its error code (e.g. `auth.password_too_short`). */
    data class Invalid(val code: String?) : AuthResult

    /** A verification link that was already used (409) or is expired, superseded or unknown (410). */
    data object LinkUsed : AuthResult

    data object LinkExpired : AuthResult

    data object Offline : AuthResult

    data object Unavailable : AuthResult

    /** The user closed GitHub's page or declined the authorization (UL-514). */
    data object GitHubCancelled : AuthResult

    /** The flow's state is unknown, spent or expired, or the redirect is not this flow's: start again. */
    data object GitHubExpired : AuthResult

    /** GitHub sign-in is not set up on this server, or GitHub failed. */
    data object GitHubUnavailable : AuthResult

    /** GitHub proved the account, but it cannot sign in here; [code] says why (`auth.github_unlinked`, …). */
    data class GitHubRefused(val code: String) : AuthResult

    data object AccountDeactivated : AuthResult

    /** No browser on the device can open GitHub's page. */
    data object NoBrowser : AuthResult

    /** The user closed the passkey prompt (UL-533): shown as nothing. */
    data object PasskeyCancelled : AuthResult

    /** No passkey for this app on the device. */
    data object NoPasskey : AuthResult

    /** Passkeys are off on the server, or the device cannot make or use one. */
    data object PasskeyUnavailable : AuthResult

    /** The server did not accept the passkey (removed elsewhere, or not this site's). */
    data object PasskeyRejected : AuthResult

    /** Adding a passkey: the password or code was wrong, or the new passkey did not verify. */
    data object ReauthenticationFailed : AuthResult

    /** The account already has the most passkeys it may hold. */
    data object PasskeyLimit : AuthResult

    /** The user closed the Google sheet (UL-529): shown as nothing. */
    data object GoogleCancelled : AuthResult

    /** No Google account on the device. */
    data object NoGoogleAccount : AuthResult

    /** Google sign-in is not set up in this build or on the server, or the sheet failed. */
    data object GoogleUnavailable : AuthResult

    /** The ID token or its nonce did not check out (expired, replayed): start again. */
    data object ExternalTokenInvalid : AuthResult

    /** The user closed Apple's page or cancelled there (UL-525). */
    data object AppleCancelled : AuthResult

    /** Sign in with Apple is not set up on this server, or Apple failed. */
    data object AppleUnavailable : AuthResult

    /** The provider proved the account, but it cannot sign in here; [code] says why (`auth.external_unlinked`, …). */
    data class ExternalRefused(val code: String) : AuthResult
}

/**
 * Sign-in, registration, email confirmation and sign-out (UL-511). Tokens live in [TokenStore]
 * (Keystore-encrypted), the profile in Room; [session] combines both, so screens never call the
 * network to know who is signed in.
 */
@Singleton
class AuthRepository @Inject constructor(
    private val store: TokenStore,
    private val users: CurrentUserDao,
    private val loginApi: LoginApi,
    private val registerApi: RegisterApi,
    private val meApi: MeApi,
    private val emailVerificationApi: EmailVerificationApi,
    private val logoutApi: LogoutApi,
) {
    val session: Flow<Session> =
        combine(store.tokens.map { it != null }.distinctUntilChanged(), users.observe()) { signedIn, user ->
            if (!signedIn) Session.SignedOut else Session.SignedIn(user?.toUser())
        }.distinctUntilChanged()

    suspend fun signIn(email: String, password: String): AuthResult = call {
        val answer = loginApi.authLogin(AuthLoginRequest(email.trim(), password))
        val refreshToken = answer.refreshToken ?: return@call AuthResult.Unavailable
        store.save(Tokens(answer.accessToken, refreshToken))
        refreshProfile()
        AuthResult.Success
    }

    /** Registers, then signs in with the same credentials: the server sends the confirmation letter. */
    suspend fun register(name: String, email: String, password: String, confirmPassword: String): AuthResult {
        val registered = call {
            registerApi.authRegister(acceptLanguage(), AuthRegisterRequest(confirmPassword, email.trim(), name.trim(), password))
            AuthResult.Success
        }
        return if (registered == AuthResult.Success) signIn(email, password) else registered
    }

    /** Confirms the address with the token from the letter, or the whole link pasted from it. */
    suspend fun confirmEmail(tokenOrLink: String): AuthResult = call {
        emailVerificationApi.authConfirmEmailVerification(AuthVerifyEmailLinkRequestAnyOf(verificationToken(tokenOrLink)))
        if (store.tokens.value != null) refreshProfile()
        AuthResult.Success
    }

    suspend fun resendConfirmation(): AuthResult = call {
        emailVerificationApi.authResendEmailVerification()
        AuthResult.Success
    }

    /** Reloads the profile into Room; offline or failing, the stored one stays. */
    suspend fun refreshProfile() {
        try {
            val me = meApi.authMe()
            users.clear()
            users.upsert(CurrentUserEntity(me.id.toString(), me.email, me.name, me.emailVerified, me.locale?.value, me.tz))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
        }
    }

    /**
     * Ends the session on the server (`POST /api/auth/logout` with this device's refresh token), then
     * locally. Offline, the local session still ends: the server one expires with its refresh token.
     */
    suspend fun signOut() {
        val refreshToken = store.tokens.value?.refreshToken
        if (refreshToken != null) {
            try {
                logoutApi.authLogout(AuthLogoutRequest(refreshToken))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
            }
        }
        store.save(null)
        users.clear()
    }

    private suspend fun call(block: suspend () -> AuthResult): AuthResult =
        try {
            block()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: HttpException) {
            errorResult(error.code(), error.response()?.errorBody()?.string())
        } catch (_: IOException) {
            AuthResult.Offline
        }

    private fun acceptLanguage(): String = if (Locale.getDefault().language == "ru") "ru" else "en"

    companion object {
        /** Maps an error answer to a result by status and `code` (packages/contracts/src/auth). */
        fun errorResult(status: Int, body: String?): AuthResult {
            val json = body?.let {
                try {
                    Serializer.kotlinxSerializationJson.parseToJsonElement(it) as? JsonObject
                } catch (_: IllegalArgumentException) {
                    null
                }
            }
            val code = json?.get("code")?.jsonPrimitive?.contentOrNull
            return when {
                status == 401 && code == "auth.two_factor_required" ->
                    json?.get("twoFactorTicket")?.jsonPrimitive?.contentOrNull?.let(AuthResult::TwoFactorRequired)
                        ?: AuthResult.Unavailable
                status == 401 -> AuthResult.InvalidCredentials
                status == 429 -> AuthResult.RateLimited(json?.get("retryAfterSeconds")?.jsonPrimitive?.intOrNull)
                status == 409 && code == "auth.email_taken" -> AuthResult.EmailTaken
                status == 409 -> AuthResult.LinkUsed
                status == 410 -> AuthResult.LinkExpired
                status == 400 -> AuthResult.Invalid(firstIssueCode(json) ?: code)
                else -> AuthResult.Unavailable
            }
        }

        private fun firstIssueCode(json: JsonObject?): String? =
            (json?.get("issues") as? kotlinx.serialization.json.JsonArray)?.firstOrNull()
                ?.let { it as? JsonObject }?.get("code")?.jsonPrimitive?.contentOrNull

        /** The `token` query parameter of a pasted link, or the text itself when it is a bare token. */
        fun verificationToken(tokenOrLink: String): String {
            val text = tokenOrLink.trim()
            val query = text.substringAfter('?', missingDelimiterValue = "")
            if (query.isEmpty()) return text
            return query.substringBefore('#').split('&')
                .firstOrNull { it.startsWith("token=") }
                ?.removePrefix("token=")
                ?.let { java.net.URLDecoder.decode(it, "UTF-8") }
                ?: text
        }
    }
}

private fun CurrentUserEntity.toUser() = User(id, email, name, emailVerified)
