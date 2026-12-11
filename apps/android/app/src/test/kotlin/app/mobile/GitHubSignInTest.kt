package app.mobile

import androidx.lifecycle.SavedStateHandle
import app.mobile.auth.AuthRepository
import app.mobile.auth.AppleSignIn
import app.mobile.auth.AuthResult
import app.mobile.auth.EncryptedPendingGitHubStore
import app.mobile.auth.GitHubNativeApi
import app.mobile.auth.GitHubNativeCompleteRequest
import app.mobile.auth.GitHubNativeCompleteResponse
import app.mobile.auth.GitHubNativeStartRequest
import app.mobile.auth.GitHubNativeStartResponse
import app.mobile.auth.GitHubRedirect
import app.mobile.auth.OAuthRedirects
import app.mobile.auth.GitHubSignIn
import app.mobile.auth.GitHubStart
import app.mobile.auth.PendingGitHubFlow
import app.mobile.auth.GoogleSignInRepository
import app.mobile.auth.PasskeyRepository
import app.mobile.auth.Pkce
import app.mobile.auth.Tokens
import app.mobile.ui.auth.AuthViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64

private const val SCHEME = "app.example.dev"
private const val REDIRECT = "$SCHEME:/oauth/github"
private val STATE = "s".repeat(43)

class FakeGitHubNativeApi : GitHubNativeApi {
    val starts = mutableListOf<GitHubNativeStartRequest>()
    val completes = mutableListOf<GitHubNativeCompleteRequest>()
    var startAnswer: () -> GitHubNativeStartResponse =
        { GitHubNativeStartResponse("https://github.com/login/oauth/authorize?state=$STATE", STATE, REDIRECT) }
    var completeAnswer: () -> GitHubNativeCompleteResponse = { GitHubNativeCompleteResponse("a-gh", "r-gh") }

    override suspend fun start(body: GitHubNativeStartRequest): GitHubNativeStartResponse {
        starts += body
        return startAnswer()
    }

    override suspend fun complete(body: GitHubNativeCompleteRequest): GitHubNativeCompleteResponse {
        completes += body
        return completeAnswer()
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class GitHubSignInTest {
    private val store = MemoryTokenStore()
    private val users = FakeCurrentUserDao()
    private val repository = AuthRepository(
        store, users, FakeLoginApi { error("unused") }, FakeRegisterApi(), FakeMeApi { me(verified = true) },
        FakeEmailVerificationApi(), FakeLogoutApi(), FakeTwoFactorApi(), FakeEmailLinkApi(), FakeEmailLinkSignInApi(), emptySet(),
    )
    private val api = FakeGitHubNativeApi()
    private val file = MemorySecretFile()
    private val pending = EncryptedPendingGitHubStore(FakeCipher(), file)
    private val github = GitHubSignIn(api, pending, store, repository, SCHEME)
    private val redirects = OAuthRedirects()

    @Before
    fun mainDispatcher() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After
    fun resetMainDispatcher() = Dispatchers.resetMain()

    @Test
    fun pkceIsS256OfTheVerifier() {
        val verifier = Pkce.verifier()
        assertTrue(Regex("^[A-Za-z0-9._~-]{43,128}$").matches(verifier))
        val expected = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()))
        assertEquals(expected, Pkce.challenge(verifier))
        assertEquals(43, Pkce.challenge(verifier).length)
        // RFC 7636 appendix B.
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", Pkce.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
    }

    @Test
    fun startSendsTheChallengeAndKeepsTheVerifierSealed() = runTest {
        val start = github.start()

        assertEquals(GitHubStart.Open("https://github.com/login/oauth/authorize?state=$STATE"), start)
        val request = api.starts.single()
        assertEquals("S256", request.codeChallengeMethod)
        val flow = pending.load()!!
        assertEquals(Pkce.challenge(flow.verifier), request.codeChallenge)
        assertEquals(STATE, flow.state)
        // Never stored in the clear.
        assertFalse(String(file.bytes!!).contains(flow.verifier))
    }

    @Test
    fun aRedirectToAnotherSchemeIsAServerMisconfiguration() = runTest {
        api.startAnswer = { GitHubNativeStartResponse("https://github.com/x", STATE, "app.other:/oauth/github") }

        assertEquals(GitHubStart.Failed(AuthResult.GitHubUnavailable), github.start())
        assertNull(pending.load())
    }

    @Test
    fun onlyGitHubsPageIsOpened() = runTest {
        api.startAnswer = { GitHubNativeStartResponse("https://evil.example/login", STATE, REDIRECT) }

        assertEquals(GitHubStart.Failed(AuthResult.GitHubUnavailable), github.start())
    }

    @Test
    fun startRefusals() = runTest {
        api.startAnswer = { throw httpError(503, """{"code":"auth.github_unavailable"}""") }
        assertEquals(GitHubStart.Failed(AuthResult.GitHubUnavailable), github.start())

        api.startAnswer = { throw httpError(429, """{"code":"auth.too_many_github_requests","retryAfterSeconds":30}""") }
        assertEquals(GitHubStart.Failed(AuthResult.RateLimited(30)), github.start())

        api.startAnswer = { throw IOException("offline") }
        assertEquals(GitHubStart.Failed(AuthResult.Offline), github.start())
    }

    @Test
    fun theRedirectWithTheRightStateSignsIn() = runTest {
        github.start()
        val verifier = pending.load()!!.verifier

        assertEquals(AuthResult.Success, github.complete("$REDIRECT?code=abc%2B1&state=$STATE"))

        assertEquals(GitHubNativeCompleteRequest("abc+1", STATE, verifier), api.completes.single())
        assertEquals(Tokens("a-gh", "r-gh"), store.tokens.value)
        assertEquals(true, users.user.value?.emailVerified)
        assertNull(pending.load())
    }

    @Test
    fun aForeignStateNeverReachesTheServer() = runTest {
        github.start()

        assertEquals(AuthResult.GitHubExpired, github.complete("$REDIRECT?code=abc&state=${"x".repeat(43)}"))

        assertTrue(api.completes.isEmpty())
        assertNull(store.tokens.value)
    }

    @Test
    fun aRedirectWithoutAStartedFlowIsRefused() = runTest {
        assertEquals(AuthResult.GitHubExpired, github.complete("$REDIRECT?code=abc&state=$STATE"))
        assertTrue(api.completes.isEmpty())
    }

    @Test
    fun declinedOnGitHubIsCancelled() = runTest {
        github.start()

        assertEquals(AuthResult.GitHubCancelled, github.complete("$REDIRECT?error=access_denied&state=$STATE"))
        assertNull(pending.load())
    }

    @Test
    fun completeRefusalsAreNamed() = runTest {
        suspend fun refusal(status: Int, body: String): AuthResult {
            github.start()
            api.completeAnswer = { throw httpError(status, body) }
            return github.complete("$REDIRECT?code=abc&state=$STATE")
        }

        assertEquals(AuthResult.GitHubRefused("auth.github_unlinked"), refusal(403, """{"code":"auth.github_unlinked"}"""))
        assertEquals(AuthResult.GitHubExpired, refusal(400, """{"code":"auth.github_state_invalid"}"""))
        assertEquals(AuthResult.AccountDeactivated, refusal(401, """{"code":"auth.unauthorized"}"""))
        assertEquals(AuthResult.GitHubUnavailable, refusal(502, """{"code":"auth.github_upstream"}"""))
        assertNull(store.tokens.value)
    }

    @Test
    fun redirectParsing() {
        assertEquals(GitHubRedirect.Code("c", STATE), GitHubRedirect.parse("$REDIRECT?code=c&state=$STATE", REDIRECT))
        assertEquals(GitHubRedirect.Code("c", STATE), GitHubRedirect.parse("APP.EXAMPLE.DEV:/oauth/github?state=$STATE&code=c", REDIRECT))
        assertEquals(GitHubRedirect.Error("access_denied", STATE), GitHubRedirect.parse("$REDIRECT?error=access_denied&state=$STATE", REDIRECT))
        assertNull(GitHubRedirect.parse("$SCHEME:/elsewhere?code=c&state=$STATE", REDIRECT))
        assertNull(GitHubRedirect.parse("$REDIRECT?code=c", REDIRECT))
        assertNull(GitHubRedirect.parse("not a uri", REDIRECT))
    }

    @Test
    fun aLostKeyForgetsThePendingFlow() {
        file.bytes = "garbage".toByteArray()
        assertNull(pending.load())
        pending.save(PendingGitHubFlow(STATE, "v".repeat(43), REDIRECT))
        assertEquals(STATE, pending.load()?.state)
    }

    private fun viewModel() = AuthViewModel(
        repository,
        appLinksFor(),
        SavedStateHandle(), github, redirects, PasskeyRepository(FakePasskeyApi(), store, repository),
        GoogleSignInRepository(FakeGoogleApi(), store, repository, ""),
        AppleSignIn(FakeAppleAndroidApi(), EncryptedPendingGitHubStore(FakeCipher(), MemorySecretFile()), store, repository, "app.example.dev"),
        app.mobile.workspace.PendingInvite(),
    )

    @Test
    fun theScreenOpensGitHubAndTheRedirectSignsIn() = runTest {
        val viewModel = viewModel()
        viewModel.signInWithGitHub()
        advanceUntilIdle()
        assertEquals("https://github.com/login/oauth/authorize?state=$STATE", viewModel.openInBrowser.value)
        viewModel.onBrowserOpened()
        assertTrue(viewModel.form.value.busy)

        redirects.deliver("$REDIRECT?code=abc&state=$STATE")
        viewModel.onResumed()
        advanceUntilIdle()

        assertEquals(Tokens("a-gh", "r-gh"), store.tokens.value)
        assertFalse(viewModel.form.value.busy)
        assertNull(viewModel.form.value.result)
    }

    @Test
    fun aStrayLinkToTheSchemeLeavesTheFlowAlone() = runTest {
        val viewModel = viewModel()
        viewModel.signInWithGitHub()
        advanceUntilIdle()
        viewModel.onBrowserOpened()

        redirects.deliver("$REDIRECT?code=abc&state=${"x".repeat(43)}")
        advanceUntilIdle()

        assertTrue(viewModel.form.value.busy)
        assertNull(viewModel.form.value.result)
        assertTrue(api.completes.isEmpty())
        // The real redirect still signs in.
        redirects.deliver("$REDIRECT?code=abc&state=$STATE")
        advanceUntilIdle()
        assertEquals(Tokens("a-gh", "r-gh"), store.tokens.value)
    }

    @Test
    fun comingBackWithoutARedirectIsCancelled() = runTest {
        val viewModel = viewModel()
        viewModel.onResumed()
        assertNull(viewModel.form.value.result)

        viewModel.signInWithGitHub()
        advanceUntilIdle()
        viewModel.onBrowserOpened()
        viewModel.onResumed()

        assertEquals(AuthResult.GitHubCancelled, viewModel.form.value.result)
        assertNull(pending.load())
    }

    @Test
    fun noBrowserIsSaid() = runTest {
        val viewModel = viewModel()
        viewModel.signInWithGitHub()
        advanceUntilIdle()

        viewModel.onBrowserMissing()

        assertEquals(AuthResult.NoBrowser, viewModel.form.value.result)
        assertNull(viewModel.openInBrowser.value)
    }

    @Test
    fun aRedirectAfterTheProcessWasStoppedStillSignsIn() = runTest {
        github.start()
        // The system stopped the app on GitHub's page: the redirect starts a new process.
        redirects.deliver("$REDIRECT?code=abc&state=$STATE")

        viewModel()
        advanceUntilIdle()

        assertEquals(Tokens("a-gh", "r-gh"), store.tokens.value)
    }

    @Test
    fun aFlowLeftBeforeTheAppWasStoppedIsForgotten() = runTest {
        github.start()

        viewModel()

        assertNull(pending.load())
    }
}
