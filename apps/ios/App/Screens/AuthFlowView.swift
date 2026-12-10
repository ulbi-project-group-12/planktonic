import AppCore
import SwiftUI

/// Minimum password length (PASSWORD_MIN_LENGTH in packages/contracts/src/auth/register.ts).
let passwordMinLength = 15

/// Signed out (UL-499): the sign-in form, or registration. One request at a time; the last
/// failure is explained under the form. An account with two-factor authentication continues to
/// the code step (UL-500), which hands back to the password when its ticket is spent.
struct AuthFlowView: View {
    let configuration: AppConfiguration
    let session: SessionStore
    @State private var registering = false
    @State private var showsSettings = false
    @State private var email = ""
    @State private var twoFactorTicket: String?
    @State private var twoFactorExpired = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    BrandHeader(markSize: 64)
                    if let twoFactorTicket {
                        TwoFactorForm(session: session, ticket: twoFactorTicket) { expired in
                            twoFactorExpired = expired
                            self.twoFactorTicket = nil
                        }
                    } else if registering {
                        RegisterForm(session: session) { registering = false }
                    } else {
                        SignInForm(
                            session: session, email: $email,
                            failure: twoFactorExpired ? .twoFactorExpired : nil,
                            onTwoFactor: { ticket in
                                twoFactorExpired = false
                                twoFactorTicket = ticket
                            },
                            onRegister: {
                                twoFactorExpired = false
                                registering = true
                            })
                    }
                    if configuration.environment != .prod {
                        EnvironmentBadge(environment: configuration.environment)
                    }
                }
                .padding()
                .frame(maxWidth: 420)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showsSettings = true
                    } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                }
            }
            .sheet(isPresented: $showsSettings) {
                SettingsView(configuration: configuration)
            }
        }
    }
}

private struct SignInForm: View {
    let session: SessionStore
    @Binding var email: String
    let onTwoFactor: (String) -> Void
    let onRegister: () -> Void
    @State private var password = ""
    @State private var busy = false
    @State private var failure: AuthFailure?

    init(
        session: SessionStore, email: Binding<String>, failure: AuthFailure?,
        onTwoFactor: @escaping (String) -> Void, onRegister: @escaping () -> Void
    ) {
        self.session = session
        _email = email
        _failure = State(initialValue: failure)
        self.onTwoFactor = onTwoFactor
        self.onRegister = onRegister
    }

    var body: some View {
        VStack(spacing: 12) {
            Text("Sign in").font(.title2.bold())
            TextField("Email", text: $email)
                .textContentType(.username)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            SecureField("Password", text: $password)
                .textContentType(.password)
            FailureText(failure: failure)
            Button {
                Task {
                    busy = true
                    let result = await session.signIn(email: email, password: password)
                    busy = false
                    if case .twoFactorRequired(let ticket) = result {
                        failure = nil
                        onTwoFactor(ticket)
                    } else {
                        failure = result
                    }
                }
            } label: {
                Text("Sign in").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy || email.trimmingCharacters(in: .whitespaces).isEmpty || password.isEmpty)
            Button("No account yet? Register", action: onRegister)
                .disabled(busy)
        }
        .textFieldStyle(.roundedBorder)
    }
}

/// The second factor (UL-500): one field for the 6-digit authenticator code or a recovery code,
/// with the keyboard to match. Too many attempts lock the form for the server's Retry-After
/// (at most a minute, as on the web); a spent ticket sends the user back to the password.
private struct TwoFactorForm: View {
    let session: SessionStore
    let ticket: String
    /// Back to the password; `true` when the ticket was spent or expired.
    let onRestart: (Bool) -> Void
    @State private var code = ""
    @State private var recovery = false
    @State private var busy = false
    @State private var failure: AuthFailure?
    @State private var retryAt: Date?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 12) {
            Text("Two-factor authentication").font(.title2.bold())
            Text(recovery ? "Enter one of your recovery codes." : "Enter the 6-digit code from your authenticator app.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            TextField(text: $code, prompt: Text(verbatim: recovery ? "XXXX-XXXX" : "123456")) {
                Text("Code")
            }
            .textContentType(.oneTimeCode)
            .keyboardType(recovery ? .asciiCapable : .numberPad)
            .textInputAutocapitalization(recovery ? .characters : .never)
            .autocorrectionDisabled()
            .focused($focused)
            .onSubmit(submit)
            .onChange(of: code) { if retryAt == nil { failure = nil } }
            if let retryAt {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let seconds = max(1, Int(retryAt.timeIntervalSince(context.date).rounded(.up)))
                    Text("Too many attempts. Try again in \(seconds) s.")
                        .font(.callout)
                        .foregroundStyle(.orange)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                FailureText(failure: failure)
            }
            Button(action: submit) {
                Text("Confirm").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy || retryAt != nil || TwoFactorCode.normalized(code) == nil)
            Button(recovery ? "Use the authenticator code" : "Use a recovery code") {
                recovery.toggle()
                code = ""
                failure = nil
                // The keyboard type changes only when the field takes focus again.
                focused = false
                Task {
                    // Let the field resign first, or the old keyboard stays up.
                    try? await Task.sleep(for: .milliseconds(50))
                    focused = true
                }
            }
            .disabled(busy)
            Button("Back to sign-in") { onRestart(false) }
                .disabled(busy)
        }
        .textFieldStyle(.roundedBorder)
        .onAppear { focused = true }
        .task(id: retryAt) {
            guard let retryAt else { return }
            try? await Task.sleep(for: .seconds(max(0, retryAt.timeIntervalSinceNow)))
            if !Task.isCancelled {
                self.retryAt = nil
                failure = nil
            }
        }
    }

    private func submit() {
        guard !busy, retryAt == nil, TwoFactorCode.normalized(code) != nil else { return }
        // Set before the Task: a second tap must not spend the single-use ticket twice.
        busy = true
        Task {
            let result = await session.completeTwoFactor(ticket: ticket, code: code)
            busy = false
            switch result {
            case .twoFactorExpired:
                onRestart(true)
            case .rateLimited(let seconds):
                failure = nil
                retryAt = Date.now.addingTimeInterval(TimeInterval(min(60, seconds ?? 60)))
            default:
                failure = result
            }
        }
    }
}

private struct RegisterForm: View {
    let session: SessionStore
    let onSignIn: () -> Void
    @State private var name = ""
    @State private var email = ""
    @State private var password = ""
    @State private var confirmPassword = ""
    @State private var busy = false
    @State private var failure: AuthFailure?

    private var tooShort: Bool { !password.isEmpty && password.unicodeScalars.count < passwordMinLength }
    private var mismatch: Bool { !confirmPassword.isEmpty && confirmPassword != password }

    var body: some View {
        VStack(spacing: 12) {
            Text("Create an account").font(.title2.bold())
            TextField("Name", text: $name)
                .textContentType(.name)
            TextField("Email", text: $email)
                .textContentType(.username)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            SecureField("Password", text: $password)
                .textContentType(.newPassword)
            Text("At least \(passwordMinLength) characters.")
                .font(.footnote)
                .foregroundStyle(tooShort ? Color.red : Color.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            SecureField("Repeat the password", text: $confirmPassword)
                .textContentType(.newPassword)
            if mismatch {
                Text("The passwords do not match.")
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            FailureText(failure: failure)
            Button {
                Task {
                    busy = true
                    failure = await session.register(
                        name: name, email: email, password: password, confirmPassword: confirmPassword,
                        language: Self.letterLanguage)
                    busy = false
                }
            } label: {
                Text("Register").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(
                busy || name.trimmingCharacters(in: .whitespaces).isEmpty
                    || email.trimmingCharacters(in: .whitespaces).isEmpty || password.isEmpty || tooShort
                    || confirmPassword != password)
            Button("Already registered? Sign in", action: onSignIn)
                .disabled(busy)
        }
        .textFieldStyle(.roundedBorder)
    }

    /// The confirmation letter's language: the app's own (ru or en).
    private static var letterLanguage: String {
        Bundle.main.preferredLocalizations.first == "ru" ? "ru" : "en"
    }
}

/// The last failure in the user's language; nothing before the first attempt.
struct FailureText: View {
    let failure: AuthFailure?

    var body: some View {
        if let message {
            Text(message)
                .font(.callout)
                .foregroundStyle(.red)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var message: LocalizedStringKey? {
        guard let failure else { return nil }
        switch failure {
        case .invalidCredentials:
            return "Wrong email or password."
        case .twoFactorRequired:
            return "Enter the code from your authenticator app."
        case .twoFactorInvalid:
            return "Wrong code. Check it and try again."
        case .twoFactorExpired:
            return "This sign-in attempt has expired. Sign in again."
        case .rateLimited(let seconds):
            if let seconds { return "Too many attempts. Try again in \(seconds) s." }
            return "Too many attempts. Try again later."
        case .emailTaken:
            return "This email is already registered."
        case .invalid(let code):
            return Self.invalidFieldMessage(code)
        case .linkUsed:
            return "This link has already been used: your email is confirmed."
        case .linkExpired:
            return "This link is invalid or has expired. Send a new letter."
        case .offline:
            return "No connection. Check the network and try again."
        case .unavailable:
            return "The server cannot do this right now. Try again later."
        }
    }

    private static func invalidFieldMessage(_ code: String?) -> LocalizedStringKey {
        switch code ?? "" {
        case "auth.password_too_short": return "The password is too short."
        case "auth.password_compromised": return "This password appeared in a data breach. Choose another one."
        case "auth.passwords_mismatch": return "The passwords do not match."
        case "auth.email_verification_invalid": return "This link is invalid or has expired. Send a new letter."
        default: return "Check the fields and try again."
        }
    }
}
