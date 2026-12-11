package app.mobile

import app.mobile.api.models.AuthLogin200Response
import app.mobile.auth.AuthRepository
import app.mobile.auth.AuthResult
import app.mobile.auth.Session
import app.mobile.auth.Tokens
import app.mobile.auth.User
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

class AuthRepositoryTest {
    private val store = MemoryTokenStore()
    private val users = FakeCurrentUserDao()
    private val login = FakeLoginApi { AuthLogin200Response("a1", refreshToken = "r1") }
    private val register = FakeRegisterApi()
    private val meApi = FakeMeApi { me() }
    private val verification = FakeEmailVerificationApi()
    private val logout = FakeLogoutApi()
    private val repository = AuthRepository(store, users, login, register, meApi, verification, logout)

    @Test
    fun signInStoresThePairAndTheProfile() = runTest {
        assertEquals(Session.SignedOut, repository.session.first())

        assertEquals(AuthResult.Success, repository.signIn(" ada@example.com ", "correct horse battery"))

        assertEquals(Tokens("a1", "r1"), store.tokens.value)
        assertEquals(
            Session.SignedIn(User("00000000-0000-4000-8000-000000000001", "ada@example.com", "Ada", false)),
            repository.session.first(),
        )
    }

    @Test
    fun aSessionWithoutAProfileYetIsStillSignedIn() = runTest {
        meApi.answer = { throw IOException("offline") }
        repository.signIn("ada@example.com", "pw")

        assertEquals(Session.SignedIn(null), repository.session.first())
    }

    @Test
    fun signInFailuresMapToResults() = runTest {
        login.answer = { throw httpError(401, """{"statusCode":401,"message":"Invalid email or password"}""") }
        assertEquals(AuthResult.InvalidCredentials, repository.signIn("a@b.c", "x"))

        login.answer = {
            throw httpError(401, """{"statusCode":401,"code":"auth.two_factor_required","twoFactorTicket":"${"t".repeat(40)}"}""")
        }
        assertEquals(AuthResult.TwoFactorRequired("t".repeat(40)), repository.signIn("a@b.c", "x"))

        login.answer = { throw httpError(429, """{"statusCode":429,"code":"auth.too_many_login_attempts","retryAfterSeconds":30}""") }
        assertEquals(AuthResult.RateLimited(30), repository.signIn("a@b.c", "x"))

        login.answer = { throw IOException("offline") }
        assertEquals(AuthResult.Offline, repository.signIn("a@b.c", "x"))

        login.answer = { throw httpError(503) }
        assertEquals(AuthResult.Unavailable, repository.signIn("a@b.c", "x"))
        assertNull(store.tokens.value)
    }

    @Test
    fun registrationSignsInWithTheSameCredentials() = runTest {
        assertEquals(AuthResult.Success, repository.register("Ada", "ada@example.com", "p".repeat(15), "p".repeat(15)))
        assertEquals(Tokens("a1", "r1"), store.tokens.value)
    }

    @Test
    fun registrationErrorsKeepTheUserSignedOut() = runTest {
        register.answer = {
            throw httpError(409, """{"statusCode":409,"code":"auth.email_taken","issues":[{"path":"email","code":"auth.email_taken"}]}""")
        }
        assertEquals(AuthResult.EmailTaken, repository.register("Ada", "ada@example.com", "p".repeat(15), "p".repeat(15)))

        register.answer = {
            throw httpError(400, """{"statusCode":400,"code":"validation.failed","issues":[{"path":"password","code":"auth.password_too_short"}]}""")
        }
        assertEquals(
            AuthResult.Invalid("auth.password_too_short"),
            repository.register("Ada", "ada@example.com", "short", "short"),
        )
        assertNull(store.tokens.value)
    }

    @Test
    fun confirmingTheEmailAcceptsTheTokenOrTheWholeLinkAndReloadsTheProfile() = runTest {
        repository.signIn("ada@example.com", "pw")
        meApi.answer = { me(verified = true) }

        assertEquals(AuthResult.Success, repository.confirmEmail("https://app.example.com/verify-email?token=abc%2Bdef&x=1"))
        assertEquals(AuthResult.Success, repository.confirmEmail("  plain-token  "))
        assertEquals(listOf("abc+def", "plain-token"), verification.confirmed)
        assertEquals(true, users.user.value?.emailVerified)
    }

    @Test
    fun usedAndExpiredLinksAreToldApart() = runTest {
        verification.confirmAnswer = { throw httpError(409) }
        assertEquals(AuthResult.LinkUsed, repository.confirmEmail("t"))
        verification.confirmAnswer = { throw httpError(410) }
        assertEquals(AuthResult.LinkExpired, repository.confirmEmail("t"))
    }

    @Test
    fun signOutRevokesTheSessionOnTheServerThenLocally() = runTest {
        repository.signIn("ada@example.com", "pw")
        repository.signOut()

        assertEquals(listOf<String?>("r1"), logout.sent)
        assertNull(store.tokens.value)
        assertNull(users.user.value)
        assertEquals(Session.SignedOut, repository.session.first())
    }

    @Test
    fun signOutOfflineStillEndsTheLocalSession() = runTest {
        repository.signIn("ada@example.com", "pw")
        logout.answer = { throw IOException("offline") }
        repository.signOut()

        assertNull(store.tokens.value)
    }

    @Test
    fun verificationTokenParsing() {
        assertEquals("abc", AuthRepository.verificationToken("abc"))
        assertEquals("abc", AuthRepository.verificationToken("https://x.test/verify-email?token=abc#top"))
        assertEquals("https://x.test/verify-email?other=1", AuthRepository.verificationToken("https://x.test/verify-email?other=1"))
    }
}
