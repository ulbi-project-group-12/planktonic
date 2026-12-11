package app.mobile.ui.auth

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import app.mobile.auth.AppDestination
import app.mobile.auth.AppLinks
import app.mobile.auth.AuthRepository
import app.mobile.auth.AuthResult
import app.mobile.auth.Session
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject

/** One form submission at a time: [busy] while it runs, then its [result] for the screen to show. */
data class FormState(val busy: Boolean = false, val result: AuthResult? = null)

/** What a success just did, for a one-line confirmation on the home screen. */
enum class Notice { EMAIL_CONFIRMED, CONFIRMATION_SENT, ALREADY_SIGNED_IN }

@HiltViewModel
class AuthViewModel @Inject constructor(
    private val repository: AuthRepository,
    private val appLinks: AppLinks,
    private val savedState: SavedStateHandle,
) : ViewModel() {
    /** null until the stored session has been read: a blank frame, never a flash of the sign-in form. */
    val session: StateFlow<Session?> =
        repository.session.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    private val formState = MutableStateFlow(FormState())
    val form: StateFlow<FormState> = formState.asStateFlow()

    private val twoFactorTicket = MutableStateFlow<String?>(null)

    /** True while the sign-in waits for its second factor. The ticket itself never leaves this class. */
    val twoFactorPending: StateFlow<Boolean> = twoFactorTicket.map { it != null }
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

    private val noticeState = MutableStateFlow<Notice?>(null)
    val notice: StateFlow<Notice?> = noticeState.asStateFlow()

    // Saved: the user reads the letter in the mail app, and the process may die meanwhile; asking
    // again would replace the letter they are reading.
    private val emailLinkAddress = savedState.getMutableStateFlow<String?>(EMAIL_LINK_ADDRESS, null)

    /** The address a sign-in letter was just sent to: the screen then asks for its code (UL-513). */
    val emailLinkSentTo: StateFlow<String?> = emailLinkAddress.asStateFlow()

    private val destinationState = MutableStateFlow<AppDestination?>(null)

    /**
     * Where a sign-in by the letter asked to continue (its `next`, e.g. an invite), until the
     * signed-in screens take it with [consumeDestination].
     */
    val destination: StateFlow<AppDestination?> = destinationState.asStateFlow()

    init {
        // Keep the stored profile current (email confirmed on the web, a new name); offline it stays.
        viewModelScope.launch { repository.refreshProfile() }
        // A sign-in link that opened the app (UL-513): spent once, after any form in flight.
        viewModelScope.launch {
            appLinks.emailLinkToken.filterNotNull().collect { _ ->
                // Wait for any form in flight, then take the token and start its sign-in with no
                // suspension in between, so a form sent meanwhile can never make `submit` drop it.
                var signedIn: Boolean
                do {
                    formState.first { !it.busy }
                    signedIn = repository.session.first() is Session.SignedIn
                } while (formState.value.busy)
                val token = appLinks.takeEmailLinkToken() ?: return@collect
                if (signedIn) {
                    // Never switch accounts behind the user's back; the link stays unspent.
                    noticeState.value = Notice.ALREADY_SIGNED_IN
                } else {
                    twoFactorTicket.value = null
                    emailLinkAddress.value = null
                    submit { twoFactorOr(repository.signInWithEmailLink(token, ::arrive)) }
                }
            }
        }
    }

    fun signIn(email: String, password: String) = submit { twoFactorOr(repository.signIn(email, password)) }

    /** Emails a sign-in link and code; on success the screen switches to entering the code. */
    fun requestEmailLink(email: String) = submit {
        val result = repository.requestEmailLink(email)
        if (result == AuthResult.Success) emailLinkAddress.value = email.trim()
        result
    }

    /** The letter's 6-digit code, typed instead of opening the link. */
    fun signInWithEmailCode(code: String) {
        val email = emailLinkAddress.value ?: return
        submit { twoFactorOr(repository.signInWithEmailCode(email, code, ::arrive)) }
    }

    /** Back from "check your email" to the address field. */
    fun cancelEmailLink() {
        if (formState.value.busy) return
        emailLinkAddress.value = null
        formState.value = FormState()
    }

    fun consumeDestination() {
        destinationState.value = null
    }

    private fun arrive(destination: AppDestination) {
        emailLinkAddress.value = null
        destinationState.value = destination.takeUnless { it == AppDestination.Home }
    }

    /** A sign-in that needs a second factor opens that step instead of showing an error. */
    private fun twoFactorOr(result: AuthResult): AuthResult =
        if (result is AuthResult.TwoFactorRequired) {
            twoFactorTicket.value = result.ticket
            AuthResult.Success
        } else {
            result
        }

    /** The second factor (UL-512). An expired ticket sends the user back to the password form. */
    fun completeTwoFactor(code: String) {
        val ticket = twoFactorTicket.value ?: return
        submit {
            val result = repository.completeTwoFactor(ticket, code, ::arrive)
            if (result == AuthResult.Success || result == AuthResult.TwoFactorExpired) twoFactorTicket.value = null
            if (result == AuthResult.Success) emailLinkAddress.value = null
            result
        }
    }

    /** "Back to password": the ticket is dropped, never reused. */
    fun cancelTwoFactor() {
        if (formState.value.busy) return
        twoFactorTicket.value = null
        formState.value = FormState()
    }

    fun register(name: String, email: String, password: String, confirmPassword: String) =
        submit { repository.register(name, email, password, confirmPassword) }

    fun confirmEmail(tokenOrLink: String) =
        submit(Notice.EMAIL_CONFIRMED) { repository.confirmEmail(tokenOrLink) }

    fun resendConfirmation() = submit(Notice.CONFIRMATION_SENT) { repository.resendConfirmation() }

    fun signOut() {
        viewModelScope.launch {
            repository.signOut()
            formState.value = FormState()
            noticeState.value = null
            destinationState.value = null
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

    private companion object {
        const val EMAIL_LINK_ADDRESS = "emailLinkAddress"
    }
}
