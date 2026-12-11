package app.mobile

import app.mobile.api.models.AuthLogin200Response
import app.mobile.auth.AuthRepository
import app.mobile.auth.AuthResult
import app.mobile.auth.Session
import app.mobile.ui.auth.AuthViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.launchIn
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

@OptIn(ExperimentalCoroutinesApi::class)
class AuthViewModelTest {
    private val store = MemoryTokenStore()
    private val login = FakeLoginApi { throw twoFactorRequired() }
    private val twoFactor = FakeTwoFactorApi()
    private val repository = AuthRepository(
        store, FakeCurrentUserDao(), login, FakeRegisterApi(), FakeMeApi { me() }, FakeEmailVerificationApi(), FakeLogoutApi(), twoFactor, emptySet(),
    )

    @Before
    fun mainDispatcher() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After
    fun resetMainDispatcher() = Dispatchers.resetMain()

    @Test
    fun aPasswordThatNeedsASecondFactorOpensTheSecondStepNotAnError() = runTest {
        val viewModel = AuthViewModel(repository, app.mobile.workspace.PendingInvite())
        viewModel.signIn("ada@example.com", "pw")
        advanceUntilIdle()

        assertTrue(viewModel.twoFactorPending.value)
        assertNull(viewModel.form.value.result)

        viewModel.completeTwoFactor("123456")
        advanceUntilIdle()

        assertFalse(viewModel.twoFactorPending.value)
        viewModel.session.launchIn(backgroundScope)
        advanceUntilIdle()
        assertTrue(viewModel.session.value is Session.SignedIn)
    }

    @Test
    fun aWrongCodeStaysOnTheSecondStep() = runTest {
        twoFactor.answer = { throw httpError(401, """{"statusCode":401,"code":"auth.two_factor_invalid"}""") }
        val viewModel = AuthViewModel(repository, app.mobile.workspace.PendingInvite())
        viewModel.signIn("ada@example.com", "pw")
        viewModel.completeTwoFactor("000000")
        advanceUntilIdle()

        assertTrue(viewModel.twoFactorPending.value)
        assertEquals(AuthResult.TwoFactorInvalid, viewModel.form.value.result)
    }

    @Test
    fun anExpiredTicketGoesBackToThePasswordAndIsNeverRetried() = runTest {
        twoFactor.answer = { throw httpError(401, """{"statusCode":401,"code":"auth.two_factor_challenge_invalid"}""") }
        val viewModel = AuthViewModel(repository, app.mobile.workspace.PendingInvite())
        viewModel.signIn("ada@example.com", "pw")
        viewModel.completeTwoFactor("000000")
        advanceUntilIdle()

        assertFalse(viewModel.twoFactorPending.value)
        assertEquals(AuthResult.TwoFactorExpired, viewModel.form.value.result)
        viewModel.completeTwoFactor("123456")
        advanceUntilIdle()
        assertEquals(1, twoFactor.sent.size)
    }

    @Test
    fun backToPasswordDropsTheTicket() = runTest {
        val viewModel = AuthViewModel(repository, app.mobile.workspace.PendingInvite())
        viewModel.signIn("ada@example.com", "pw")
        advanceUntilIdle()
        viewModel.cancelTwoFactor()

        assertFalse(viewModel.twoFactorPending.value)
        login.answer = { AuthLogin200Response("a1", refreshToken = "r1") }
        viewModel.completeTwoFactor("123456")
        advanceUntilIdle()
        assertEquals(0, twoFactor.sent.size)
    }
}
