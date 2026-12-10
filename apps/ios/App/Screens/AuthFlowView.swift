import AppCore
import SwiftUI

/// Minimum password length (PASSWORD_MIN_LENGTH in packages/contracts/src/auth/register.ts).
let passwordMinLength = 15

/// Signed out (UL-499): the sign-in form, or registration. One request at a time; the last
/// failure is explained under the form.
struct AuthFlowView: View {
    let configuration: AppConfiguration
    let session: SessionStore
    @State private var registering = false
    @State private var showsSettings = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    BrandHeader(markSize: 64)
                    if registering {
                        RegisterForm(session: session) { registering = false }
                    } else {
                        SignInForm(session: session) { registering = true }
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
    let onRegister: () -> Void
    @State private var email = ""
    @State private var password = ""
    @State private var busy = false
    @State private var failure: AuthFailure?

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
                    failure = await session.signIn(email: email, password: password)
                    busy = false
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
            // The second factor arrives with UL-500; until then the web signs these accounts in.
            return "This account uses two-factor authentication. Sign in on the web for now."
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
