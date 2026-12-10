package app.mobile.ui.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import app.mobile.auth.AuthRepository
import app.mobile.auth.AuthResult
import app.mobile.auth.Session
import app.mobile.workspace.PendingInvite
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject

/** One form submission at a time: [busy] while it runs, then its [result] for the screen to show. */
data class FormState(val busy: Boolean = false, val result: AuthResult? = null)

/** What a success just did, for a one-line confirmation on the home screen. */
enum class Notice { EMAIL_CONFIRMED, CONFIRMATION_SENT }

@HiltViewModel
class AuthViewModel @Inject constructor(
    private val repository: AuthRepository,
    pendingInvite: PendingInvite,
) : ViewModel() {
    /** An invitation link waits for the sign-in (UL-515); the forms say so. */
    val invitePending: StateFlow<Boolean> = pendingInvite.token.map { it != null }
        .stateIn(viewModelScope, SharingStarted.Eagerly, false)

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

    init {
        // Keep the stored profile current (email confirmed on the web, a new name); offline it stays.
        viewModelScope.launch { repository.refreshProfile() }
    }

    fun signIn(email: String, password: String) = submit {
        when (val result = repository.signIn(email, password)) {
            is AuthResult.TwoFactorRequired -> {
                twoFactorTicket.value = result.ticket
                AuthResult.Success
            }
            else -> result
        }
    }

    /** The second factor (UL-512). An expired ticket sends the user back to the password form. */
    fun completeTwoFactor(code: String) {
        val ticket = twoFactorTicket.value ?: return
        submit {
            val result = repository.completeTwoFactor(ticket, code)
            if (result == AuthResult.Success || result == AuthResult.TwoFactorExpired) twoFactorTicket.value = null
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
