package app.mobile

import app.mobile.api.apis.EmailVerificationApi
import app.mobile.api.apis.LoginApi
import app.mobile.api.apis.LogoutApi
import app.mobile.api.apis.MeApi
import app.mobile.api.apis.RefreshApi
import app.mobile.api.apis.RegisterApi
import app.mobile.api.models.AuthConfirmEmailVerification200Response
import app.mobile.api.models.AuthLogin200Response
import app.mobile.api.models.AuthLoginRequest
import app.mobile.api.models.AuthLogoutRequest
import app.mobile.api.models.AuthMe200Response
import app.mobile.api.models.AuthRefresh200Response
import app.mobile.api.models.AuthRegister201Response
import app.mobile.api.models.AuthRegisterRequest
import app.mobile.api.models.AuthResendEmailVerification202Response
import app.mobile.api.models.AuthVerifyEmailLinkRequestAnyOf
import app.mobile.auth.SecretCipher
import app.mobile.auth.SecretFile
import app.mobile.auth.TokenStore
import app.mobile.auth.Tokens
import app.mobile.data.local.CurrentUserDao
import app.mobile.data.local.CurrentUserEntity
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.HttpException
import retrofit2.Response
import java.security.GeneralSecurityException
import java.util.UUID

fun httpError(code: Int, body: String = "{}"): HttpException =
    HttpException(Response.error<Any>(code, body.toResponseBody("application/json".toMediaType())))

class MemoryTokenStore(initial: Tokens? = null) : TokenStore {
    private val state = MutableStateFlow(initial)
    override val tokens: StateFlow<Tokens?> = state
    val saved = mutableListOf<Tokens?>()

    override fun save(tokens: Tokens?) {
        saved += tokens
        state.value = tokens
    }
}

/** Reversible "encryption" that fails on data it did not make, like a lost Keystore key. */
class FakeCipher : SecretCipher {
    override fun encrypt(plain: ByteArray) = MARK + plain.reversedArray()

    override fun decrypt(sealed: ByteArray): ByteArray {
        if (sealed.size < MARK.size || !sealed.copyOfRange(0, MARK.size).contentEquals(MARK)) {
            throw GeneralSecurityException("not ours")
        }
        return sealed.copyOfRange(MARK.size, sealed.size).reversedArray()
    }

    private companion object {
        val MARK = byteArrayOf(7, 7)
    }
}

class MemorySecretFile(var bytes: ByteArray? = null) : SecretFile {
    override fun read() = bytes

    override fun write(bytes: ByteArray?) {
        this.bytes = bytes
    }
}

class FakeCurrentUserDao : CurrentUserDao {
    val user = MutableStateFlow<CurrentUserEntity?>(null)

    override fun observe(): Flow<CurrentUserEntity?> = user

    override suspend fun upsert(user: CurrentUserEntity) {
        this.user.value = user
    }

    override suspend fun clear() {
        user.value = null
    }
}

class FakeLoginApi(var answer: (AuthLoginRequest) -> AuthLogin200Response) : LoginApi {
    override suspend fun authLogin(authLoginRequest: AuthLoginRequest) = answer(authLoginRequest)
}

class FakeRegisterApi(var answer: (AuthRegisterRequest) -> AuthRegister201Response = {
    AuthRegister201Response(it.email, UUID.randomUUID(), it.name)
}) : RegisterApi {
    var language: String? = null

    override suspend fun authRegister(acceptLanguage: String, authRegisterRequest: AuthRegisterRequest): AuthRegister201Response {
        language = acceptLanguage
        return answer(authRegisterRequest)
    }
}

class FakeMeApi(var answer: () -> AuthMe200Response) : MeApi {
    override suspend fun authMe() = answer()
}

class FakeEmailVerificationApi : EmailVerificationApi {
    val confirmed = mutableListOf<String>()
    var confirmAnswer: () -> Unit = {}

    override suspend fun authConfirmEmailVerification(authVerifyEmailLinkRequestAnyOf: AuthVerifyEmailLinkRequestAnyOf): AuthConfirmEmailVerification200Response {
        confirmAnswer()
        confirmed += authVerifyEmailLinkRequestAnyOf.token
        return AuthConfirmEmailVerification200Response(AuthConfirmEmailVerification200Response.Status.CONFIRMED)
    }

    override suspend fun authResendEmailVerification(): AuthResendEmailVerification202Response =
        throw UnsupportedOperationException("not used")
}

class FakeLogoutApi(var answer: () -> Unit = {}) : LogoutApi {
    val sent = mutableListOf<String?>()

    override suspend fun authLogout(authLogoutRequest: AuthLogoutRequest): Any {
        sent += authLogoutRequest.refreshToken
        answer()
        return Unit
    }
}

class FakeRefreshApi(var answer: suspend (String?) -> AuthRefresh200Response) : RefreshApi {
    val sent = mutableListOf<String?>()

    override suspend fun authRefresh(authLogoutRequest: AuthLogoutRequest): AuthRefresh200Response {
        sent += authLogoutRequest.refreshToken
        return answer(authLogoutRequest.refreshToken)
    }
}

fun me(verified: Boolean = false) = AuthMe200Response(
    email = "ada@example.com",
    emailVerified = verified,
    id = UUID.fromString("00000000-0000-4000-8000-000000000001"),
    locale = null,
    name = "Ada",
    tz = "UTC",
)
