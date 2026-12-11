package app.mobile.ui.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import app.mobile.auth.AuthRepository
import app.mobile.auth.AppleSignIn
import app.mobile.auth.AuthResult
import app.mobile.auth.OAuthRedirects
import app.mobile.auth.GitHubSignIn
import app.mobile.auth.GitHubStart
import app.mobile.auth.GoogleOutcome
import app.mobile.auth.GoogleSignInRepository
import app.mobile.auth.GoogleStart
import app.mobile.auth.PasskeyOutcome
import app.mobile.auth.PasskeyPrompt
import app.mobile.auth.PasskeyRepository
import app.mobile.auth.PasskeyStart
import app.mobile.auth.Session
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject

/** One form submission at a time: [busy] while it runs, then its [result] for the screen to show. */
data class FormState(val busy: Boolean = false, val result: AuthResult? = null)

/** The sign-ins that run in a Custom Tab. */
enum class BrowserSignIn { GITHUB, APPLE }

/** What a success just did, for a one-line confirmation on the home screen. */
enum class Notice { EMAIL_CONFIRMED, CONFIRMATION_SENT, PASSKEY_ADDED }

@HiltViewModel
class AuthViewModel @Inject constructor(
    private val repository: AuthRepository,
    private val github: GitHubSignIn,
    private val redirects: OAuthRedirects,
    private val passkeys: PasskeyRepository,
    private val google: GoogleSignInRepository,
    private val apple: AppleSignIn,
) : ViewModel() {
    /** null until the stored session has been read: a blank frame, never a flash of the sign-in form. */
    val session: StateFlow<Session?> =
        repository.session.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    private val formState = MutableStateFlow(FormState())
    val form: StateFlow<FormState> = formState.asStateFlow()

    private val noticeState = MutableStateFlow<Notice?>(null)
    val notice: StateFlow<Notice?> = noticeState.asStateFlow()

    private val browserState = MutableStateFlow<String?>(null)

    /** GitHub's (UL-514) or Apple's (UL-525) authorization address for the screen to open in a Custom Tab, once. */
    val openInBrowser: StateFlow<String?> = browserState.asStateFlow()

    /** Whose page the open Custom Tab shows; null when none is open or its redirect came back. */
    private var inBrowser: BrowserSignIn? = null
    private var completing = false

    init {
        // Keep the stored profile current (email confirmed on the web, a new name); offline it stays.
        viewModelScope.launch { repository.refreshProfile() }
        // A flow stored before the app was stopped, with no redirect for it: the user left it.
        if (redirects.pending.value == null) {
            github.forgetStale()
            apple.forgetStale()
        }
        // The browser sign-ins' redirect, also when it restarted the process.
        viewModelScope.launch { redirects.pending.filterNotNull().collect { completeRedirect() } }
    }

    private val passkeyState = MutableStateFlow<PasskeyPrompt?>(null)

    /** A passkey prompt for the screen to show with its activity (UL-533), once. */
    val passkeyPrompt: StateFlow<PasskeyPrompt?> = passkeyState.asStateFlow()

    private val addPasskeyState = MutableStateFlow(FormState())

    /** Adding a passkey on the signed-in home, apart from the email confirmation's [form]. */
    val addPasskeyForm: StateFlow<FormState> = addPasskeyState.asStateFlow()

    private var passkeyJob: Job? = null

    fun signInWithPasskey() = startPasskey(formState) { passkeys.signInOptions() }

    /** Adding a passkey re-authenticates: the password and the two-factor code, when the account has them. */
    fun addPasskey(password: String, code: String) = startPasskey(addPasskeyState) { passkeys.registrationOptions(password, code) }

    /** The prompt's answer, from the screen. */
    fun onPasskeyAnswered(outcome: PasskeyOutcome) {
        val prompt = passkeyState.value ?: return
        passkeyState.value = null
        passkeyJob = viewModelScope.launch {
            when (prompt) {
                is PasskeyPrompt.SignIn -> finish(formState, passkeys.signIn(outcome))
                is PasskeyPrompt.Create -> {
                    val result = passkeys.register(outcome)
                    finish(addPasskeyState, result)
                    if (result == AuthResult.Success) noticeState.value = Notice.PASSKEY_ADDED
                }
            }
        }
    }

    private fun startPasskey(state: MutableStateFlow<FormState>, options: suspend () -> PasskeyStart) {
        if (state.value.busy || passkeyState.value != null) return
        state.value = FormState(busy = true)
        noticeState.value = null
        passkeyJob = viewModelScope.launch {
            when (val start = options()) {
                is PasskeyStart.Prompt -> passkeyState.value = start.prompt
                is PasskeyStart.Failed -> finish(state, start.result)
            }
        }
    }

    private fun finish(state: MutableStateFlow<FormState>, result: AuthResult) {
        // A closed prompt is the user's choice, not an error.
        state.value = FormState(result = result.takeUnless { it == AuthResult.Success || it == AuthResult.PasskeyCancelled })
    }

    /** The build has a Google client id: the sign-in screen shows the button (UL-529). */
    val googleEnabled: Boolean get() = google.enabled

    private val googleState = MutableStateFlow<GoogleStart.Prompt?>(null)
    private var googleJob: Job? = null

    /** The Google sheet for the screen to show with its activity, once. */
    val googlePrompt: StateFlow<GoogleStart.Prompt?> = googleState.asStateFlow()

    fun signInWithGoogle() {
        if (formState.value.busy) return
        formState.value = FormState(busy = true)
        noticeState.value = null
        googleJob = viewModelScope.launch {
            when (val start = google.start()) {
                is GoogleStart.Prompt -> googleState.value = start
                is GoogleStart.Failed -> formState.value = FormState(result = start.result)
            }
        }
    }

    fun onGoogleAnswered(outcome: GoogleOutcome) {
        if (googleState.value == null) return
        googleState.value = null
        googleJob = viewModelScope.launch {
            val result = google.complete(outcome)
            formState.value = FormState(result = result.takeUnless { it == AuthResult.Success || it == AuthResult.GoogleCancelled })
        }
    }

    fun signInWithGitHub() = startInBrowser(BrowserSignIn.GITHUB) { github.start() }

    fun signInWithApple() = startInBrowser(BrowserSignIn.APPLE) { apple.start() }

    private var opening: BrowserSignIn? = null

    private fun startInBrowser(provider: BrowserSignIn, start: suspend () -> GitHubStart) {
        if (formState.value.busy) return
        formState.value = FormState(busy = true)
        noticeState.value = null
        // One browser flow at a time: a late redirect of the other provider finds nothing waiting.
        BrowserSignIn.entries.filter { it != provider }.forEach(::cancelBrowserFlow)
        viewModelScope.launch {
            when (val started = start()) {
                is GitHubStart.Open -> {
                    opening = provider
                    browserState.value = started.authorizeUrl
                }
                is GitHubStart.Failed -> formState.value = FormState(result = started.result)
            }
        }
    }

    private fun cancelBrowserFlow(provider: BrowserSignIn?) {
        when (provider) {
            BrowserSignIn.GITHUB -> github.cancel()
            BrowserSignIn.APPLE -> apple.cancel()
            null -> Unit
        }
    }

    /** The screen opened the address: the form stays busy until the redirect or the user's return. */
    fun onBrowserOpened() {
        browserState.value = null
        inBrowser = opening
        opening = null
    }

    fun onBrowserMissing() {
        browserState.value = null
        cancelBrowserFlow(opening)
        opening = null
        formState.value = FormState(result = AuthResult.NoBrowser)
    }

    /**
     * The app is in front again. Back from the Custom Tab with no redirect (closed, or the back
     * button) means the user cancelled.
     */
    fun onResumed() {
        val provider = inBrowser ?: return
        if (completing || redirects.pending.value != null) return
        inBrowser = null
        cancelBrowserFlow(provider)
        formState.value = FormState(
            result = when (provider) {
                BrowserSignIn.GITHUB -> AuthResult.GitHubCancelled
                BrowserSignIn.APPLE -> AuthResult.AppleCancelled
            },
        )
    }

    private suspend fun completeRedirect() {
        val uri = redirects.take() ?: return
        // A link to the scheme from elsewhere: not a waiting flow, nothing to show.
        val complete: suspend (String) -> AuthResult = when {
            github.isRedirectOfPendingFlow(uri) -> github::complete
            apple.isRedirectOfPendingFlow(uri) -> apple::complete
            else -> {
                // No tab open (the link restarted the app): what was stored is abandoned.
                if (inBrowser == null && opening == null) {
                    github.forgetStale()
                    apple.forgetStale()
                }
                return
            }
        }
        inBrowser = null
        completing = true
        formState.value = FormState(busy = true)
        val result = try {
            complete(uri)
        } finally {
            completing = false
        }
        formState.value = FormState(result = result.takeUnless { it == AuthResult.Success })
    }

    fun signIn(email: String, password: String) = submit { repository.signIn(email, password) }

    fun register(name: String, email: String, password: String, confirmPassword: String) =
        submit { repository.register(name, email, password, confirmPassword) }

    fun confirmEmail(tokenOrLink: String) =
        submit(Notice.EMAIL_CONFIRMED) { repository.confirmEmail(tokenOrLink) }

    fun resendConfirmation() = submit(Notice.CONFIRMATION_SENT) { repository.resendConfirmation() }

    fun signOut() {
        // A passkey ceremony of this session must not go on into the signed-out screen.
        passkeyJob?.cancel()
        passkeyState.value = null
        googleJob?.cancel()
        googleState.value = null
        addPasskeyState.value = FormState()
        viewModelScope.launch {
            repository.signOut()
            formState.value = FormState()
            noticeState.value = null
        }
    }

    /** Forget the last error, e.g. when the user switches between sign-in and registration. */
    fun clearResult() {
        if (!formState.value.busy) formState.value = FormState()
    }

    private fun submit(onSuccess: Notice? = null, action: suspend () -> AuthResult) {
        if (formState.value.busy) return
        formState.value = FormState(busy = true)
        noticeState.value = null
        viewModelScope.launch {
            val result = action()
            formState.value = FormState(result = result.takeUnless { it == AuthResult.Success })
            if (result == AuthResult.Success) noticeState.value = onSuccess
        }
    }
}
