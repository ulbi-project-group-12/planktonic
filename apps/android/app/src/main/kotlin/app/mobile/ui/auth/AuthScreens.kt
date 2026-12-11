package app.mobile.ui.auth

import androidx.annotation.StringRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import app.mobile.R
import app.mobile.auth.AuthRepository
import app.mobile.auth.AuthResult
import app.mobile.auth.EmailLink
import app.mobile.auth.Session
import app.mobile.auth.User
import kotlinx.coroutines.delay
import kotlin.math.min

/** Minimum password length (PASSWORD_MIN_LENGTH in packages/contracts/src/auth/register.ts). */
const val PASSWORD_MIN_LENGTH = 15

/** Below the root gate: the sign-in flow, or [signedIn] with the user once there is a session. */
@Composable
fun SessionRoot(
    viewModel: AuthViewModel = viewModel(),
    signedIn: @Composable (user: User?, onSignOut: () -> Unit) -> Unit = { user, onSignOut ->
        SignedInHome(user, viewModel, onSignOut)
    },
) {
    val session by viewModel.session.collectAsStateWithLifecycle()
    when (val current = session) {
        null -> Unit
        Session.SignedOut -> SignedOutFlow(viewModel)
        is Session.SignedIn -> signedIn(current.user, viewModel::signOut)
    }
}

/** The signed-out screens; only one form is on screen at a time. */
private enum class SignedOutScreen { SIGN_IN, REGISTER, EMAIL_LINK }

@Composable
private fun SignedOutFlow(viewModel: AuthViewModel) {
    var screen by rememberSaveable { mutableStateOf(SignedOutScreen.SIGN_IN) }
    val form by viewModel.form.collectAsStateWithLifecycle()
    val switch = { value: SignedOutScreen ->
        viewModel.clearResult()
        viewModel.cancelEmailLink()
        screen = value
    }
    val twoFactorPending by viewModel.twoFactorPending.collectAsStateWithLifecycle()
    val emailLinkSentTo by viewModel.emailLinkSentTo.collectAsStateWithLifecycle()
    when {
        twoFactorPending -> TwoFactorScreen(form, onSubmit = viewModel::completeTwoFactor, onBack = viewModel::cancelTwoFactor)
        // Shown after an opened link failed too: the form explains why, whatever screen was open.
        screen == SignedOutScreen.REGISTER ->
            RegisterScreen(form, onRegister = viewModel::register, onSignIn = { switch(SignedOutScreen.SIGN_IN) })
        screen == SignedOutScreen.EMAIL_LINK || emailLinkSentTo != null -> EmailLinkScreen(
            form,
            sentTo = emailLinkSentTo,
            onRequest = viewModel::requestEmailLink,
            onCode = viewModel::signInWithEmailCode,
            onChangeAddress = viewModel::cancelEmailLink,
            onPassword = { switch(SignedOutScreen.SIGN_IN) },
        )
        else -> SignInScreen(
            form,
            onSignIn = viewModel::signIn,
            onRegister = { switch(SignedOutScreen.REGISTER) },
            onEmailLink = { switch(SignedOutScreen.EMAIL_LINK) },
        )
    }
}

@Composable
private fun FormColumn(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Image(painterResource(R.drawable.brand_mark), contentDescription = null, modifier = Modifier.size(64.dp))
        Column(Modifier.widthIn(max = 420.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            content()
        }
    }
}

@Composable
fun SignInScreen(form: FormState, onSignIn: (String, String) -> Unit, onRegister: () -> Unit, onEmailLink: () -> Unit = {}) {
    var email by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    FormColumn {
        Text(stringResource(R.string.sign_in_title), style = MaterialTheme.typography.headlineMedium)
        EmailField(email) { email = it }
        PasswordField(password, R.string.field_password, ImeAction.Done, ContentType.Password) { password = it }
        val retryIn = rememberRetryCountdown(form.result)
        ResultText(form.result, retryIn)
        Button(
            onClick = { onSignIn(email, password) },
            enabled = !form.busy && retryIn == 0 && email.isNotBlank() && password.isNotEmpty(),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.sign_in_action)) }
        OutlinedButton(onClick = onEmailLink, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.email_link_open))
        }
        TextButton(onClick = onRegister, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.sign_in_to_register))
        }
    }
}

/**
 * Sign-in by email (UL-513): the address, then "check your email" with a field for the letter's
 * 6-digit code. Opening the link from the letter signs in without this screen.
 */
@Composable
fun EmailLinkScreen(
    form: FormState,
    sentTo: String?,
    onRequest: (String) -> Unit,
    onCode: (String) -> Unit,
    onChangeAddress: () -> Unit,
    onPassword: () -> Unit,
) {
    var email by rememberSaveable { mutableStateOf("") }
    var code by rememberSaveable(sentTo) { mutableStateOf("") }
    val retryIn = rememberRetryCountdown(form.result)
    FormColumn {
        Text(stringResource(R.string.email_link_title), style = MaterialTheme.typography.headlineMedium)
        if (sentTo == null) {
            Text(
                stringResource(R.string.email_link_hint),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            EmailField(email) { email = it }
            ResultText(form.result, retryIn)
            Button(
                onClick = { onRequest(email) },
                enabled = !form.busy && retryIn == 0 && email.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) { Text(stringResource(R.string.email_link_send)) }
        } else {
            Text(
                stringResource(R.string.email_link_sent, sentTo),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                value = code,
                onValueChange = { code = it.filter(Char::isDigit).take(6) },
                label = { Text(stringResource(R.string.email_link_code_field)) },
                placeholder = { Text("123456") },
                singleLine = true,
                isError = (form.result as? AuthResult.Invalid)?.code == EMAIL_LINK_INVALID,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
                modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
            )
            ResultText(form.result, retryIn)
            Button(
                onClick = { onCode(code) },
                enabled = !form.busy && retryIn == 0 && EmailLink.isCode(code),
                modifier = Modifier.fillMaxWidth(),
            ) { Text(stringResource(R.string.sign_in_action)) }
            TextButton(onClick = onChangeAddress, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
                Text(stringResource(R.string.email_link_change_address))
            }
        }
        TextButton(onClick = onPassword, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.email_link_to_password))
        }
    }
}

/** The error code of a wrong, used or expired link or code (apps/api email-link.service.ts). */
private const val EMAIL_LINK_INVALID = "auth.email_link_invalid"


@Composable
fun RegisterScreen(form: FormState, onRegister: (String, String, String, String) -> Unit, onSignIn: () -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    var email by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var confirm by rememberSaveable { mutableStateOf("") }
    val tooShort = password.isNotEmpty() && password.codePointCount(0, password.length) < PASSWORD_MIN_LENGTH
    val mismatch = confirm.isNotEmpty() && confirm != password
    FormColumn {
        Text(stringResource(R.string.register_title), style = MaterialTheme.typography.headlineMedium)
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(stringResource(R.string.field_name)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.PersonFullName },
        )
        EmailField(email) { email = it }
        PasswordField(password, R.string.field_password, ImeAction.Next, ContentType.NewPassword, isError = tooShort) {
            password = it
        }
        Text(
            stringResource(R.string.register_password_hint, PASSWORD_MIN_LENGTH),
            style = MaterialTheme.typography.bodySmall,
            color = if (tooShort) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        PasswordField(confirm, R.string.field_confirm_password, ImeAction.Done, ContentType.NewPassword, isError = mismatch) {
            confirm = it
        }
        val retryIn = rememberRetryCountdown(form.result)
        ResultText(form.result, retryIn)
        Button(
            onClick = { onRegister(name, email, password, confirm) },
            enabled = !form.busy && retryIn == 0 && name.isNotBlank() && email.isNotBlank() && !tooShort && password.isNotEmpty() &&
                confirm == password,
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.register_action)) }
        TextButton(onClick = onSignIn, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.register_to_sign_in))
        }
    }
}

/**
 * The second factor (UL-512): one field for both a 6-digit authenticator code and a `XXXX-XXXX`
 * recovery code. The keyboard is digits for the authenticator and letters for a recovery code, so
 * the switch below is needed, not decoration.
 */
@Composable
fun TwoFactorScreen(form: FormState, onSubmit: (String) -> Unit, onBack: () -> Unit) {
    var code by rememberSaveable { mutableStateOf("") }
    var recovery by rememberSaveable { mutableStateOf(false) }
    val retryIn = rememberRetryCountdown(form.result)
    FormColumn {
        Text(stringResource(R.string.two_factor_title), style = MaterialTheme.typography.headlineMedium)
        Text(
            stringResource(R.string.two_factor_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedTextField(
            value = code,
            onValueChange = { code = if (recovery) it.uppercase() else it.filter(Char::isDigit).take(6) },
            label = { Text(stringResource(if (recovery) R.string.two_factor_recovery_field else R.string.two_factor_code_field)) },
            placeholder = { Text(if (recovery) "XXXX-XXXX" else "123456") },
            singleLine = true,
            isError = form.result == AuthResult.TwoFactorInvalid,
            keyboardOptions = KeyboardOptions(
                keyboardType = if (recovery) KeyboardType.Ascii else KeyboardType.NumberPassword,
                imeAction = ImeAction.Done,
            ),
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
        )
        TextButton(
            onClick = {
                recovery = !recovery
                code = ""
            },
            enabled = !form.busy,
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(if (recovery) R.string.two_factor_use_app else R.string.two_factor_use_recovery)) }
        ResultText(form.result, retryIn)
        Button(
            onClick = { onSubmit(code) },
            enabled = !form.busy && retryIn == 0 && AuthRepository.isTwoFactorCode(code),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.two_factor_action)) }
        TextButton(onClick = onBack, enabled = !form.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.two_factor_back))
        }
    }
}

/**
 * Seconds until a rate-limited form may be sent again, counting down; 0 otherwise. Capped at a
 * minute, as on the web: the server's figure is an upper bound.
 */
@Composable
private fun rememberRetryCountdown(result: AuthResult?): Int {
    val start = (result as? AuthResult.RateLimited)?.let { min(MAX_RETRY_WAIT, it.retryAfterSeconds ?: MAX_RETRY_WAIT) } ?: 0
    var remaining by remember(result) { mutableIntStateOf(start) }
    LaunchedEffect(result) {
        while (remaining > 0) {
            delay(1_000)
            remaining -= 1
        }
    }
    return remaining
}

private const val MAX_RETRY_WAIT = 60

/** Home for now: who is signed in, the email confirmation and sign-out. Workspaces are UL-515. */
@Composable
fun SignedInHome(user: User?, viewModel: AuthViewModel, onSignOut: () -> Unit) {
    val form by viewModel.form.collectAsStateWithLifecycle()
    val notice by viewModel.notice.collectAsStateWithLifecycle()
    FormColumn {
        Text(
            user?.name ?: stringResource(R.string.app_name),
            style = MaterialTheme.typography.headlineMedium,
            modifier = Modifier.fillMaxWidth(),
            textAlign = TextAlign.Center,
        )
        user?.let {
            Text(
                it.email,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.fillMaxWidth(),
                textAlign = TextAlign.Center,
            )
        }
        Text(
            stringResource(R.string.home_placeholder),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.fillMaxWidth(),
            textAlign = TextAlign.Center,
        )
        when (notice) {
            Notice.EMAIL_CONFIRMED -> Text(stringResource(R.string.verify_confirmed), color = MaterialTheme.colorScheme.primary)
            Notice.CONFIRMATION_SENT -> Text(stringResource(R.string.verify_sent), color = MaterialTheme.colorScheme.primary)
            Notice.ALREADY_SIGNED_IN -> Text(stringResource(R.string.email_link_already_signed_in), color = MaterialTheme.colorScheme.primary)
            null -> Unit
        }
        if (user != null && !user.emailVerified) {
            ConfirmEmailCard(user.email, form, viewModel::confirmEmail, viewModel::resendConfirmation)
        }
        OutlinedButton(onClick = onSignOut, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.sign_out_action)) }
    }
}

@Composable
private fun ConfirmEmailCard(email: String, form: FormState, onConfirm: (String) -> Unit, onResend: () -> Unit) {
    var link by rememberSaveable { mutableStateOf("") }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.verify_title), style = MaterialTheme.typography.titleMedium)
            Text(stringResource(R.string.verify_body, email), style = MaterialTheme.typography.bodyMedium)
            OutlinedTextField(
                value = link,
                onValueChange = { link = it },
                label = { Text(stringResource(R.string.verify_field)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            val retryIn = rememberRetryCountdown(form.result)
            ResultText(form.result, retryIn)
            Button(onClick = { onConfirm(link) }, enabled = !form.busy && retryIn == 0 && link.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
                Text(stringResource(R.string.verify_action))
            }
            TextButton(onClick = onResend, enabled = !form.busy && retryIn == 0, modifier = Modifier.fillMaxWidth()) {
                Text(stringResource(R.string.verify_resend))
            }
        }
    }
}

@Composable
private fun EmailField(value: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(stringResource(R.string.field_email)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.EmailAddress },
    )
}

@Composable
private fun PasswordField(
    value: String,
    @StringRes label: Int,
    imeAction: ImeAction,
    type: ContentType,
    isError: Boolean = false,
    onChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(stringResource(label)) },
        singleLine = true,
        isError = isError,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = imeAction),
        modifier = Modifier.fillMaxWidth().semantics { contentType = type },
    )
}

/** The last failure in the user's language; nothing for success or before the first attempt. */
@Composable
private fun ResultText(result: AuthResult?, retryIn: Int) {
    val text = when (result) {
        null, AuthResult.Success -> return
        AuthResult.InvalidCredentials -> stringResource(R.string.error_invalid_credentials)
        // Handled by the view model (it opens the second step); never shown as an error.
        is AuthResult.TwoFactorRequired -> return
        AuthResult.TwoFactorInvalid -> stringResource(R.string.error_two_factor_invalid)
        AuthResult.TwoFactorExpired -> stringResource(R.string.error_two_factor_expired)
        is AuthResult.RateLimited ->
            if (retryIn > 0) stringResource(R.string.error_rate_limited_seconds, retryIn) else stringResource(R.string.error_can_retry)
        AuthResult.EmailTaken -> stringResource(R.string.error_email_taken)
        is AuthResult.Invalid -> when (result.code) {
            "auth.password_too_short" -> stringResource(R.string.error_password_too_short, PASSWORD_MIN_LENGTH)
            "auth.password_compromised" -> stringResource(R.string.error_password_compromised)
            "auth.passwords_mismatch" -> stringResource(R.string.error_passwords_mismatch)
            "auth.email_verification_invalid" -> stringResource(R.string.error_link_expired)
            EMAIL_LINK_INVALID -> stringResource(R.string.error_email_link_invalid)
            else -> stringResource(R.string.error_invalid_fields)
        }
        AuthResult.LinkUsed -> stringResource(R.string.error_link_used)
        AuthResult.LinkExpired -> stringResource(R.string.error_link_expired)
        AuthResult.Offline -> stringResource(R.string.error_offline)
        AuthResult.Unavailable -> stringResource(R.string.error_unavailable)
    }
    Text(text, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
}
