import APIClient
import Foundation
import Observation
import OpenAPIRuntime

/// The signed-in user as the screens see it.
public struct CurrentUser: Equatable, Sendable {
    public let id: String
    public let email: String
    public let name: String
    public let emailVerified: Bool

    public init(id: String, email: String, name: String, emailVerified: Bool) {
        self.id = id
        self.email = email
        self.name = name
        self.emailVerified = emailVerified
    }
}

public enum SessionState: Equatable, Sendable {
    case signedOut
    /// [user] is nil until `GET /api/auth/me` has answered once (offline right after launch).
    case signedIn(CurrentUser?)
}

/// Why an auth action failed, in the terms the screens explain.
public enum AuthFailure: Error, Equatable, Sendable {
    case invalidCredentials
    /// The password was right and the account has two-factor authentication: [ticket] continues
    /// the sign-in with a second factor (UL-500).
    case twoFactorRequired(ticket: String)
    /// The second factor was wrong; the ticket is still good for another try.
    case twoFactorInvalid
    /// The ticket is used, expired or unknown: the sign-in starts again from the first factor.
    case twoFactorExpired
    case rateLimited(retryAfterSeconds: Int?)
    case emailTaken
    /// The server rejected a field: [code] is its error code, e.g. `auth.password_too_short`.
    case invalid(code: String?)
    /// A confirmation link already used (409), or expired, superseded or unknown (410).
    case linkUsed
    case linkExpired
    case offline
    case unavailable

    /// Maps an error of the client to a failure, by status and `code` (packages/contracts/src/auth).
    public init(_ error: any Error) {
        guard let api = error.apiError else {
            self = error.isOffline ? .offline : .unavailable
            return
        }
        switch (api.status, api.code) {
        case (401, "auth.two_factor_required"?):
            self = api.twoFactorTicket.map { .twoFactorRequired(ticket: $0) } ?? .unavailable
        case (401, "auth.two_factor_challenge_invalid"?): self = .twoFactorExpired
        case (401, "auth.two_factor_invalid"?), (403, "auth.two_factor_invalid"?): self = .twoFactorInvalid
        case (401, _): self = .invalidCredentials
        case (429, _): self = .rateLimited(retryAfterSeconds: api.retryAfterSeconds)
        case (409, "auth.email_taken"?): self = .emailTaken
        case (409, _): self = .linkUsed
        case (410, _): self = .linkExpired
        case (400, _): self = .invalid(code: api.issueCode ?? api.code)
        default: self = .unavailable
        }
    }
}

/// Sign-in, registration, email confirmation and sign-out (UL-499). The pair lives in a
/// `TokenStore` (the Keychain in the app); `state` is what the screens show. Every action returns
/// nil on success or the failure to explain.
@MainActor
@Observable
public final class SessionStore {
    public private(set) var state: SessionState

    private let client: Client
    private let tokens: any TokenStore

    public init(client: Client, tokens: any TokenStore) {
        self.client = client
        self.tokens = tokens
        state = tokens.tokens == nil ? .signedOut : .signedIn(nil)
    }

    public var user: CurrentUser? {
        if case .signedIn(let user) = state { return user }
        return nil
    }

    public func signIn(email: String, password: String) async -> AuthFailure? {
        await perform {
            let answer = try await self.client.authLogin(
                body: .json(.init(email: Self.trimmed(email), password: password))
            ).ok.body.json
            try await self.startSession(accessToken: answer.accessToken, refreshToken: answer.refreshToken)
        }
    }

    /// The second step of a sign-in that answered `.twoFactorRequired` (UL-500): [code] is a
    /// 6-digit authenticator code or a recovery code (`TwoFactorCode`). The ticket is single-use:
    /// after `.twoFactorExpired` the sign-in starts again from the password.
    public func completeTwoFactor(ticket: String, code: String) async -> AuthFailure? {
        let failure = await perform {
            let answer = try await self.client.authTwoFactorLogin(
                body: .json(.init(code: TwoFactorCode.normalized(code) ?? code, ticket: ticket))
            ).ok.body.json
            try await self.startSession(accessToken: answer.accessToken, refreshToken: answer.refreshToken)
        }
        switch failure {
        // Any other 401 (the account is gone) or a 409 (2FA switched off meanwhile): this ticket
        // can never succeed, so the sign-in starts again from the password.
        case .invalidCredentials?, .linkUsed?: return .twoFactorExpired
        default: return failure
        }
    }

    /// Registers, then signs in with the same credentials; the server sends the confirmation letter.
    /// [language] (`ru` or `en`) picks the letter's language.
    public func register(
        name: String, email: String, password: String, confirmPassword: String, language: String
    ) async -> AuthFailure? {
        let registered = await perform {
            _ = try await self.client.authRegister(
                headers: .init(acceptLanguage: language),
                body: .json(
                    .init(
                        confirmPassword: confirmPassword,
                        email: Self.trimmed(email),
                        name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                        password: password))
            ).created
        }
        if let registered { return registered }
        return await signIn(email: email, password: password)
    }

    /// Confirms the address with the token from the letter, or the whole link pasted from it.
    public func confirmEmail(_ tokenOrLink: String) async -> AuthFailure? {
        await perform {
            _ = try await self.client.authConfirmEmailVerification(
                body: .json(.init(token: Self.verificationToken(tokenOrLink)))
            ).ok
            if self.tokens.tokens != nil { await self.refreshProfile() }
        }
    }

    public func resendConfirmation() async -> AuthFailure? {
        await perform {
            _ = try await self.client.authResendEmailVerification().accepted
        }
    }

    /// Reloads the profile; offline or failing, the one shown stays.
    public func refreshProfile() async {
        guard tokens.tokens != nil else { return }
        guard let me = try? await client.authMe().ok.body.json else { return }
        // Signed out while the request was out: do not bring the session back.
        guard tokens.tokens != nil else { return }
        state = .signedIn(
            CurrentUser(id: me.id, email: me.email, name: me.name, emailVerified: me.emailVerified))
    }

    /// Ends the session on the server (`POST /api/auth/logout` with this device's refresh token),
    /// then locally. Offline, the local session still ends; the server one expires with its token.
    public func signOut() async {
        if let refreshToken = tokens.tokens?.refreshToken {
            _ = try? await client.authLogout(body: .json(.init(refreshToken: refreshToken)))
        }
        tokens.save(nil)
        state = .signedOut
    }

    /// The server rejected the refresh token: the pair is already gone, the screens go to sign-in.
    public func sessionEnded() {
        state = .signedOut
    }

    private func startSession(accessToken: String, refreshToken: String?) async throws {
        // A native client always gets the refresh token in the body (X-Client, UL-492).
        guard let refreshToken else { throw APIError(status: 502, code: "app.refresh_token_missing") }
        tokens.save(SessionTokens(accessToken: accessToken, refreshToken: refreshToken))
        state = .signedIn(nil)
        await refreshProfile()
    }

    private func perform(_ action: @MainActor () async throws -> Void) async -> AuthFailure? {
        do {
            try await action()
            return nil
        } catch {
            return AuthFailure(error)
        }
    }

    private static func trimmed(_ email: String) -> String {
        email.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The token of a pasted confirmation link (`…/verify-email#<token>`, or the older `?token=`),
    /// or the text itself when it is a bare token.
    public nonisolated static func verificationToken(_ tokenOrLink: String) -> String {
        let text = tokenOrLink.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: text), components.scheme != nil else { return text }
        if let fragment = components.fragment, !fragment.isEmpty { return fragment }
        if let token = components.queryItems?.first(where: { $0.name == "token" })?.value, !token.isEmpty {
            return token
        }
        return text
    }
}
